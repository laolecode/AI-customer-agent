import { randomUUID } from 'node:crypto';
import { sampleAgent } from './agent.js';
import { transaction } from './database.js';
import { error, field } from './validation.js';
import { issueKey } from './execution-query.js';

const seedScene = 'after-sales-scene';
const levels = {
  scenes: { table: 'qa_scenes', label: '场景' },
  intents: { table: 'qa_intents', label: '意图' },
  entries: { table: 'qa_entries', label: '问答' },
};

function entryData(input) {
  const question = field(input, 'question', 2000);
  const answer = field(input, 'answer', 4000);
  const rawVariants = input.variants ?? [];
  if (!question || !answer) throw error(400, '标准问题和标准答案均为必填项。');
  if (!Array.isArray(rawVariants) || rawVariants.length > 20) throw error(400, '最多可填写 20 条扩展问。');
  const variants = [...new Set(rawVariants.map((value) => field({ value }, 'value', 500)).filter(Boolean))];
  return { question, answer, variants };
}

export function createQaStore(db, bindingsForIntent) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workbench_migrations (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS qa_scenes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS qa_intents (
        id TEXT PRIMARY KEY, sceneId TEXT NOT NULL REFERENCES qa_scenes(id) ON DELETE CASCADE,
        name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS qa_entries (
        id TEXT PRIMARY KEY, intentId TEXT NOT NULL REFERENCES qa_intents(id) ON DELETE CASCADE,
        question TEXT NOT NULL, variants TEXT NOT NULL, answer TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS qa_intents_scene ON qa_intents(sceneId);
      CREATE INDEX IF NOT EXISTS qa_entries_intent ON qa_entries(intentId);
    `);
    if (db.prepare('SELECT id FROM workbench_migrations WHERE id=?').get('qa-seed-v1')) return;
    db.prepare('INSERT INTO qa_scenes VALUES (?, ?)').run(seedScene, '售后服务');
    for (const branch of sampleAgent.branches) {
      db.prepare('INSERT INTO qa_intents VALUES (?, ?, ?)').run(branch.intentId, seedScene, branch.label);
      const { id, question, variants, answer } = branch.seed;
      db.prepare('INSERT INTO qa_entries VALUES (?, ?, ?, ?, ?)').run(
        id, branch.intentId, question, JSON.stringify(variants), answer,
      );
    }
    db.prepare('INSERT INTO workbench_migrations VALUES (?)').run('qa-seed-v1');
  });

  function get(level, id) {
    const { table, label } = levels[level];
    const row = db.prepare('SELECT * FROM ' + table + ' WHERE id=?').get(id);
    if (!row) throw error(404, label + '已不存在，请刷新后再试。');
    return row;
  }

  function entries(intentId) {
    return db.prepare('SELECT * FROM qa_entries WHERE intentId=? ORDER BY rowid').all(intentId)
      .map((entry) => ({ ...entry, variants: JSON.parse(entry.variants) }));
  }

  function findIntent(id) {
    return db.prepare('SELECT id FROM qa_intents WHERE id=?').get(id);
  }

  function impacts(level, id) {
    get(level, id);
    const intents = level === 'scenes'
      ? db.prepare('SELECT id, name FROM qa_intents WHERE sceneId=?').all(id)
      : level === 'intents' ? [get('intents', id)] : [];
    const bindings = intents.flatMap((intent) => bindingsForIntent(intent.id)
      .map((binding) => ({ ...binding, intent: intent.name })));
    const entryCount = intents.reduce((count, intent) =>
      count + db.prepare('SELECT count(*) AS count FROM qa_entries WHERE intentId=?').get(intent.id).count, 0);
    return { intentCount: level === 'scenes' ? intents.length : 0, entryCount, bindings };
  }

  function list() {
    const scenes = db.prepare('SELECT * FROM qa_scenes ORDER BY rowid').all();
    const intents = db.prepare('SELECT * FROM qa_intents ORDER BY rowid').all();
    return scenes.map((scene) => ({
      ...scene,
      intents: intents.filter(({ sceneId }) => sceneId === scene.id).map((intent) => ({
        ...intent, entries: entries(intent.id),
      })),
    }));
  }

  function save(level, input, id = randomUUID(), update = false) {
    if (update) get(level, id);
    if (level === 'entries') {
      const { question, answer, variants } = entryData(input);
      if (update) {
        db.prepare('UPDATE qa_entries SET question=?, variants=?, answer=? WHERE id=?')
          .run(question, JSON.stringify(variants), answer, id);
      } else {
        const { id: intentId } = get('intents', field(input, 'intentId', 80));
        db.prepare('INSERT INTO qa_entries VALUES (?, ?, ?, ?, ?)')
          .run(id, intentId, question, JSON.stringify(variants), answer);
      }
    } else {
      const name = field(input, 'name', 100);
      if (!name) throw error(400, '请输入' + levels[level].label + '名称。');
      if (update) {
        db.prepare('UPDATE ' + levels[level].table + ' SET name=? WHERE id=?').run(name, id);
      } else if (level === 'intents') {
        const { id: sceneId } = get('scenes', field(input, 'sceneId', 80));
        db.prepare('INSERT INTO qa_intents VALUES (?, ?, ?)').run(id, sceneId, name);
      } else {
        db.prepare('INSERT INTO qa_scenes VALUES (?, ?)').run(id, name);
      }
    }
    return { id };
  }

  function importEntries(intentId, rows) {
    return transaction(db, () => {
      get('intents', intentId);
      const signature = ({ answer, variants }) => JSON.stringify([answer, [...variants].sort()]);
      const existing = new Map();
      for (const entry of entries(intentId)) {
        const key = issueKey(entry.question);
        const values = existing.get(key) || new Set();
        values.add(signature(entry));
        existing.set(key, values);
      }
      const problems = [];
      const additions = [];
      let skipped = 0;
      for (const row of rows) {
        try {
          const entry = entryData(row);
          const key = issueKey(entry.question);
          const value = signature(entry);
          const previous = existing.get(key);
          if (previous?.size === 1 && previous.has(value)) {
            skipped++;
          } else if (previous) {
            throw error(400, '标准问题重复且内容不同。请合并扩展问或调整标准答案。');
          } else {
            existing.set(key, new Set([value]));
            additions.push(entry);
          }
        } catch (cause) {
          if (cause.status !== 400) throw cause;
          problems.push('第 ' + row.row + ' 行：' + cause.message);
        }
      }
      if (problems.length) {
        const details = problems.slice(0, 10).join('\n');
        throw error(400, '导入未写入。请修正 ' + problems.length + ' 行后重试。\n' + details);
      }
      const insert = db.prepare('INSERT INTO qa_entries VALUES (?, ?, ?, ?, ?)');
      for (const { question, answer, variants } of additions) {
        insert.run(randomUUID(), intentId, question, JSON.stringify(variants), answer);
      }
      return { imported: additions.length, skipped };
    });
  }

  function remove(level, id) {
    transaction(db, () => {
      const impact = impacts(level, id);
      if (impact.bindings.length) throw error(409, '仍有 Agent 节点绑定此意图，请先解除绑定。');
      db.prepare('DELETE FROM ' + levels[level].table + ' WHERE id=?').run(id);
    });
  }

  return { get, list, entries, findIntent, impacts, save, remove, importEntries };
}
