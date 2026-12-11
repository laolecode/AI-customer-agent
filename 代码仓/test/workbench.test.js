import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function stop(server) {
  await new Promise((resolve, reject) => server.close((cause) => cause ? reject(cause) : resolve()));
}

test('模型配置、QA 管理、Agent 路由与版本、重启后的执行日志', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'zhida-test-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const requests = [];
  let rejectSummary = false;
  const stub = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    const input = payload.messages.at(-1).content;
    requests.push({ url: req.url, auth: req.headers.authorization, payload });
    if (input.includes('模拟失败')) {
      res.writeHead(429);
      res.end('private upstream content');
      return;
    }
    let id = { ok: true };
    if (input !== '连接测试') {
      const { question, intents, candidates, previousSummary, turns } = JSON.parse(input);
      if (turns) {
        id = { summary: rejectSummary ? '' : [previousSummary, ...turns.map((turn) => turn.question)].filter(Boolean).join('，') };
      } else if (intents) {
        id = { intentId: {
          '七天可以退吗？': 'after-sales-returns',
          '商品质保多久？': 'after-sales-warranty',
        }[question] ?? null };
      } else if (candidates) {
        const entry = candidates.find(({ question: standard, variants }) =>
          standard === question || variants.includes(question));
        id = { entryId: entry?.id ?? null };
      } else {
        id = { question: question === '保多久' ? '商品质保多久？' : '无对应知识' };
      }
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(id) } }] }));
  });
  const upstream = await start(stub);
  const modelPresets = [
    { id: 'kimi-code', label: 'Kimi Code', baseUrl: upstream + '/coding/v1', model: 'k3.1-pro', key: 'test-secret' },
    { id: 'backup', label: '备用预设', baseUrl: upstream, model: 'backup', key: 'backup-secret' },
  ];
  let app = createApp({ authenticate: false, dbPath, modelPresets });
  let appUrl = await start(app);
  t.after(async () => {
    await Promise.all([stop(stub), stop(app)]);
    await rm(dir, { recursive: true, force: true });
  });

  async function request(path, input, expected = 200, method = input ? 'POST' : 'GET') {
    const options = input ? {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    } : { method };
    const response = await fetch(appUrl + path, options);
    assert.equal(response.status, expected);
    return response.json();
  }

  for (const [path, heading] of [
    ['/', '模型配置'], ['/trial', 'Agent 试用'], ['/logs', '对话日志'], ['/qa', 'QA 知识库'], ['/agents', 'Agent 搭建'],
  ]) {
    const response = await fetch(appUrl + path);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(heading));
  }

  const config = { modelId: 'kimi-code' };
  await request('/api/config/test', config);
  await request('/api/config', { modelId: 'backup' });
  assert.equal((await request('/api/config')).selectedModelId, 'backup');
  await request('/api/config', { ...config, baseUrl: upstream, apiKey: 'unlisted' }, 400);
  await request('/api/config/test', { modelId: 'unlisted' }, 400);
  await request('/api/config', config);
  assert.deepEqual(await request('/api/config'), {
    selectedModelId: 'kimi-code',
    models: [
      { id: 'kimi-code', label: 'Kimi Code', configured: true },
      { id: 'backup', label: '备用预设', configured: true },
    ],
  });
  assert.equal(requests[0].url, '/coding/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer test-secret');
  assert.equal(requests[0].payload.reasoning_effort, 'low');
  assert.equal(requests[0].payload.response_format.type, 'json_object');

  const [{ id: agentId }] = await request('/api/agents');
  const { id: sessionId } = await request('/api/sessions', { agentId }, 201);
  const ask = (question) => request('/api/turns', { question, agentId, sessionId }, 201);
  const qa = await ask('七天可以退吗？');
  assert.equal(qa.result, 'qa');
  assert.equal(qa.intent, '退货政策');
  assert.equal(qa.evidence.answer, qa.answer);
  const warranty = await ask('商品质保多久？');
  assert.equal(warranty.intent, '保修政策');
  const warrantyInput = JSON.parse(requests.at(-1).payload.messages.at(-1).content);
  assert.equal(warrantyInput.history[0].answer, qa.answer);
  assert.deepEqual(warrantyInput.candidates.map(({ id }) => id), ['warranty']);
  const fallback = await ask('能帮我修改订单地址吗？');
  assert.equal(fallback.result, 'fallback');
  assert.ok(fallback.path.includes('默认分支'));
  const failed = await ask('模拟失败');
  assert.equal(failed.result, 'failed');
  assert.match(failed.error, /HTTP 429/);
  assert.doesNotMatch(JSON.stringify(failed), /private upstream content|test-secret/);

  const [seedScene] = await request('/api/qa');
  const [returns, warrantyIntent] = seedScene.intents;
  const old = returns.entries[0];
  const testInput = { intentId: returns.id, question: old.question };
  assert.equal((await request('/api/qa/test', testInput)).entry.id, old.id);
  assert.equal((await request('/api/qa/test', {
    ...testInput, question: '商品质保多久？',
  })).entry, null);
  assert.equal((await request('/api/qa/test', {
    ...testInput, intentId: warrantyIntent.id, question: '商品质保多久？',
  })).entry.id, 'warranty');

  const impact = await request('/api/qa/scenes/' + seedScene.id + '/impact');
  assert.equal(impact.intentCount, 2);
  assert.equal(impact.entryCount, 2);
  assert.equal(impact.bindings.length, 2);
  await request('/api/qa/scenes/' + seedScene.id, undefined, 409, 'DELETE');
  await request('/api/qa/intents/' + returns.id, undefined, 409, 'DELETE');

  const { id: sceneId } = await request('/api/qa/scenes', { name: '售前' }, 201);
  await request('/api/qa/scenes/' + sceneId, { name: '售前咨询' }, 200, 'PATCH');
  const { id: intentId } = await request('/api/qa/intents', { name: '配送', sceneId }, 201);
  await request('/api/qa/intents/' + intentId, { name: '配送周期' }, 200, 'PATCH');
  await request('/api/qa/entries', { intentId, question: '', answer: '答案' }, 400);
  const { id: entryId } = await request('/api/qa/entries', {
    intentId, question: '多久发货？', answer: '三个工作日。', variants: ['何时发货？', '何时发货？', ''],
  }, 201);
  const customScene = (await request('/api/qa')).find(({ id }) => id === sceneId);
  assert.equal(customScene.name, '售前咨询');
  assert.equal(customScene.intents[0].name, '配送周期');
  assert.deepEqual(customScene.intents[0].entries[0].variants, ['何时发货？']);
  await request('/api/qa/entries/' + entryId, undefined, 200, 'DELETE');
  await request('/api/qa/intents/' + intentId, undefined, 200, 'DELETE');
  const { id: cascadeId } = await request('/api/qa/intents', { name: '测试级联', sceneId }, 201);
  await request('/api/qa/entries', { intentId: cascadeId, question: '问题', answer: '答案' }, 201);
  await request('/api/qa/scenes/' + sceneId, undefined, 200, 'DELETE');
  await request('/api/qa/intents/' + cascadeId + '/impact', undefined, 404);

  await request('/api/qa/entries/' + old.id, { ...old, answer: '修订后的答案。' }, 200, 'PATCH');
  assert.equal((await ask('七天可以退吗？')).answer, '修订后的答案。');
  await request('/api/qa/entries/' + old.id, undefined, 200, 'DELETE');
  assert.equal((await ask('七天可以退吗？')).result, 'fallback');

  await stop(app);
  app = createApp({ authenticate: false, dbPath, modelPresets });
  appUrl = await start(app);
  assert.deepEqual(await request('/api/logs?id=' + qa.id), [qa]);
  assert.equal((await request('/api/logs?sessionId=' + sessionId)).length, 6);
  assert.deepEqual(await request('/api/logs?result=failed'), [failed]);
  assert.equal((await request('/api/config')).selectedModelId, 'kimi-code');
  assert.deepEqual((await request('/api/qa'))[0].intents[0].entries, []);

  const configPath = '/api/agents/' + agentId;
  const before = await request(configPath);
  const problem = await request(configPath, { ...before, defaultTarget: 'missing' }, 400, 'PATCH');
  assert.equal(problem.field, 'defaultTarget');
  const invalidEntry = await request(configPath, { ...before, entry: 'missing' }, 400, 'PATCH');
  assert.equal(invalidEntry.field, 'entry');
  const invalidTarget = await request(configPath, {
    ...before, routes: [{ ...before.routes[0], target: 'missing' }, before.routes[1]],
  }, 400, 'PATCH');
  assert.equal(invalidTarget.field, 'routes.0.target');
  const invalidQa = await request(configPath, {
    ...before, nodes: [{ ...before.nodes[0], qaIntentId: 'missing' }, before.nodes[1]],
  }, 400, 'PATCH');
  assert.equal(invalidQa.field, 'nodes.0.qaIntentId');
  assert.deepEqual(await request(configPath), before);

  const renamed = { ...before.nodes[1], name: '保修答复节点', prompt: '只匹配保修政策。' };
  const updated = await request(configPath, {
    ...before, classifierPrompt: '优先区分退货与保修。', nodes: [before.nodes[0], renamed],
    routes: [before.routes[0], { ...before.routes[1], name: '保修咨询' }],
    fallback: '请补充订单情况。',
  }, 200, 'PATCH');
  assert.notEqual(updated.version, before.version);
  await request(configPath, before, 409, 'PATCH');
  const priorTurn = await ask('商品质保多久？');
  assert.equal(priorTurn.configId, before.version);
  assert.ok(priorTurn.path.includes('保修问答'));
  const { id: updatedSession } = await request('/api/sessions', { agentId }, 201);
  const updatedTurn = await request('/api/turns', { agentId, sessionId: updatedSession, question: '商品质保多久？' }, 201);
  assert.equal(updatedTurn.configId, updated.version);
  assert.equal(updatedTurn.intent, '保修咨询');
  assert.ok(updatedTurn.path.includes('保修答复节点'));
  assert.match(requests.at(-2).payload.messages[0].content, /优先区分退货与保修/);
  assert.match(requests.at(-1).payload.messages[0].content, /只匹配保修政策/);
  const defaultTurn = await request('/api/turns', { agentId, sessionId: updatedSession, question: '我要换地址' }, 201);
  assert.equal(defaultTurn.answer, '请补充订单情况。');
  assert.deepEqual(defaultTurn.path, ['开始', '意图分类', '默认分支', '兜底回复']);

  const direct = await request('/api/agents', {
    ...updated, name: '第二个 Agent', entry: renamed.id,
  }, 201);
  assert.notEqual(direct.id, agentId);
  assert.equal((await request('/api/agents')).length, 2);
  const { id: directSession } = await request('/api/sessions', { agentId: direct.id }, 201);
  const turn = await request('/api/turns', {
    agentId: direct.id, sessionId: directSession, question: '商品质保多久？',
  }, 201);
  assert.deepEqual(turn.path, ['开始', '保修答复节点', 'QA 直答']);
  assert.equal(turn.agent, '第二个 Agent');
  assert.equal((await request('/api/qa/intents/' + warrantyIntent.id + '/impact')).bindings.length, 2);

  const chain = await request('/api/agents', {
    ...updated, name: '多节点客服', entry: 'rewrite',
    nodes: [
      { id: 'rewrite', name: '整理提问', type: 'prompt', prompt: '展开口语缩写', next: 'second-classifier' },
      { id: 'second-classifier', name: '第二次分类', type: 'classifier', prompt: '区分质保和其他问题',
        routes: [updated.routes[1]], defaultTarget: 'reply' },
      { ...renamed, next: 'reply' },
      { id: 'reply', name: '转接引导', type: 'reply', reply: '请提供商品型号。' },
    ],
    routes: [],
  }, 201);
  const { id: chainSession } = await request('/api/sessions', { agentId: chain.id }, 201);
  const chainAsk = (question) => request('/api/turns', { agentId: chain.id, sessionId: chainSession, question }, 201);
  const chainTurn = await chainAsk('保多久');
  assert.equal(chainTurn.question, '保多久');
  assert.deepEqual(chainTurn.path, ['开始', '整理提问', '第二次分类', '保修答复节点', 'QA 直答']);
  assert.match(requests.at(-3).payload.messages[0].content, /展开口语缩写/);
  assert.match(requests.at(-2).payload.messages[0].content, /区分质保和其他问题/);
  assert.equal((await chainAsk('其他问题')).answer, '请提供商品型号。');
  const cycle = await request('/api/agents/' + chain.id, {
    ...chain, nodes: chain.nodes.map((node) => node.id === renamed.id ? { ...node, next: 'rewrite' } : node),
  }, 400, 'PATCH');
  assert.match(cycle.error, /循环/);

  await stop(app);
  app = createApp({ authenticate: false, dbPath, modelPresets });
  appUrl = await start(app);
  assert.equal((await request(configPath)).version, updated.version);
  assert.equal((await ask('商品质保多久？')).configId, before.version);

  const contextPath = '/api/agents/' + chain.id;
  const context = { recentTurns: 2, prompt: '保留原始订单号。' };
  for (const [invalid, field] of [[{ ...context, recentTurns: 3 }, 'context.recentTurns'], [{ ...context, prompt: ' ' }, 'context.prompt']]) {
    const problem = await request(contextPath, { ...chain, context: invalid }, 400, 'PATCH');
    assert.equal(problem.field, field);
  }
  const compact = await request(contextPath, { ...chain, context }, 200, 'PATCH');
  assert.deepEqual((await request(contextPath)).context, context);
  const { id: compactSession } = await request('/api/sessions', { agentId: chain.id }, 201);
  const compactAsk = (question) => request('/api/turns', { agentId: chain.id, sessionId: compactSession, question }, 201);
  const inputsSince = (index) => requests.slice(index).map(({ payload }) => JSON.parse(payload.messages.at(-1).content));
  const startTurns = requests.length;
  for (const question of ['订单号 A17', '模拟失败', '已寄回', '查询进度']) await compactAsk(question);
  assert.equal(inputsSince(startTurns).some((input) => input.turns || input.summary), false);

  // The pinned two-turn session must keep working after editing the Agent and restarting.
  await request(contextPath, { ...compact, context: { recentTurns: 6, prompt: '保留商品型号。' } }, 200, 'PATCH');
  rejectSummary = true;
  assert.match((await compactAsk('保多久')).error, /上下文压缩失败/);
  rejectSummary = false;
  const firstCompression = requests.length;
  assert.equal((await compactAsk('保多久')).result, 'qa');
  assert.match(requests[firstCompression].payload.messages[0].content, /保留原始订单号/);
  const [summaryCall, ...workflow] = inputsSince(firstCompression);
  assert.deepEqual(summaryCall, { previousSummary: '', turns: [{ question: '订单号 A17', answer: '请提供商品型号。' }] });
  assert.equal(workflow.length, 3);
  for (const input of workflow) {
    assert.equal(input.summary, '订单号 A17');
    assert.deepEqual(input.history.map((turn) => turn.question), ['已寄回', '查询进度']);
  }
  await stop(app);
  app = createApp({ authenticate: false, dbPath, modelPresets });
  appUrl = await start(app);
  const restartIndex = requests.length;
  await compactAsk('新的追问');
  const [resumed, next] = inputsSince(restartIndex);
  assert.equal(resumed.previousSummary, '订单号 A17');
  assert.deepEqual(resumed.turns.map((turn) => turn.question), ['已寄回']);
  assert.equal(next.summary, '订单号 A17，已寄回');
  assert.deepEqual(next.history.map((turn) => turn.question), ['查询进度', '保多久']);

  const { id: freshSession } = await request('/api/sessions', { agentId: chain.id }, 201);
  const newIndex = requests.length;
  for (let i = 0; i < 7; i++) {
    await request('/api/turns', { agentId: chain.id, sessionId: freshSession, question: '新会话 ' + i }, 201);
  }
  const fresh = inputsSince(newIndex);
  assert.deepEqual(fresh[0].history, []);
  assert.equal(fresh.at(-1).history.length, 6);
  assert.ok(fresh.every((input) => !input.turns && !input.summary));
});

test('删除意图分类和 Agent 后的工作流、知识绑定和历史会话', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'zhida-delete-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const options = { dbPath, modelPresets: [{ id: 'local-test', model: 'local-test', key: 'local-test' }] };
  let app = createApp({ ...options, authenticate: false });
  t.after(async () => {
    if (app.listening) await stop(app);
    await rm(dir, { recursive: true, force: true });
  });
  let base = await start(app);
  async function request(path, method = 'GET', input, expected = 200) {
    const response = await fetch(base + path, {
      method, headers: input ? { 'Content-Type': 'application/json' } : {}, body: JSON.stringify(input),
    });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }

  const [{ id: agentId }] = await request('/api/agents');
  const path = '/api/agents/' + agentId;
  const legacy = await request(path);
  assert.equal(legacy.classifierEnabled, true);
  const library = await request('/api/rag', 'POST', { name: '测试资料' }, 201);
  const intentId = legacy.nodes[0].qaIntentId;
  const reply = { id: 'handoff', type: 'reply', name: '接入人工', reply: '正在转接。' };
  const knowledge = { ...legacy.nodes[0], ragLibraryId: library.id, next: reply.id };
  const classification = { id: 'custom-classifier', type: 'classifier', name: '自定义分类',
    routes: [{ ...legacy.routes[0], target: knowledge.id }], defaultTarget: reply.id };
  const draft = {
    ...legacy, classifierEnabled: false, classifierPrompt: '旧提示词', defaultTarget: '已移除的旧目标',
    entry: reply.id, nodes: [knowledge, classification, reply], layout: { classifier: { left: 45, top: 60 } },
  };
  for (const [changes, field] of [
    [{ classifierEnabled: 'false' }, 'classifierEnabled'],
    [{ entry: 'classifier' }, 'entry'],
    [{ nodes: [{ ...knowledge, next: 'classifier' }, classification, reply] }, 'nodes.0.next'],
    [{ nodes: [knowledge, { ...classification, defaultTarget: 'classifier' }, reply] }, 'nodes.1.defaultTarget'],
    [{ nodes: [knowledge, { ...classification, routes: [{ ...legacy.routes[0], target: 'classifier' }] }, reply] }, 'nodes.1.routes.0.target'],
    [{ nodes: [knowledge, classification, { ...reply, id: 'classifier' }] }, 'nodes.2.name'],
  ]) {
    assert.equal((await request(path, 'PATCH', { ...draft, ...changes }, 400)).field, field);
  }
  const saved = await request(path, 'PATCH', draft);
  assert.equal(saved.classifierEnabled, false);
  assert.equal(saved.classifierPrompt, '');
  assert.deepEqual(saved.routes, []);
  assert.equal(saved.defaultTarget, 'fallback');
  assert.equal(saved.layout.classifier, undefined);
  assert.deepEqual(saved.nodes[1].routes, classification.routes);
  const session = await request('/api/sessions', 'POST', { agentId }, 201);
  const question = { agentId, sessionId: session.id, question: '帮我转人工' };
  const first = await request('/api/turns', 'POST', question, 201);
  assert.deepEqual(first.path, ['开始', reply.name]);
  const renamed = await request(path, 'PATCH', { ...saved, name: '新名称' });
  const latest = await request('/api/sessions', 'POST', { agentId }, 201);
  const last = await request('/api/turns', 'POST', { ...question, sessionId: latest.id }, 201);
  assert.equal(last.agent, renamed.name);

  const qaImpact = '/api/qa/intents/' + intentId + '/impact';
  const ragImpact = '/api/rag/libraries/' + library.id + '/impact';
  assert.equal((await request(qaImpact)).bindings.length, 1);
  assert.equal((await request(ragImpact)).bindings.length, 1);
  await request(path, 'DELETE', {}, 400);
  await request(path, 'DELETE', { version: saved.version }, 409);
  assert.deepEqual(await request(path), renamed);
  assert.deepEqual(await request(path, 'DELETE', { version: renamed.version }), { ok: true });
  await request(path, 'DELETE', { version: renamed.version }, 404);
  assert.deepEqual(await request('/api/agents'), []);
  assert.deepEqual((await request(qaImpact)).bindings, []);
  assert.deepEqual((await request(ragImpact)).bindings, []);
  await request('/api/qa/intents/' + intentId, 'DELETE');
  await request('/api/rag/libraries/' + library.id, 'DELETE');

  // An unused Agent does not appear in history, even after deletion.
  const unused = await request('/api/agents', 'POST', { ...saved, name: '从未试用', nodes: [reply] }, 201);
  const archived = { id: agentId, name: renamed.name, deleted: true };
  assert.deepEqual(await request('/api/agents?scope=history'), [
    { id: unused.id, name: unused.name, version: unused.version }, archived,
  ]);
  await request('/api/agents/' + unused.id, 'DELETE', { version: unused.version });
  await stop(app);
  app = createApp({ ...options, authenticate: false });
  base = await start(app);
  await request(path, 'GET', undefined, 404);
  await request(path, 'PATCH', renamed, 404);
  await request('/api/sessions', 'POST', { agentId }, 404);
  await request('/api/turns', 'POST', question, 404);
  await request('/api/turns', 'POST', { ...question, sessionId: latest.id }, 404);
  assert.deepEqual(await request('/api/agents'), []);
  assert.deepEqual(await request('/api/agents?scope=history'), [archived]);
  assert.deepEqual(await request('/api/logs?id=' + last.id), [last]);
  assert.deepEqual((await request('/api/conversations/' + session.id)).turns, [first]);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const versions = db.prepare('SELECT id FROM agent_configs WHERE agentId=?').all(agentId);
    assert.deepEqual(versions.map(({ id }) => id).sort(), [legacy.version, saved.version, renamed.version].sort());
  } finally {
    db.close();
  }
});
