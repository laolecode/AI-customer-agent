import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConversationReader } from '../conversations.js';

test('会话与轮次分页保留老轮次的定位能力', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, agentId TEXT, configId TEXT, createdAt TEXT);
      CREATE TABLE executions (id TEXT PRIMARY KEY, sessionId TEXT, createdAt TEXT, result TEXT, payload TEXT);
    `);
    const saveSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
    const saveTurn = db.prepare('INSERT INTO executions VALUES (?, ?, ?, ?, ?)');
    const start = Date.UTC(2026, 11, 8);
    const date = (seconds) => new Date(start + seconds * 1000).toISOString();
    function execution(sessionId, number, timestamp) {
      const id = sessionId + '-' + number;
      const payload = { id, sessionId, agent: '客服', question: '问题 ' + number, answer: '答案', result: 'qa' };
      saveTurn.run(id, sessionId, timestamp, 'qa', JSON.stringify(payload));
      return id;
    }
    saveSession.run('long-session', 'agent', 'version', date(0));
    for (let i = 1; i <= 52; i++) execution('long-session', i, date(i));
    for (let i = 0; i < 30; i++) {
      const id = 'session-' + i;
      saveSession.run(id, 'agent', 'version', date(53 + i));
      execution(id, 1, date(53 + i));
    }
    const reader = createConversationReader(db);
    const first = reader.list(new URLSearchParams());
    assert.equal(first.items.length, 30);
    assert.equal(first.nextOffset, 30);
    const second = reader.list(new URLSearchParams({ offset: first.nextOffset }));
    assert.deepEqual(second.items.map(({ sessionId, matchedCount }) => [sessionId, matchedCount]), [['long-session', 52]]);
    assert.equal(second.nextOffset, null);

    const details = reader.read('long-session', new URLSearchParams({ id: 'long-session-1' }));
    assert.equal(details.focused.id, 'long-session-1');
    assert.equal(details.turns.length, 50);
    assert.equal(details.turns[0].id, 'long-session-3');
    assert.equal(details.turns.at(-1).id, 'long-session-52');
    const earlier = reader.read('long-session', new URLSearchParams({ before: details.nextBefore }));
    assert.deepEqual(earlier.turns.map(({ id }) => id), ['long-session-1', 'long-session-2']);
    assert.equal(earlier.nextBefore, null);
  } finally {
    db.close();
  }
});
