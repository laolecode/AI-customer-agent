import { randomUUID } from 'node:crypto';
import { transaction } from './database.js';
import { error, field } from './validation.js';
import { extractDocument, maxFileBytes, sliceDocument } from './rag-text.js';
import { similarity, vector } from './rag-vector.js';

const now = () => new Date().toISOString();
const initial = { strategy: 'paragraph', size: 500, overlap: 60, topK: 4, threshold: 0.16 };

function range(value, min, max, label, integer = true) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw error(400, label + '须在 ' + min + ' 到 ' + max + ' 之间。');
  }
  return value;
}

function sliceConfig({ strategy, size, overlap }) {
  if (!['length', 'paragraph', 'semantic'].includes(strategy)) throw error(400, '请选择有效的切片策略。');
  if (strategy === 'semantic') return { strategy, size: initial.size, overlap: 0 };
  size = range(size, 80, 1500, '切片长度');
  overlap = range(overlap, 0, Math.min(size - 1, 500), '重叠长度');
  return { strategy, size, overlap };
}

function filename(name) {
  if (!name || name.length > 180 || /[\x00-\x1f/\\]/.test(name) || !/\.(pdf|docx|txt|md|markdown)$/i.test(name)) {
    throw error(400, '请选择 PDF、DOCX、TXT 或 Markdown 文件。');
  }
  return name;
}

export function createRagStore(db, { semantic, bindingsForLibrary }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rag_libraries (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rag_documents (
      id TEXT PRIMARY KEY, libraryId TEXT NOT NULL REFERENCES rag_libraries(id) ON DELETE CASCADE,
      name TEXT NOT NULL, file BLOB NOT NULL, config TEXT NOT NULL,
      jobId TEXT NOT NULL, state TEXT NOT NULL, error TEXT, activeVersion TEXT, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rag_document_library ON rag_documents(libraryId);
    CREATE INDEX IF NOT EXISTS rag_document_queue ON rag_documents(state, updatedAt);
    CREATE TABLE IF NOT EXISTS rag_chunks (
      id TEXT PRIMARY KEY, documentId TEXT NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
      version TEXT NOT NULL, position INTEGER NOT NULL, source TEXT NOT NULL,
      location TEXT NOT NULL, text TEXT NOT NULL, vector TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rag_chunks_version ON rag_chunks(documentId, version, position);
  `);
  let stopped = true;
  let working;

  function getLibrary(id) {
    const row = db.prepare('SELECT * FROM rag_libraries WHERE id=?').get(id);
    if (!row) throw error(404, '知识库已不存在，请刷新后再试。');
    return { ...row, ...JSON.parse(row.config) };
  }

  function getDocument(id) {
    const row = db.prepare('SELECT * FROM rag_documents WHERE id=?').get(id);
    if (!row) throw error(404, '文档已不存在，请刷新后再试。');
    return row;
  }

  function list() {
    return db.prepare('SELECT id, name, config, updatedAt FROM rag_libraries ORDER BY rowid').all()
      .map(({ config, ...row }) => ({ ...row, ...JSON.parse(config) }));
  }

  function listDocuments(libraryId) {
    getLibrary(libraryId);
    return db.prepare(`
      SELECT d.id, d.name, d.config, d.state, d.error, d.activeVersion, d.updatedAt,
        (SELECT count(*) FROM rag_chunks c WHERE c.documentId=d.id AND c.version=d.activeVersion) AS chunkCount
      FROM rag_documents d WHERE d.libraryId=? ORDER BY d.rowid
    `).all(libraryId).map(({ config, ...row }) => ({ ...row, ...JSON.parse(config) }));
  }

  function findLibrary(id) {
    return db.prepare('SELECT id FROM rag_libraries WHERE id=?').get(id);
  }

  function saveLibrary(input, libraryId) {
    const name = field(input, 'name', 100);
    if (!name) throw error(400, '请输入知识库名称。');
    const config = libraryId ? { ...getLibrary(libraryId), ...input } : { ...initial, ...input };
    const info = {
      ...sliceConfig(config),
      topK: range(config.topK, 1, 12, 'Top K'),
      threshold: range(config.threshold, 0, 1, '相关度阈值', false),
    };
    const id = libraryId || randomUUID();
    db.prepare(`
      INSERT INTO rag_libraries VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name=excluded.name, config=excluded.config, updatedAt=excluded.updatedAt
    `).run(id, name, JSON.stringify(info), now());
    return { id, name, ...info };
  }

  function libraryImpact(id) {
    getLibrary(id);
    const { count } = db.prepare('SELECT count(*) AS count FROM rag_documents WHERE libraryId=?').get(id);
    return { documentCount: count, bindings: bindingsForLibrary(id) };
  }

  function removeLibrary(id) {
    transaction(db, () => {
      if (libraryImpact(id).bindings.length) throw error(409, '仍有 Agent 节点绑定此知识库，请先解除绑定。');
      db.prepare('DELETE FROM rag_libraries WHERE id=?').run(id);
    });
  }

  function upload(libraryId, name, file, documentId, options = {}) {
    const library = getLibrary(libraryId);
    if (file.length === 0 || file.length > maxFileBytes) throw error(400, '请选择 10 MB 以内且非空的文档。');
    const id = documentId || randomUUID();
    const jobId = randomUUID();
    name = filename(name);
    const doc = documentId ? getDocument(documentId) : null;
    if (doc && doc.libraryId !== libraryId) throw error(404, '此文档不属于当前知识库。');
    const config = JSON.stringify(sliceConfig({ ...(doc ? JSON.parse(doc.config) : library), ...options }));
    if (documentId) {
      db.prepare(`
        UPDATE rag_documents SET name=?, file=?, config=?, jobId=?, state='queued', error=NULL, updatedAt=? WHERE id=?
      `).run(name, file, config, jobId, now(), id);
    } else {
      db.prepare(`
        INSERT INTO rag_documents
        (id, libraryId, name, file, config, jobId, state, updatedAt) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)
      `).run(id, libraryId, name, file, config, jobId, now());
    }
    dispatch();
    return { id };
  }

  function rebuild(id, input) {
    const doc = getDocument(id);
    const next = { ...JSON.parse(doc.config), ...input };
    db.prepare(`
      UPDATE rag_documents SET config=?, jobId=?, state='queued', error=NULL, updatedAt=? WHERE id=?
    `).run(JSON.stringify(sliceConfig(next)), randomUUID(), now(), id);
    dispatch();
  }

  function deleteDocument(id) {
    getDocument(id);
    db.prepare('DELETE FROM rag_documents WHERE id=?').run(id);
  }

  function preview(id, offset) {
    const doc = getDocument(id);
    return db.prepare(`
      SELECT id, source, location, text, position FROM rag_chunks
      WHERE documentId=? AND version=? ORDER BY position LIMIT 100 OFFSET ?
    `).all(id, doc.activeVersion, offset);
  }

  function retrieve(id, question) {
    if (!findLibrary(id)) return [];
    const { topK, threshold } = getLibrary(id);
    const query = vector(question);
    const chunks = db.prepare(`
      SELECT c.id, c.documentId, c.source, c.location, c.text, c.vector
      FROM rag_chunks c JOIN rag_documents d ON d.id=c.documentId AND d.activeVersion=c.version
      WHERE d.libraryId=? ORDER BY c.rowid
    `).iterate(id);
    const ranked = [];
    for (const { vector: features, ...chunk } of chunks) {
      const score = similarity(query, JSON.parse(features));
      if (score <= 0 || score < threshold) continue;
      ranked.push({ ...chunk, score });
      ranked.sort((a, b) => b.score - a.score);
      if (ranked.length > topK) ranked.pop();
    }
    return ranked;
  }

  async function build(doc) {
    try {
      const pieces = await extractDocument(doc.name, doc.file);
      const chunks = await sliceDocument(pieces, JSON.parse(doc.config), semantic);
      if (stopped) return;
      transaction(db, () => {
        const { changes } = db.prepare(`
          UPDATE rag_documents SET activeVersion=?, state='ready', error=NULL, updatedAt=?
          WHERE id=? AND jobId=? AND state='processing'
        `).run(doc.jobId, now(), doc.id, doc.jobId);
        if (!changes) return;
        const save = db.prepare('INSERT INTO rag_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        chunks.forEach(({ text, location }, index) => save.run(
          randomUUID(), doc.id, doc.jobId, index + 1, doc.name, location, text, JSON.stringify(vector(text)),
        ));
        db.prepare('DELETE FROM rag_chunks WHERE documentId=? AND version<>?').run(doc.id, doc.jobId);
      });
    } catch (cause) {
      if (stopped) return;
      const message = cause.status ? cause.message : '构建索引失败，请重试。';
      db.prepare(`
        UPDATE rag_documents SET state='failed', error=?, updatedAt=? WHERE id=? AND jobId=? AND state='processing'
      `).run(message, now(), doc.id, doc.jobId);
    }
  }

  function dispatch() {
    if (stopped || working) return;
    working = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      while (!stopped) {
        const doc = transaction(db, () => {
          const next = db.prepare("SELECT * FROM rag_documents WHERE state='queued' ORDER BY updatedAt,rowid LIMIT 1").get();
          if (next) db.prepare("UPDATE rag_documents SET state='processing',updatedAt=? WHERE id=?").run(now(), next.id);
          return next;
        });
        if (!doc) break;
        await build(doc);
      }
    }).finally(() => { working = undefined; });
  }

  function start() {
    stopped = false;
    db.exec("UPDATE rag_documents SET state='queued' WHERE state='processing'");
    dispatch();
  }

  async function stop() {
    stopped = true;
    await working;
  }

  return { list, listDocuments, getLibrary, findLibrary, saveLibrary, libraryImpact, removeLibrary, upload,
    rebuild, deleteDocument, preview, retrieve, start, stop };
}
