import { createRequire } from 'node:module';
import { dirname, join, extname } from 'node:path';
import { unzipSync } from 'fflate';
import { DOMParser } from '@xmldom/xmldom';
import { error } from './validation.js';

export const maxFileBytes = 10 * 1024 * 1024;
const maxText = 300_000;
const maxPieces = 2000;
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const require = createRequire(import.meta.url);

function checked(pieces) {
  if (!pieces.length) throw error(422, '未提取到可索引文本。扫描版 PDF 请先添加文字层。');
  if (pieces.reduce((size, { text }) => size + text.length, 0) > maxText) {
    throw error(422, '文档可索引文本超过 30 万字符。请拆分后再上传。');
  }
  return pieces;
}

async function pdf(data) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const assets = dirname(require.resolve('pdfjs-dist/package.json'));
  const task = getDocument({
    data: Uint8Array.from(data), stopAtErrors: true, useSystemFonts: true,
    cMapUrl: join(assets, 'cmaps') + '/', cMapPacked: true,
    standardFontDataUrl: join(assets, 'standard_fonts') + '/',
  });
  try {
    const document = await task.promise;
    if (document.numPages > 200) throw error(422, 'PDF 最多支持 200 页。');
    const pieces = [];
    let total = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const { items } = await page.getTextContent();
      const text = items.map((item) => item.str === undefined ? '' : item.str + (item.hasEOL ? '\n' : ' ')).join('').trim();
      total += text.length;
      if (total > maxText) throw error(422, '文档可索引文本超过 30 万字符。请拆分后再上传。');
      if (text) pieces.push({ text, location: '第 ' + number + ' 页' });
      page.cleanup();
    }
    return checked(pieces);
  } finally {
    await task.destroy();
  }
}

function docx(data) {
  const files = unzipSync(data, {
    filter: ({ name, originalSize }) => {
      if (name !== 'word/document.xml') return false;
      if (originalSize > 8 * 1024 * 1024) throw error(422, 'DOCX 正文结构过大。请拆分后再上传。');
      return true;
    },
  });
  const bytes = files['word/document.xml'];
  if (!bytes) throw error(422, 'DOCX 中缺少正文。');
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw error(422, 'DOCX 含有不支持的文档声明。');
  const document = new DOMParser().parseFromString(xml, 'text/xml');
  let heading = '';
  const pieces = [];
  for (const [index, paragraph] of Array.from(document.getElementsByTagNameNS(word, 'p')).entries()) {
    const text = Array.from(paragraph.getElementsByTagNameNS(word, 't')).map((node) => node.textContent).join('').trim();
    if (!text) continue;
    const style = paragraph.getElementsByTagNameNS(word, 'pStyle').item(0)?.getAttributeNS(word, 'val') || '';
    if (/^(title|heading\s*\d+|标题\s*\d+|\d+)$/i.test(style) ||
        paragraph.getElementsByTagNameNS(word, 'outlineLvl').length) heading = text;
    pieces.push({ text, location: (heading ? heading + ' · ' : '') + '第 ' + (index + 1) + ' 段' });
  }
  return checked(pieces);
}

function plain(data, markdown) {
  const content = new TextDecoder('utf-8', { fatal: true }).decode(data).trim();
  let heading = '';
  const pieces = [];
  let lines = [];
  let start = 1;
  function flush() {
    if (!lines.length) return;
    const text = lines.join('\n').trim();
    if (text) pieces.push({ text, location: (heading ? heading + ' · ' : '') + '第 ' + start + ' 行' });
    lines = [];
  }
  content.split(/\r?\n/).forEach((line, index) => {
    const title = markdown && /^\s{0,3}#{1,6}\s+(.+)$/.exec(line);
    if (title || !line.trim()) flush();
    if (title) heading = title[1].trim();
    if (!line.trim()) return;
    if (!lines.length) start = index + 1;
    lines.push(line);
  });
  flush();
  return checked(pieces);
}

export async function extractDocument(name, data) {
  try {
    const extension = extname(name).toLowerCase();
    if (extension === '.pdf') return await pdf(data);
    if (extension === '.docx') return docx(data);
    return plain(data, extension === '.md' || extension === '.markdown');
  } catch (cause) {
    if (cause.status) throw cause;
    throw error(422, '无法读取文件内容。请检查格式、编码、加密状态或文件是否损坏。');
  }
}

function windows(text, size, overlap) {
  const characters = [...text];
  const parts = [];
  for (let start = 0; start < characters.length; start += size - overlap) {
    const part = characters.slice(start, start + size).join('').trim();
    if (part) parts.push(part);
    if (start + size >= characters.length) break;
  }
  return parts;
}

function paragraphPieces(pieces, size) {
  return pieces.flatMap(({ text, location }) => text.split(/\n\s*\n/).flatMap((paragraph) =>
    windows(paragraph, size, 0).map((part) => ({ text: part, location }))));
}

function packed(pieces, size) {
  const batches = [];
  let length = 0;
  for (const piece of pieces) {
    if (!length || length + piece.text.length > size || batches.at(-1).length >= 30) {
      batches.push([]);
      length = 0;
    }
    batches.at(-1).push(piece);
    length += piece.text.length;
  }
  return batches;
}

function merge(pieces) {
  const locations = [...new Set(pieces.map(({ location }) => location))];
  return {
    text: pieces.map(({ text }) => text).join('\n\n'),
    location: locations.length > 1 ? locations[0] + ' 至 ' + locations.at(-1) : locations[0],
  };
}

export async function sliceDocument(pieces, { strategy, size, overlap }, semantic) {
  let chunks = [];
  if (strategy === 'length') {
    chunks = pieces.flatMap(({ text, location }) => windows(text, size, overlap).map((part) => ({ text: part, location })));
  } else if (strategy === 'paragraph') {
    chunks = paragraphPieces(pieces, size);
  } else {
    const atoms = pieces.flatMap(({ text, location }) =>
      text.split(/(?<=[。！？.!?])\s*|\n+/u).flatMap((sentence) =>
        windows(sentence, Math.min(size, 600), 0).map((part) => ({ text: part, location }))));
    const batches = packed(atoms, 6000);
    if (batches.length > 30) throw error(422, '文档超过 AI 语义切片的单次处理范围。请拆分文档或改用其他切片策略。');
    for (const batch of batches) {
      const starts = batch.length === 1 ? [0] : await semantic(batch.map(({ text }) => text), size);
      if (!Array.isArray(starts) || starts[0] !== 0 ||
          starts.some((at, index) => !Number.isInteger(at) || at >= batch.length || (index > 0 && at <= starts[index - 1]))) {
        throw error(502, '模型返回了无效的语义切片边界。');
      }
      for (const [index, at] of starts.entries()) {
        for (const group of packed(batch.slice(at, starts[index + 1]), size)) chunks.push(merge(group));
      }
    }
  }
  if (!chunks.length || chunks.length > maxPieces) throw error(422, '切片为空或超过 2000 个。请调整切片参数。');
  return chunks;
}
