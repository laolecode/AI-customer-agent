import { createHash, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { transaction } from './database.js';
import { error } from './validation.js';

const derive = promisify(scrypt);
const ttl = 8 * 60 * 60;
const token = () => randomBytes(32).toString('hex');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const validName = (name) => typeof name === 'string' && /^[a-zA-Z0-9_.-]{3,40}$/.test(name);

export function createAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      salt TEXT NOT NULL, hash TEXT NOT NULL, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_logins (
      tokenHash TEXT PRIMARY KEY, userId TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_trial_owners (
      sessionId TEXT PRIMARY KEY, owner TEXT NOT NULL
    );
  `);
  const find = db.prepare('SELECT * FROM workspace_users WHERE name=?');
  const attempts = new Map();
  const clock = () => Math.floor(Date.now() / 1000);

  function passwordFields(password) {
    if (typeof password !== 'string' || password.length < 12 || password.length > 128)
      throw error(400, '密码长度须为 12–128 个字符。');
    const salt = token();
    return [salt, scryptSync(password, salt, 64).toString('hex')];
  }

  function add(name, password) {
    if (!validName(name)) throw error(400, '账号须为 3–40 位字母、数字、点、下划线或连字符。');
    if (find.get(name)) throw error(409, '此账号已存在。');
    const [salt, hash] = passwordFields(password);
    const id = randomUUID();
    db.prepare('INSERT INTO workspace_users VALUES (?, ?, ?, ?, ?)').run(id, name, salt, hash, new Date().toISOString());
    return { id, name };
  }

  function reset(id, password) {
    if (!db.prepare('SELECT id FROM workspace_users WHERE id=?').get(id)) throw error(404, '账号不存在。');
    const [salt, hash] = passwordFields(password);
    transaction(db, () => {
      db.prepare('UPDATE workspace_users SET salt=?, hash=? WHERE id=?').run(salt, hash, id);
      db.prepare('DELETE FROM workspace_logins WHERE userId=?').run(id);
    });
  }

  async function login(name, password) {
    if (!validName(name) || typeof password !== 'string' || password.length > 128)
      throw error(401, '账号或密码不正确。');
    const now = clock();
    for (const [key, item] of attempts) if (item.until <= now) attempts.delete(key);
    const key = name.toLowerCase();
    if ((!attempts.has(key) && attempts.size >= 100) || attempts.get(key)?.count >= 8)
      throw error(429, '登录尝试过多，请稍后再试。');
    const item = attempts.get(key) ?? { count: 0, until: now + 300 };
    item.count++;
    attempts.set(key, item);
    const row = find.get(name);
    const hash = await derive(password, row?.salt ?? 'workspace-invalid-account', 64);
    if (!row || !timingSafeEqual(hash, Buffer.from(row.hash, 'hex')) || find.get(name)?.hash !== row.hash)
      throw error(401, '账号或密码不正确。');
    attempts.delete(key);
    const value = token();
    db.prepare('DELETE FROM workspace_logins WHERE expires<=?').run(now);
    db.prepare('INSERT INTO workspace_logins VALUES (?, ?, ?)').run(digest(value), row.id, now + ttl);
    return value;
  }

  function cookie(req, name) {
    const prefix = name + '=';
    const part = (req.headers.cookie ?? '').split(';').map((value) => value.trim()).find((value) => value.startsWith(prefix));
    const value = part?.slice(prefix.length);
    return /^[a-f0-9]{64}$/.test(value ?? '') ? value : null;
  }

  const authCookie = 'zhida_admin';
  const guestCookie = 'zhida_guest';
  function setCookie(req, res, name, value, age) {
    const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', name + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + (secure ? '; Secure' : ''));
  }

  return {
    add, reset,
    count: () => db.prepare('SELECT count(*) AS n FROM workspace_users').get().n,
    list: () => db.prepare('SELECT id, name, createdAt FROM workspace_users ORDER BY createdAt, name').all(),
    user(req) {
      const value = cookie(req, authCookie);
      return value ? db.prepare(`SELECT u.id,u.name FROM workspace_logins l JOIN workspace_users u ON u.id=l.userId
        WHERE l.tokenHash=? AND l.expires>?`).get(digest(value), clock()) : null;
    },
    async signIn(req, res, { username, password }) {
      const value = await login(username, password);
      const previous = cookie(req, authCookie);
      if (previous) db.prepare('DELETE FROM workspace_logins WHERE tokenHash=?').run(digest(previous));
      setCookie(req, res, authCookie, value, ttl);
    },
    signOut(req, res) {
      const value = cookie(req, authCookie);
      if (value) db.prepare('DELETE FROM workspace_logins WHERE tokenHash=?').run(digest(value));
      setCookie(req, res, authCookie, '', 0);
    },
    guest(req, res, create) {
      let value = cookie(req, guestCookie);
      if (!value && create) {
        value = token();
        setCookie(req, res, guestCookie, value, ttl);
      }
      return value ? digest(value) : null;
    },
    rememberTrial(id, owner) {
      db.prepare('INSERT INTO workspace_trial_owners VALUES (?, ?)').run(id, owner);
    },
    ownsTrial(id, owner) {
      return !!owner && !!db.prepare('SELECT 1 FROM workspace_trial_owners WHERE sessionId=? AND owner=?').get(id, owner);
    },
  };
}
