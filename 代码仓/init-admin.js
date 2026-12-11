import { randomBytes } from 'node:crypto';
import { mkdirSync, openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createAuth } from './auth.js';
import { transaction } from './database.js';

const data = new URL('./data/', import.meta.url);
const path = new URL('./workbench.sqlite', data);
const handoff = new URL('./admin-initial.txt', data);
mkdirSync(data, { recursive: true, mode: 0o700 });
closeSync(openSync(path, 'a', 0o600));
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout=5000');
let wroteHandoff = false;
try {
  const auth = createAuth(db);
  transaction(db, () => {
    if (auth.count()) {
      console.log('已存在管理员。请在工作台用户管理中新增账号。');
      return;
    }
    const username = 'admin';
    const password = randomBytes(21).toString('base64url');
    auth.add(username, password);
    writeFileSync(handoff, username + '\n' + password + '\n', { flag: 'wx', mode: 0o600 });
    wroteHandoff = true;
  });
  if (wroteHandoff) console.log('首个管理员已创建。凭据文件：' + fileURLToPath(handoff));
} catch (cause) {
  if (wroteHandoff) unlinkSync(handoff);
  console.error(cause.code === 'EEXIST' ? '初始化凭据文件已存在。请移走旧文件后再初始化。' : cause.message);
  process.exitCode = 1;
} finally {
  db.close();
}
