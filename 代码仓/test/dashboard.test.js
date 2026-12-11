import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createConversationReader } from '../conversations.js';
import { createDashboardReader } from '../dashboard.js';

test('看板按业务时区聚合，问题下钻按整条问题与结果匹配', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, agentId TEXT, configId TEXT, createdAt TEXT);
      CREATE TABLE executions (id TEXT PRIMARY KEY, sessionId TEXT, createdAt TEXT, result TEXT, payload TEXT);
      INSERT INTO sessions VALUES ('s1','a1','v1',''), ('s2','a2','v2',''), ('empty','a1','v1','');
    `);
    const insert = db.prepare('INSERT INTO executions VALUES (?, ?, ?, ?, ?)');
    function add(id, session, time, result, question, elapsedMs = 10) {
      insert.run(id, session, time, result, JSON.stringify({ agent: session, question, elapsedMs }));
    }
    add('outside', 's1', '2026-12-07T15:59:59.999Z', 'failed', '请更新地址');
    add('first', 's1', '2026-12-07T16:00:00.000Z', 'fallback', '更新  地址', 20);
    add('same', 's1', '2026-12-08T00:01:00.000Z', 'fallback', '更新 地址', 30);
    add('partial', 's1', '2026-12-08T00:02:00.000Z', 'fallback', '更新 地址 的流程', 40);
    add('result', 's1', '2026-12-08T00:03:00.000Z', 'failed', '更新 地址', 50);
    add('agent', 's2', '2026-12-08T00:04:00.000Z', 'fallback', '更新 地址');
    add('end', 's1', '2026-12-08T16:00:00.000Z', 'qa', '结束边界');
    const dashboard = createDashboardReader(db);
    const conversations = createConversationReader(db);
    const scope = new URLSearchParams({
      agentId: 'a1', timeZone: 'Asia/Shanghai', start: '2026-12-07T16:00:00.000Z', end: '2026-12-08T16:00:00.000Z',
    });
    const data = dashboard.summary(scope);
    assert.deepEqual(data.trend, [{ date: '2026-12-08', questions: 4 }]);
    assert.equal(data.questions, 4);
    assert.equal(data.sessions, 1);
    assert.equal(data.averageMs, 35);
    assert.deepEqual(data.results, { qa: 0, rag: 0, fallback: 3, failed: 1 });
    const issue = data.issues.find(({ question, result }) => question === '更新 地址' && result === 'fallback');
    assert.deepEqual(issue, { question: '更新 地址', result: 'fallback', count: 2, latestAt: '2026-12-08T00:01:00.000Z' });
    const drill = new URLSearchParams(scope);
    drill.set('result', issue.result);
    drill.set('question', issue.question);
    assert.deepEqual(conversations.list(drill).items.map(({ executionId, matchedCount }) =>
      [executionId, matchedCount]), [['same', 2]]);
    scope.set('agentId', 'missing');
    assert.deepEqual(dashboard.summary(scope), {
      sessions: 0, questions: 0, averageMs: null, results: { qa: 0, rag: 0, fallback: 0, failed: 0 }, trend: [], issues: [],
    });
  } finally {
    db.close();
  }
});
