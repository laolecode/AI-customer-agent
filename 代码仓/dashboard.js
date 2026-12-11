import { executionScope, issueKey, parseExecutionScope, resultTypes } from './execution-query.js';
import { error } from './validation.js';

function calendar(timeZone) {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
  } catch {
    throw error(400, '无法识别统计时区。');
  }
}

export function createDashboardReader(db) {
  const executions = db.prepare(`
    SELECT e.sessionId, e.createdAt, e.result,
      json_extract(e.payload, '$.question') AS question,
      json_extract(e.payload, '$.elapsedMs') AS elapsed
    FROM executions e JOIN sessions s ON s.id=e.sessionId
    WHERE ${executionScope}
      AND e.result IN ('qa', 'rag', 'fallback', 'failed')
    ORDER BY e.createdAt DESC, e.rowid DESC
  `);

  function summary(params) {
    const scope = parseExecutionScope(params);
    const formatter = calendar(params.get('timeZone') || 'Asia/Shanghai');
    const sessions = new Set();
    const results = Object.fromEntries(resultTypes.map((type) => [type, 0]));
    const trend = new Map();
    const issues = new Map();
    let total = 0;
    let timed = 0;
    let duration = 0;

    for (const row of executions.iterate(scope)) {
      total++;
      results[row.result]++;
      sessions.add(row.sessionId);

      if (Number.isFinite(row.elapsed) && row.elapsed >= 0) {
        timed++;
        duration += row.elapsed;
      }

      const day = formatter.format(new Date(row.createdAt));
      trend.set(day, (trend.get(day) || 0) + 1);

      if (row.result === 'fallback' || row.result === 'failed') {
        const key = row.result + '\n' + issueKey(row.question);
        const item = issues.get(key);
        if (item) {
          item.count++;
        } else if (issues.size < 20) {
          issues.set(key, { question: row.question, result: row.result, count: 1, latestAt: row.createdAt });
        }
      }
    }

    return {
      sessions: sessions.size, questions: total, results,
      averageMs: timed ? Math.round(duration / timed) : null,
      trend: Array.from(trend, ([date, questions]) => ({ date, questions })).reverse(),
      issues: Array.from(issues.values()),
    };
  }

  return { summary };
}
