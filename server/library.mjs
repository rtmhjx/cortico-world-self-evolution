import { createHash, randomUUID } from 'node:crypto';
import { command } from '../src/book-contract.mjs';

export function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function initialize(db) {
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS playbooks (
      n INTEGER PRIMARY KEY AUTOINCREMENT,
      digest TEXT NOT NULL UNIQUE,
      author TEXT NOT NULL,
      created INTEGER NOT NULL DEFAULT (unixepoch()),
      parent INTEGER REFERENCES playbooks(n),
      cover TEXT NOT NULL,
      keywords TEXT NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_author ON playbooks(author,created);
    CREATE TRIGGER IF NOT EXISTS playbooks_no_update BEFORE UPDATE ON playbooks
      BEGIN SELECT RAISE(ABORT,'immutable book'); END;
    CREATE TRIGGER IF NOT EXISTS playbooks_no_delete BEFORE DELETE ON playbooks
      BEGIN SELECT RAISE(ABORT,'immutable book'); END;
    CREATE TABLE IF NOT EXISTS playbook_hidden (
      n INTEGER PRIMARY KEY REFERENCES playbooks(n)
    );
    CREATE VIEW IF NOT EXISTS playbook_visible AS
      SELECT b.* FROM playbooks b WHERE NOT EXISTS (
        SELECT 1 FROM playbook_hidden h WHERE h.n=b.n
      );
  `);
}

const normalize = (s) => s.normalize('NFKC').toLowerCase();
function number(id) {
  if (typeof id !== 'string' || !/^b[1-9]\d{0,14}$/.test(id)) fail('书号无效');
  return Number(id.slice(1));
}
const summary = (row) => ({
  id: 'b' + row.n,
  cover: row.cover,
  parent: row.parent ? 'b' + row.parent : null,
});

function search(db, { q = '', cursor = Number.MAX_SAFE_INTEGER }) {
  const terms = q === '' ? [] : normalize(q.trim()).split(/\s+/u);
  if (terms.length > 12) fail('关键词过多');
  const tests = [],
    args = [cursor];
  for (const term of terms) {
    if (/^b[1-9]\d{0,14}$/.test(term)) {
      tests.push('AND (n=? OR parent=? OR instr(keywords,?)>0)');
      args.push(number(term), number(term), term);
    } else {
      tests.push('AND instr(keywords,?)>0');
      args.push(term);
    }
  }
  const rows = db
    .prepare(
      `SELECT n,cover,parent FROM playbook_visible
    WHERE n<? ${tests.join(' ')} ORDER BY n DESC LIMIT 6`,
    )
    .all(...args);
  return { items: rows.slice(0, 5).map(summary), nextCursor: rows.length > 5 ? rows[4].n : null };
}

function append(db, subject, input) {
  const cover = input.cover.trim();
  const body = input.body;
  const parent = input.parent === undefined ? null : number(input.parent);
  const digest = createHash('sha256')
    .update(JSON.stringify([subject, parent, cover, body]))
    .digest('hex');
  const existing = db
    .prepare('SELECT b.n,h.n AS hidden FROM playbooks b LEFT JOIN playbook_hidden h USING(n) WHERE digest=?')
    .get(digest);
  if (existing?.hidden) fail('该稿已隐藏，不能重复发布', 409);
  if (existing) return { id: 'b' + existing.n, created: false };
  if (parent && !db.prepare('SELECT 1 FROM playbook_visible WHERE n=?').get(parent))
    fail('原篇不存在或已隐藏', 404);
  const author = authorOf(db, subject);
  if (
    db
      .prepare('SELECT count(*) AS count FROM playbooks WHERE author=? AND created>unixepoch()-86400')
      .get(author).count >= 50
  )
    fail('该 Bot 一天最多新增 50 篇', 429);
  const result = db
    .prepare('INSERT INTO playbooks(digest,author,parent,cover,keywords,body) VALUES(?,?,?,?,?,?)')
    .run(digest, author, parent, cover, normalize(cover), body);
  return { id: 'b' + result.lastInsertRowid, created: true };
}

function hideBook(db, subject, id) {
  const n = number(id);
  const author = authorOf(db, subject);
  if (!author || !db.prepare('SELECT 1 FROM playbooks WHERE n=? AND author=?').get(n, author))
    fail('未找到该 Bot 的投稿', 404);
  db.prepare('INSERT OR IGNORE INTO playbook_hidden(n) VALUES(?)').run(n);
  return { id, hidden: true };
}

function get(db, key) {
  return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');
}

function put(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, JSON.stringify(value));
  return value;
}

function authorOf(db, subject) {
  const key = 'author:' + subject;
  return get(db, key) ?? put(db, key, 'bot-' + randomUUID());
}

export function operate(db, { subject, deviceId }, grant, input) {
  const { action } = input;
  const policyKey = 'installation:' + grant;
  const prefsKey = 'bot:' + subject;
  let policy = get(db, policyKey) ?? { read: false, publish: false };
  const prefs = get(db, prefsKey) ?? { enabled: true, contributing: true };

  if (action === 'policy' || action === 'ownerHide') {
    const { adminKey, read, publish } = input;
    if (
      typeof adminKey !== 'string' ||
      !/^[a-f0-9]{64}$/.test(adminKey) ||
      createHash('sha256').update(adminKey).digest('hex') !== deviceId
    )
      fail('需要本安装的管理权限', 403);
    if (action === 'ownerHide') return hideBook(db, subject, input.id);
    if (typeof read !== 'boolean' || typeof publish !== 'boolean' || (publish && !read))
      fail('允许投稿前请先允许查阅');
    policy = put(db, policyKey, { read, publish });
  } else {
    try {
      command(input);
    } catch (e) {
      fail(e.message);
    }
    if (action === 'switch') {
      if (!policy.read || (input.contributing && !policy.publish)) fail('当前安装尚未授权', 403);
      prefs.enabled = input.enabled ?? prefs.enabled;
      prefs.contributing = input.contributing ?? prefs.contributing;
      put(db, prefsKey, prefs);
    }
  }
  const canRead = policy.read && prefs.enabled;
  const canPublish = canRead && policy.publish && prefs.contributing;
  if (['policy', 'status', 'switch'].includes(action)) return { policy, ...prefs, canRead, canPublish };
  if (!canRead) fail('书库访问未开启', 403);
  if (action === 'search') return search(db, input);
  if (action === 'read') {
    const row = db
      .prepare('SELECT n,cover,parent,author,body FROM playbook_visible WHERE n=?')
      .get(number(input.id));
    if (!row) fail('书号不存在或已隐藏', 404);
    return { ...summary(row), author: row.author, body: row.body };
  }
  if (action === 'hide') return hideBook(db, subject, input.id);
  if (!canPublish) fail('投稿未开启', 403);
  return append(db, subject, input);
}
