import { randomUUID } from 'node:crypto';
import { sampleAgent } from './agent.js';
import { transaction } from './database.js';
import { error } from './validation.js';
import { contextWindows, defaultContext } from './public/context-settings.js';

function invalid(field, message) {
  throw Object.assign(error(400, message), { field });
}

function text(value, max, field, label, required = true) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    invalid(field, label + '须填写，且最多 ' + max + ' 个字符。');
  }
  return value.trim();
}

function identifier(value, field) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,80}$/.test(value)) {
    invalid(field, '该项标识无效。');
  }
  return value;
}

function records(value, field, title) {
  if (!Array.isArray(value) || value.length > 24 ||
      value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    invalid(field, title + '最多可配置 24 项。');
  }
  return value;
}

function validate(input, qa, rag) {
  const name = text(input.name, 100, 'name', 'Agent 名称');
  const context = input.context === undefined ? defaultContext : input.context;
  if (!contextWindows.includes(context?.recentTurns)) invalid('context.recentTurns', '请选择有效的上下文轮数。');
  const contextPrompt = text(context.prompt, 4000, 'context.prompt', '上下文压缩提示词');
  const classifierEnabled = input.classifierEnabled === undefined ? true : input.classifierEnabled;
  if (typeof classifierEnabled !== 'boolean') invalid('classifierEnabled', '分类节点开关无效。');
  const classifierPrompt = classifierEnabled ? text(input.classifierPrompt ?? '', 4000, 'classifierPrompt', '分类提示词', false) : '';
  const fallback = text(input.fallback, 4000, 'fallback', '兜底话术');
  const rawNodes = records(input.nodes, 'nodes', '节点');
  const targets = new Set(['start', 'classifier', 'fallback']);
  rawNodes.forEach((node, index) => {
    const field = 'nodes.' + index + '.name';
    const id = identifier(node.id, field);
    if (targets.has(id)) invalid(field, '节点标识重复或被保留。');
    targets.add(id);
  });
  targets.delete('start');
  if (!classifierEnabled) targets.delete('classifier');

  function target(value, path, label) {
    if (!targets.has(value)) invalid(path, label + '请选择有效的目标节点。');
    return value;
  }

  function branches(value, prefix) {
    const routeIds = new Set();
    const routeNames = new Set();
    return records(value, prefix, '意图分支').map((route, index) => {
      const path = prefix + '.' + index;
      const id = identifier(route.id, path + '.name');
      const name = text(route.name, 100, path + '.name', '意图名称');
      if (routeIds.has(id) || routeNames.has(name)) invalid(path + '.name', '意图名称和标识须唯一。');
      routeIds.add(id);
      routeNames.add(name);
      return { id, name, description: text(route.description, 1000, path + '.description', '意图说明'),
        target: target(route.target, path + '.target', '「' + name + '」') };
    });
  }

  const nodes = rawNodes.map((node, index) => {
    const path = 'nodes.' + index;
    const { id } = node;
    const name = text(node.name, 100, path + '.name', '节点名称');
    const type = node.type || 'answer';
    const prompt = text(node.prompt ?? '', 4000, path + '.prompt', '节点提示词', type === 'prompt');
    if (type === 'prompt') return { id, name, type, prompt, next: target(node.next, path + '.next', '提示词节点') };
    if (type === 'classifier') {
      const routes = branches(node.routes, path + '.routes');
      if (!routes.length) invalid(path + '.routes', '意图分类至少需要一条分支。');
      return { id, name, type, prompt, routes, defaultTarget: target(node.defaultTarget, path + '.defaultTarget', '默认分支') };
    }
    if (type === 'reply') return { id, name, type, reply: text(node.reply, 4000, path + '.reply', '回复话术') };
    if (type !== 'answer') invalid(path + '.name', '请选择有效的节点类型。');
    const qaIntentId = node.qaIntentId ? identifier(node.qaIntentId, path + '.qaIntentId') : null;
    const ragLibraryId = node.ragLibraryId ? identifier(node.ragLibraryId, path + '.ragLibraryId') : null;
    if (qaIntentId && !qa.findIntent(qaIntentId)) invalid(path + '.qaIntentId', '「' + name + '」请选择有效的 QA 二层意图。');
    if (ragLibraryId && !rag.findLibrary(ragLibraryId)) invalid(path + '.ragLibraryId', '「' + name + '」请选择有效的 RAG 知识库。');
    if (!qaIntentId && !ragLibraryId) invalid(path + '.qaIntentId', '「' + name + '」请至少绑定 QA 意图或 RAG 知识库。');
    return { id, name, type, prompt, qaIntentId, ragLibraryId,
      next: target(node.next ?? 'fallback', path + '.next', '知识未命中') };
  });

  const routes = classifierEnabled ? branches(input.routes, 'routes') : [];
  const entry = target(input.entry, 'entry', '入口');
  const defaultTarget = classifierEnabled ? target(input.defaultTarget, 'defaultTarget', '默认分支') : 'fallback';
  const visited = new Set();
  const active = new Set();
  const edges = new Map();
  if (classifierEnabled) edges.set('classifier', [
    ...routes.map((route, i) => [route.target, 'routes.' + i + '.target']),
    [defaultTarget, 'defaultTarget'],
  ]);
  nodes.forEach((node, index) => {
    const path = 'nodes.' + index;
    edges.set(node.id, node.routes ? [
      ...node.routes.map((route, i) => [route.target, path + '.routes.' + i + '.target']),
      [node.defaultTarget, path + '.defaultTarget'],
    ] : node.next ? [[node.next, path + '.next']] : []);
  });
  function visit(id, field) {
    if (active.has(id)) invalid(field, '此连线会形成循环，请选择其他节点。');
    if (visited.has(id)) return;
    if (id === 'classifier' && !routes.length) invalid('routes', '意图分类至少需要一条意图分支。');
    active.add(id);
    for (const [to, path] of edges.get(id) || []) visit(to, path);
    active.delete(id);
    visited.add(id);
  }
  visit(entry, 'entry');
  for (const [id, links] of edges) {
    if (id === 'classifier' && !routes.length) continue;
    if (links.length) visit(id, 'entry');
  }
  const layout = {};
  for (const id of ['start', ...targets]) {
    const point = input.layout?.[id];
    if (Number.isFinite(point?.left) && Number.isFinite(point?.top) &&
        point.left >= 0 && point.left <= 790 && point.top >= 0 && point.top <= 40_000) {
      layout[id] = { left: Math.round(point.left), top: Math.round(point.top) };
    }
  }
  return { name, classifierEnabled, classifierPrompt, fallback, nodes, routes, entry, defaultTarget, layout,
    context: { recentTurns: context.recentTurns, prompt: contextPrompt } };
}

const initial = {
  name: sampleAgent.name,
  context: defaultContext,
  classifierPrompt: '',
  fallback: sampleAgent.fallback,
  entry: 'classifier',
  defaultTarget: 'fallback',
  routes: sampleAgent.branches.map(({ intentId, label, description }) => ({
    id: intentId, name: label, description, target: intentId,
  })),
  nodes: sampleAgent.branches.map(({ intentId, node }) => ({
    id: intentId, name: node, prompt: '', qaIntentId: intentId, ragLibraryId: null,
  })),
};

export function createAgentStore(db, qa, rag) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_configs (
        id TEXT PRIMARY KEY, agentId TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, version TEXT NOT NULL REFERENCES agent_configs(id)
      );
    `);
    if (db.prepare('SELECT id FROM workbench_migrations WHERE id=?').get('agent-config-v1')) return;
    db.prepare('INSERT INTO agent_configs VALUES (?, ?, ?)').run(sampleAgent.version, sampleAgent.id, JSON.stringify(initial));
    db.prepare('INSERT INTO agents VALUES (?, ?)').run(sampleAgent.id, sampleAgent.version);
    db.prepare('INSERT INTO workbench_migrations VALUES (?)').run('agent-config-v1');
  });
  const readConfig = (row) => ({ id: row.agentId, version: row.id, classifierEnabled: true, ...JSON.parse(row.payload) });

  function get(id, version) {
    const row = version
      ? db.prepare('SELECT c.* FROM agent_configs c JOIN agents a ON a.id=c.agentId WHERE a.id=? AND c.id=?').get(id, version)
      : db.prepare('SELECT c.* FROM agents a JOIN agent_configs c ON c.id=a.version WHERE a.id=?').get(id);
    if (!row) throw error(404, 'Agent 或该会话使用的配置已不存在。');
    return readConfig(row);
  }

  function list() {
    return db.prepare('SELECT c.* FROM agents a JOIN agent_configs c ON c.id=a.version ORDER BY a.rowid')
      .all().map(readConfig);
  }

  function summaries(includeHistory) {
    const active = list().map(({ id, name, version }) => ({ id, name, version }));
    if (!includeHistory) return active;
    const archived = db.prepare(`
      SELECT latest.agentId AS id, json_extract(e.payload, '$.agent') AS name
      FROM (
        SELECT s.agentId, max(e.rowid) AS position
        FROM sessions s JOIN executions e ON e.sessionId=s.id
        WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.id=s.agentId)
        GROUP BY s.agentId
      ) latest JOIN executions e ON e.rowid=latest.position
      ORDER BY latest.position DESC
    `).all();
    return [...active, ...archived.map((agent) => ({ ...agent, deleted: true }))];
  }

  function save(input, existingId) {
    return transaction(db, () => {
      if (existingId && get(existingId).version !== input.version) {
        throw error(409, '配置已在其他页面更新，请重新加载后再编辑。');
      }
      const config = validate(input, qa, rag);
      const id = existingId || randomUUID();
      const version = randomUUID();
      db.prepare('INSERT INTO agent_configs VALUES (?, ?, ?)').run(version, id, JSON.stringify(config));
      db.prepare('INSERT INTO agents VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET version=excluded.version')
        .run(id, version);
      return { id, version, ...config };
    });
  }

  function remove(id, version) {
    return transaction(db, () => {
      const current = get(id);
      if (!version || typeof version !== 'string') invalid('version', '请提供要删除的 Agent 配置版本。');
      if (version !== current.version) throw error(409, '配置已在其他页面更新，请重新加载后再删除。');
      db.prepare('DELETE FROM agents WHERE id=?').run(id);
    });
  }

  function bindingsForIntent(id) {
    return list().flatMap(({ name, nodes }) => nodes.filter(({ qaIntentId }) => qaIntentId === id)
      .map((node) => ({ agent: name, node: node.name })));
  }

  function bindingsForLibrary(id) {
    return list().flatMap(({ name, nodes }) => nodes.filter(({ ragLibraryId }) => ragLibraryId === id)
      .map((node) => ({ agent: name, node: node.name })));
  }

  return { get, list, summaries, save, remove, bindingsForIntent, bindingsForLibrary };
}
