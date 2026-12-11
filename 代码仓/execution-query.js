import { error } from './validation.js';

export const resultTypes = ['qa', 'rag', 'fallback', 'failed'];

export const executionScope = `
  ($agent='' OR s.agentId=$agent)
  AND ($start='' OR e.createdAt >= $start)
  AND ($end='' OR e.createdAt < $end)
`;

function boundary(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.toISOString() !== value) {
    throw error(400, '日期范围须为有效的 ISO 时间。');
  }
  return value;
}

export function parseExecutionScope(params) {
  const start = boundary(params.get('start'));
  const end = boundary(params.get('end'));
  if (start && end && end <= start) throw error(400, '结束时间必须晚于开始时间。');
  return { start, end, agent: params.get('agentId') || '' };
}

export function issueKey(question) {
  return question.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}
