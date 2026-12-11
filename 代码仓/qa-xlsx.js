import { unzipSync } from 'fflate';
import { DOMParser } from '@xmldom/xmldom';
import { posix } from 'node:path';
import { error } from './validation.js';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const headers = ['标准问题', '标准答案', ...Array.from({ length: 20 }, (_, index) => '扩展问' + (index + 1))];
export const qaWorkbookMaxBytes = 5 * 1024 * 1024;

const elements = (node, name) => Array.from(node.getElementsByTagNameNS(spreadsheet, name));
const strings = (node) => elements(node, 't').map(({ textContent }) => textContent).join('');
const columnName = (index) => String.fromCharCode(66 + index);

export function readQaWorkbook(input) {
  try {
    return parse(input);
  } catch (cause) {
    if (cause.status) throw cause;
    throw error(400, '无法读取 Excel 文件。请使用下载的 .xlsx 模板。');
  }
}

function parse(input) {
  let expanded = 0;
  const parts = unzipSync(input, {
    filter: ({ name, originalSize }) => {
      if (!/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(name)) return false;
      expanded += originalSize;
      if (expanded > 24 * 1024 * 1024) throw error(400, 'Excel 文件展开后过大，请拆分再导入。');
      return true;
    },
  });
  function xml(name) {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(parts[name]);
    if (!content || /<!DOCTYPE|<!ENTITY/i.test(content)) throw error(400, 'Excel 文件结构无效。');
    return new DOMParser().parseFromString(content, 'text/xml');
  }

  const workbook = xml('xl/workbook.xml');
  const sheet = elements(workbook, 'sheet').find((node) => node.getAttribute('name') === 'QA导入');
  if (!sheet) throw error(400, '找不到「QA导入」工作表。请保留模板的工作表名称。');
  const id = sheet.getAttributeNS(relationship, 'id');
  const rels = xml('xl/_rels/workbook.xml.rels');
  const link = Array.from(rels.getElementsByTagNameNS('*', 'Relationship'))
    .find((node) => node.getAttribute('Id') === id && node.getAttribute('TargetMode') !== 'External');
  const target = link?.getAttribute('Target') || '';
  const path = target.startsWith('/') ? target.slice(1) : posix.normalize('xl/' + target);
  if (!/^xl\/worksheets\/[^/]+\.xml$/.test(path)) throw error(400, '无法定位「QA导入」工作表。');

  const shared = parts['xl/sharedStrings.xml'] ? elements(xml('xl/sharedStrings.xml'), 'si').map(strings) : [];
  function cellValue(cell) {
    const ref = cell.getAttribute('r');
    const kind = cell.getAttribute('t');
    if (kind === 'e' || elements(cell, 'f').length) throw error(400, ref + ' 请填写文本，避免公式或错误值。');
    const value = elements(cell, 'v')[0]?.textContent || '';
    if (kind === 'inlineStr') return strings(cell).trim();
    if (kind !== 's') return value.trim();
    const index = Number(value);
    if (!value || !Number.isInteger(index) || shared[index] === undefined) throw error(400, ref + ' 的文本无法读取。');
    return shared[index].trim();
  }

  const rows = [];
  let headerFound = false;
  for (const row of elements(xml(path), 'row')) {
    const rowNumber = Number(row.getAttribute('r'));
    if (!Number.isSafeInteger(rowNumber) || rowNumber < 5) continue;
    const cells = new Map(elements(row, 'c').map((cell) =>
      [cell.getAttribute('r').match(/^[A-Z]+/)?.[0], cell]));
    const values = headers.map((_, index) => {
      const cell = cells.get(columnName(index));
      return cell ? cellValue(cell) : '';
    });
    if (rowNumber === 5) {
      headerFound = headers.every((header, index) => header === values[index]);
      continue;
    }
    if (!values.some(Boolean)) continue;
    const [question, answer, ...variants] = values;
    if (variants.some((variant) => /[\r\n]/.test(variant))) {
      throw error(400, '第 ' + rowNumber + ' 行的扩展问包含换行。请把每条问法分别放到独立的扩展问列。');
    }
    rows.push({ row: rowNumber, question, answer, variants: variants.filter(Boolean) });
    if (rows.length > 1000) throw error(400, '每次最多导入 1000 行有效数据。请拆分后再导入。');
  }
  if (!headerFound) throw error(400, '第 5 行表头与模板不一致，请保留标准问题、标准答案和扩展问列。');
  if (!rows.length) throw error(400, '没有可导入的问答，请从「QA导入」工作表第 6 行开始填写。');
  return rows;
}
