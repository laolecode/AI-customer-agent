import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createAuth } from '../auth.js';
import { createApp } from '../server.js';

test('游客可免登录试用，管理模块和会话按身份隔离', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'zhida-access-'));
  const dbPath = join(dir, 'workbench.sqlite');
  const db = new DatabaseSync(dbPath);
  createAuth(db).add('first-admin', 'temporary-test-1234');
  db.close();
  const app = createApp({ dbPath, modelPresets: [] });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    await new Promise((resolve) => app.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + app.address().port;
  const request = (path, { method = 'GET', cookie, data, headers = {} } = {}) =>
    fetch(base + path, { method, redirect: 'manual', headers: {
      ...(cookie && { Cookie: cookie }),
      ...(data && { 'Content-Type': 'application/json', 'X-Zhida-Request': '1' }), ...headers,
    }, body: JSON.stringify(data) });
  const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/')).headers.get('location'), '/login');
  assert.equal((await request('/login')).status, 200);
  assert.equal((await request('/api/agents')).status, 401);
  const guest = cookieOf(await request('/trial'));
  const other = cookieOf(await request('/trial'));
  for (const path of ['/api/users', '/api/config', '/api/qa', '/api/logs', '/api/conversations', '/api/agents?scope=history']) {
    assert.equal((await request(path, { cookie: guest })).status, 401);
  }
  const [{ id: agentId }] = await (await request('/api/agents', { cookie: guest })).json();
  const created = await request('/api/sessions', { method: 'POST', cookie: guest, data: { agentId } });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const own = await request('/api/conversations/' + id, { cookie: guest });
  assert.equal(own.status, 200);
  assert.equal((await own.json()).session.configId, undefined);
  assert.equal((await request('/api/conversations/' + id, { cookie: other })).status, 404);
  assert.equal((await request('/api/turns', { method: 'POST', cookie: other, data: { agentId, sessionId: id, question: '怎么退款' } })).status, 404);
  const login = async (username, password) =>
    request('/api/login', { method: 'POST', data: { username, password }, headers: { 'X-Forwarded-Proto': 'https' } });
  const signed = await login('first-admin', 'temporary-test-1234');
  assert.equal(signed.status, 200);
  assert.match(signed.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Max-Age=28800; Secure/);
  const admin = cookieOf(signed);
  const newUser = { username: 'second-admin', password: 'temporary-test-5678' };
  assert.equal((await request('/api/users', { method: 'POST', cookie: guest, data: newUser })).status, 401);
  assert.equal((await request('/api/users', { method: 'POST', cookie: admin, data: newUser,
    headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const newAccount = await request('/api/users', { method: 'POST', cookie: admin, data: newUser });
  assert.equal(newAccount.status, 201);
  assert.equal((await request('/api/users', { method: 'POST', cookie: admin, data: newUser })).status, 409);
  const user = await newAccount.json();
  const list = await (await request('/api/users', { cookie: admin })).json();
  assert.deepEqual(list.map(({ name }) => name), ['first-admin', 'second-admin']);
  assert.equal(list.some((entry) => entry.hash || entry.salt || entry.password), false);
  const second = cookieOf(await login(newUser.username, newUser.password));
  const reset = await request('/api/users/' + user.id + '/password', {
    method: 'PATCH', cookie: admin, data: { password: 'changed-test-1234' },
  });
  assert.equal(reset.status, 200);
  assert.equal((await request('/api/config', { cookie: second })).status, 401);
  assert.equal((await login(newUser.username, newUser.password)).status, 401);
  assert.equal((await login(newUser.username, 'changed-test-1234')).status, 200);
  await request('/api/logout', { method: 'POST', cookie: admin, headers: { 'X-Zhida-Request': '1' } });
  assert.equal((await request('/api/config', { cookie: admin })).status, 401);
});
