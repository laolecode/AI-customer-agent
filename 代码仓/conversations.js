import { error } from './validation.js';
import { executionScope, issueKey, parseExecutionScope, resultTypes } from './execution-query.js';

function integer(value, fallback, label) {
  const result = value == null || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw error(400, label + '无效。');
  return result;
}

export function createConversationReader(db) {
  db.function('issue_key', { deterministic: true }, issueKey);
  const listQuery = db.prepare(`
    WITH matched AS (
      SELECT e.rowid AS position, e.id AS executionId, e.sessionId, s.agentId,
        e.createdAt AS matchedAt, e.result,
        json_extract(e.payload, '$.agent') AS agent,
        json_extract(e.payload, '$.question') AS question,
        row_number() OVER (PARTITION BY e.sessionId ORDER BY e.createdAt DESC, e.rowid DESC) AS rank,
        count(*) OVER (PARTITION BY e.sessionId) AS matchedCount
      FROM executions e JOIN sessions s ON s.id=e.sessionId
      WHERE ($session='' OR e.sessionId=$session) AND ($id='' OR e.id=$id)
        AND ${executionScope} AND ($result='' OR e.result=$result)
        AND ($question='' OR issue_key(json_extract(e.payload, '$.question'))=$question)
        AND ($query='' OR instr(lower(json_extract(e.payload, '$.question')),lower($query)) > 0
          OR instr(lower(json_extract(e.payload, '$.answer')),lower($query)) > 0)
    )
    SELECT executionId, sessionId, agentId, agent, matchedAt, result, question, matchedCount,
      (SELECT max(e.createdAt) FROM executions e WHERE e.sessionId=matched.sessionId) AS latestAt
    FROM matched WHERE rank=1 ORDER BY latestAt DESC, position DESC LIMIT 31 OFFSET $offset
  `);
  const sessionQuery = db.prepare('SELECT id, agentId, configId, createdAt FROM sessions WHERE id=?');
  const turnsQuery = db.prepare(`
    SELECT rowid AS position, payload FROM executions WHERE sessionId=? AND (0=? OR rowid<?)
    ORDER BY rowid DESC LIMIT 51
  `);
  const turnQuery = db.prepare('SELECT payload FROM executions WHERE sessionId=? AND id=?');

  function list(params) {
    const scope = parseExecutionScope(params);
    const offset = integer(params.get('offset'), 0, '分页位置');
    const result = params.get('result') || '';
    if (result && !resultTypes.includes(result)) throw error(400, '未知的回答结果。');
    const rows = listQuery.all({
      ...scope, offset, result,
      session: params.get('sessionId')?.trim() || '', id: params.get('id') || '',
      query: params.get('q')?.trim().slice(0, 200) || '',
      question: issueKey(params.get('question')?.slice(0, 2000) || ''),
    });
    return { items: rows.slice(0, 30), nextOffset: rows.length > 30 ? offset + 30 : null };
  }

  function read(id, params) {
    const session = sessionQuery.get(id);
    if (!session) throw error(404, '会话不存在。');
    const before = integer(params.get('before'), 0, '轮次位置');
    const focus = params.get('id');
    const focused = focus ? turnQuery.get(id, focus) : null;
    if (focus && !focused) throw error(404, '此会话中找不到指定轮次。');
    const rows = turnsQuery.all(id, before, before);
    const page = rows.slice(0, 50);
    const nextBefore = rows.length > 50 ? page.at(-1).position : null;
    return {
      session,
      turns: page.reverse().map(({ payload }) => JSON.parse(payload)),
      nextBefore,
      focused: focused ? JSON.parse(focused.payload) : null,
    };
  }

  return { list, read };
}
