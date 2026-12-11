import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { test } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { createApp } from '../server.js';

test('Excel 模板可下载，按列导入扩展问，重复跳过，错误行不写入', async (t) => {
  const app = createApp({ authenticate: false, dbPath: ':memory:' });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise((resolve) => app.close(resolve)));
  const base = 'http://127.0.0.1:' + app.address().port;
  const response = await fetch(base + '/qa-template.xlsx');
  assert.equal(response.status, 200);
  const template = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(Buffer.from(template), await readFile(new URL('../public/qa-template.xlsx', import.meta.url)));

  function workbook(rows) {
    const parts = unzipSync(template);
    const path = 'xl/worksheets/sheet1.xml';
    let xml = strFromU8(parts[path]);
    for (const [rowNumber, fields] of rows) {
      const data = fields.map(([column, value]) =>
        '<x:c r="' + column + rowNumber + '" t="inlineStr"><x:is><x:t>' + value + '</x:t></x:is></x:c>').join('');
      const row = '<x:row r="' + rowNumber + '">' + data + '</x:row>';
      const pattern = new RegExp('<x:row r="' + rowNumber + '"[^>]*>.*?</x:row>');
      assert.match(xml, pattern);
      xml = xml.replace(pattern, row);
    }
    parts[path] = strToU8(xml);
    return zipSync(parts);
  }

  async function upload(file, intent = 'after-sales-returns', expected = 200) {
    const response = await fetch(base + '/api/qa/import?intentId=' + intent, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  async function byIntent(id) {
    const scenes = await (await fetch(base + '/api/qa')).json();
    return scenes.flatMap(({ intents }) => intents).find((intent) => intent.id === id).entries;
  }

  const valid = [['B', '退款多久到账？'], ['C', '预计 3 个工作日。'], ['D', '多久退款？'], ['F', '哪天收到退款？']];
  const filled = workbook([[6, valid]]);
  assert.match((await upload(template, 'after-sales-returns', 400)).error, /第 6 行开始/);
  assert.deepEqual(await upload(filled), { imported: 1, skipped: 0 });
  assert.deepEqual(await upload(filled), { imported: 0, skipped: 1 });
  assert.deepEqual((await byIntent('after-sales-returns')).find(({ question }) => question === valid[0][1]).variants,
    ['多久退款？', '哪天收到退款？']);
  assert.ok(!(await byIntent('after-sales-warranty')).some(({ question }) => question === valid[0][1]));

  const invalid = workbook([[6, [['B', '不能部分写入'], ['C', '答案']]], [7, [['B', '缺答案']]]]);
  assert.match((await upload(invalid, 'after-sales-returns', 400)).error, /第 7 行/);
  assert.ok(!(await byIntent('after-sales-returns')).some(({ question }) => question === '不能部分写入'));
  const conflict = workbook([[6, [['B', valid[0][1]], ['C', '不同的答案']]]]);
  assert.match((await upload(conflict, 'after-sales-returns', 400)).error, /标准问题重复/);
});
