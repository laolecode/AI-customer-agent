import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { strToU8, zipSync } from 'fflate';
import { createApp } from '../server.js';

function pdfFixture() {
  const content = 'BT /F1 12 Tf 60 730 Td (Battery replacement uses part ZX91.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let source = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = source.length;
    source += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = source.length;
  source += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map((offset) =>
    String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  return Buffer.from(source + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

const docxFixture = zipSync({
  '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
  'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>维修地址</w:t></w:r></w:p><w:p><w:r><w:t>维修地址为西湖路 98 号。请在工作日寄送。</w:t></w:r></w:p><w:p><w:r><w:t>预约电话为 10001。</w:t></w:r></w:p></w:body></w:document>'),
});

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function stop(server) {
  return new Promise((resolve, reject) => server.close((cause) => cause ? reject(cause) : resolve()));
}

test('文档解析、语义切片、召回、索引切换及历史引用', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'zhida-rag-test-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const calls = [];
  let failSemantic = false;
  let blockSemantic;
  const upstream = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(bytes));
    const input = JSON.parse(messages.at(-1).content);
    calls.push(input);
    if (input.question === '模拟模型超时') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"choices":');
      return;
    }
    let output;
    if (input.paragraphs) {
      if (blockSemantic) await blockSemantic;
      if (failSemantic) {
        res.writeHead(429).end();
        return;
      }
      output = { starts: [0, input.paragraphs.length - 1] };
    } else if (input.turns) {
      output = { summary: '已咨询商品退货。' };
    } else if (input.candidates) {
      output = { entryId: input.candidates.find(({ variants }) => variants.includes(input.question))?.id ?? null };
    } else {
      output = { answer: '文档中的维修地址是西湖路 98 号。', citationIds: [input.chunks[0].id] };
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) } }] }));
  });
  const model = await start(upstream);
  const modelPresets = [{ id: 'kimi-code', label: 'Kimi Code', baseUrl: model, model: 'k3.1-pro', key: 'test-key' }];
  let app = createApp({ authenticate: false, dbPath, modelPresets, modelTimeoutMs: 400 });
  let base = await start(app);
  t.after(async () => {
    await Promise.all([stop(upstream), stop(app)]);
    await rm(dir, { recursive: true, force: true });
  });

  async function request(path, { input, method = input === undefined ? 'GET' : 'POST', file, expected = 200 } = {}) {
    const options = { method };
    if (file) {
      options.headers = { 'Content-Type': 'application/octet-stream' };
      options.body = file;
    } else if (input !== undefined) {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(input);
    }
    const response = await fetch(base + path, options);
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }

  const library = await request('/api/rag', { input: { name: '维修资料', threshold: 0.13 }, expected: 201 });
  const path = '/api/rag/libraries/' + library.id;
  const documentUrl = (id) => '/api/rag/documents/' + id;
  const listDocuments = () => request(path + '/documents');
  async function waitFor(id, predicate) {
    for (let i = 0; i < 200; i++) {
      const doc = (await listDocuments()).find((value) => value.id === id);
      if (doc && predicate(doc)) return doc;
      await delay(20);
    }
    assert.fail('索引状态未达到预期：' + JSON.stringify(await listDocuments()));
  }
  const upload = (name, file, replace, options = {}) => {
    const query = new URLSearchParams({ name, ...options });
    if (replace) query.set('replace', replace);
    return request(path + '/documents?' + query, { method: 'POST', file, expected: 202 });
  };
  const search = (question) => request(path + '/test', { input: { question } });

  const pdf = await upload('配件手册.pdf', pdfFixture(), null, { strategy: 'length', size: 120, overlap: 10 });
  const indexedPdf = await waitFor(pdf.id, (doc) => doc.state === 'ready');
  assert.equal(indexedPdf.chunkCount, 1);
  assert.equal(indexedPdf.strategy, 'length');
  assert.equal(indexedPdf.size, 120);
  assert.equal((await request('/api/rag'))[0].strategy, 'paragraph');
  const pdfHits = await search('Battery replacement ZX91');
  assert.equal(pdfHits[0].source, '配件手册.pdf');
  assert.equal(pdfHits[0].location, '第 1 页');
  const markdown = await upload('说明.md', Buffer.from('# 物流编号\n物流编号为 ABC12345。'));
  await waitFor(markdown.id, (doc) => doc.state === 'ready');
  const text = await upload('渠道.txt', Buffer.from('客服渠道 SBI1999 可在工作日上午访问。'));
  await waitFor(text.id, (doc) => doc.state === 'ready');

  const semanticLibrary = await request(path, { method: 'PATCH', input: { name: library.name, strategy: 'semantic', topK: 1 } });
  assert.equal(semanticLibrary.size, 500);
  assert.equal(semanticLibrary.overlap, 0);
  const word = await upload('维修手册.docx', docxFixture);
  const before = await waitFor(word.id, (doc) => doc.state === 'ready');
  const preview = await request(documentUrl(word.id) + '/preview');
  assert.ok(calls.some(({ paragraphs }) => paragraphs?.some((value) => value.includes('西湖路'))));
  assert.ok(preview.some((chunk) => chunk.text.includes('西湖路 98 号') && chunk.location.includes('维修地址')));
  assert.equal((await search('维修地址')).length, 1);

  const original = await request('/api/agents/after-sales');
  const agent = await request('/api/agents', {
    input: {
      ...original, name: '维修知识 Agent', entry: original.nodes[0].id,
      context: { recentTurns: 2, prompt: '保留售后诉求。' },
      nodes: [{ ...original.nodes[0], ragLibraryId: library.id }, original.nodes[1]],
    },
    expected: 201,
  });
  const { id: sessionId } = await request('/api/sessions', { input: { agentId: agent.id }, expected: 201 });
  const ask = (question) => request('/api/turns', { input: { agentId: agent.id, question, sessionId }, expected: 201 });
  const qa = await ask('七天可以退吗？');
  assert.equal(qa.result, 'qa');
  const answer = await ask('维修地址在哪里？');
  assert.equal(answer.result, 'rag');
  assert.equal(answer.ragEvidence.citations[0].source, '维修手册.docx');
  assert.equal(answer.ragEvidence.retrieved.length, 1);
  const fallback = await ask('PENGUINZEBRA999');
  assert.equal(fallback.result, 'fallback');
  const failureTurn = await ask('模拟模型超时');
  assert.equal(failureTurn.result, 'failed');
  assert.equal(failureTurn.error, '模型请求超时。');
  assert.equal(failureTurn.path.at(-1), '执行失败');

  const dashboardScope = new URLSearchParams({
    agentId: agent.id, timeZone: 'Asia/Shanghai', start: qa.createdAt,
    end: new Date(new Date(failureTurn.createdAt).valueOf() + 1).toISOString(),
  });
  const dashboard = await request('/api/dashboard?' + dashboardScope);
  assert.equal(dashboard.sessions, 1);
  assert.equal(dashboard.questions, 4);
  assert.deepEqual(dashboard.results, { qa: 1, rag: 1, fallback: 1, failed: 1 });
  assert.equal(dashboard.averageMs, Math.round(
    [qa, answer, fallback, failureTurn].reduce((sum, turn) => sum + turn.elapsedMs, 0) / 4,
  ));
  assert.equal(dashboard.trend.reduce((sum, day) => sum + day.questions, 0), 4);
  for (const [result, turn] of Object.entries({ qa, rag: answer, fallback, failed: failureTurn })) {
    const matching = await request('/api/conversations?' + new URLSearchParams({ ...Object.fromEntries(dashboardScope), result }));
    assert.equal(matching.items.length, 1);
    assert.equal(matching.items[0].executionId, turn.id);
  }
  for (const issue of dashboard.issues) {
    const matching = await request('/api/conversations?' + new URLSearchParams({
      ...Object.fromEntries(dashboardScope), result: issue.result, question: issue.question,
    }));
    assert.equal(matching.items[0].matchedCount, issue.count);
    assert.equal(matching.items[0].matchedAt, issue.latestAt);
  }

  const conversationPath = '/api/conversations/' + sessionId;
  const conversation = await request(conversationPath + '?id=' + answer.id);
  assert.deepEqual(conversation.turns.map(({ result }) => result), ['qa', 'rag', 'fallback', 'failed']);
  assert.deepEqual(conversation.focused, answer);
  const params = new URLSearchParams({
    sessionId, agentId: agent.id, q: '西湖路', result: 'rag', start: answer.createdAt,
    end: new Date(new Date(answer.createdAt).valueOf() + 1).toISOString(),
  });
  const { items } = await request('/api/conversations?' + params);
  assert.equal(items.length, 1);
  assert.equal(items[0].executionId, answer.id);
  assert.equal(items[0].matchedCount, 1);
  assert.equal(items[0].latestAt, failureTurn.createdAt);
  params.set('agentId', 'after-sales');
  assert.deepEqual((await request('/api/conversations?' + params)).items, []);
  params.set('agentId', agent.id);
  params.set('start', new Date(new Date(answer.createdAt).valueOf() - 1).toISOString());
  params.set('end', answer.createdAt);
  assert.deepEqual((await request('/api/conversations?' + params)).items, []);
  await request('/api/conversations?start=invalid', { expected: 400 });
  await request(conversationPath + '?id=unknown-turn', { expected: 404 });
  await request(path, { method: 'DELETE', expected: 409 });

  failSemantic = true;
  await request(documentUrl(word.id) + '/rebuild', { input: { strategy: 'semantic' }, expected: 202 });
  const failure = await waitFor(word.id, (doc) => doc.state === 'failed');
  assert.equal(failure.activeVersion, before.activeVersion);
  assert.match(failure.error, /HTTP 429/);
  assert.equal((await search('维修地址'))[0].source, '维修手册.docx');
  failSemantic = false;

  await upload('更新版维修手册.txt', Buffer.from('维修地址更新为环城路 16 号。'), word.id);
  const replacement = await waitFor(word.id, (doc) => doc.state === 'ready' && doc.activeVersion !== before.activeVersion);
  assert.equal(replacement.name, '更新版维修手册.txt');
  assert.equal((await search('维修地址'))[0].source, replacement.name);
  assert.equal((await ask('维修地址在哪里？')).result, 'rag');
  assert.equal(calls.at(-1).summary, '已咨询商品退货。');
  assert.deepEqual(calls.at(-1).history.map((turn) => turn.question), ['维修地址在哪里？', 'PENGUINZEBRA999']);

  let release;
  blockSemantic = new Promise((resolve) => { release = resolve; });
  const pending = await upload('构建中.docx', docxFixture);
  try {
    await waitFor(pending.id, (doc) => doc.state === 'processing');
    await request(documentUrl(pending.id), { method: 'DELETE' });
  } finally {
    release();
    blockSemantic = null;
  }
  await request(documentUrl(word.id), { method: 'DELETE' });
  assert.deepEqual(await search('维修地址'), []);
  assert.equal((await ask('维修地址在哪里？')).result, 'fallback');

  await stop(app);
  app = createApp({ authenticate: false, dbPath, modelPresets });
  base = await start(app);
  assert.equal((await search('Battery replacement ZX91'))[0].source, '配件手册.pdf');
  const logs = await request('/api/logs?result=rag&id=' + answer.id);
  assert.deepEqual(logs, [answer]);
});
