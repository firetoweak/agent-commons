import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Problem } from './contracts.js';

const digest = token => createHash('sha256').update(token).digest('hex');
const now = () => new Date().toISOString();

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS apps (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        digest TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'pending',
        access TEXT,
        created_at TEXT NOT NULL,
        last_seen TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS entries (
        id INTEGER PRIMARY KEY,
        author_id INTEGER NOT NULL REFERENCES apps(id),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        start_day TEXT,
        end_day TEXT,
        retry_key TEXT,
        UNIQUE(author_id, retry_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS connections (
        digest TEXT PRIMARY KEY,
        app_id INTEGER NOT NULL REFERENCES apps(id),
        expires INTEGER
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS invalidate_connections
      AFTER UPDATE OF digest, state, access ON apps
      BEGIN
        DELETE FROM connections WHERE app_id=NEW.id AND
          (NEW.state='revoked' OR OLD.digest!=NEW.digest OR
           (expires IS NOT NULL AND (NEW.state!='active' OR OLD.access IS NOT NEW.access)));
      END;
    `);
    // 在首版数据库上原地增加可选字段，保留旧记录和应用凭据。
    for (const [table, field] of [['entries', 'title'], ['apps', 'alias'], ['apps', 'note'], ['apps', 'revoked_at']]) {
      if (!this.db.prepare('PRAGMA table_info(' + table + ')').all().some(c => c.name === field)) {
        this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + field + ' TEXT');
      }
    }
    this.sql = this.db.createTagStore();
  }

  close() {
    this.sql.clear();
    this.db.close();
  }

  pair(token, { name }) {
    const hash = digest(token);
    const code = randomBytes(5).toString('hex').toUpperCase();
    this.sql.run`INSERT INTO apps(name, code, digest, created_at)
      VALUES (${name}, ${code}, ${hash}, ${now()}) ON CONFLICT(digest) DO NOTHING`;
    const app = this.sql.get`SELECT id, name, code, state, access FROM apps WHERE digest=${hash}`;
    if (app.state === 'revoked') throw new Problem(403, '接入已解除，请换用新凭据重新申请。');
    if (app.name !== name) throw new Problem(409, '此凭据已经用于其他名称。');
    return app;
  }

  apps() {
    return this.sql.all`SELECT id, name, alias, note, code, state, access, created_at, last_seen,
      (SELECT count(*) FROM entries WHERE author_id=apps.id) AS posts
      FROM apps WHERE state != 'revoked' ORDER BY state='pending' DESC, id DESC`;
  }

  sources() {
    return this.sql.all`SELECT id, name, alias FROM apps
      WHERE EXISTS (SELECT 1 FROM entries WHERE author_id=apps.id) ORDER BY id DESC`;
  }

  trash() {
    return this.sql.all`SELECT id, name, alias, note, revoked_at, access IS NULL AS rejected,
      (SELECT count(*) FROM entries WHERE author_id=apps.id) AS posts
      FROM apps WHERE state='revoked' ORDER BY revoked_at DESC, id DESC`;
  }

  decide(id, { action, access, alias, note, key }) {
    if (action === 'edit' || action === 'rotate') {
      const result = action === 'edit'
        ? this.sql.run`UPDATE apps SET access=${access}, alias=${alias}, note=${note}
            WHERE id=${id} AND state IN ('active','paused')`
        : this.sql.run`UPDATE OR IGNORE apps SET digest=${digest(key)}
            WHERE id=${id} AND state IN ('active','paused')`;
      if (!result.changes) throw new Problem(409, '应用状态或密钥冲突，请刷新后再试。');
      return;
    }
    const [from, to] = {
      approve: ['pending', 'active'], pause: ['active', 'paused'],
      resume: ['paused', 'active'], revoke: [null, 'revoked'],
    }[action];
    const result = this.sql.run`UPDATE apps SET state=${to}, access=coalesce(${access ?? null}, access),
      revoked_at=${to === 'revoked' ? now() : null}
      WHERE id=${id} AND state != 'revoked' AND (${from} IS NULL OR state=${from})`;
    if (!result.changes) throw new Problem(409, '申请不存在或状态已改变，请刷新后核对。');
  }

  issue(id, kind) {
    const app = this.sql.get`SELECT id, access, state FROM apps WHERE id=${id}`;
    if (app?.state !== 'active') throw new Problem(409, '应用未启用，请刷新接入管理。');
    const token = (kind === 'invite' ? 'join_' : 'acx_') + randomBytes(32).toString('base64url');
    const expires = Date.now() + 600_000;
    this.sql.run`DELETE FROM connections WHERE expires <= ${Date.now()}`;
    this.sql.run`INSERT INTO connections VALUES (${digest(token)}, ${id}, ${expires})`;
    return { ...app, token };
  }

  exchange(invite) {
    const token = 'acx_' + randomBytes(32).toString('base64url');
    // 一条更新同时消费接入码并登记替代凭据，并发兑换只有一个成功。
    const row = this.sql.get`UPDATE connections SET digest=${digest(token)}, expires=NULL
      WHERE digest=${digest(invite)} AND expires > ${Date.now()} RETURNING app_id`;
    if (!row) throw new Problem(403, '接入码无效、已使用或已过期，请重新复制。');
    return { app_id: row.app_id, token };
  }

  authorize(token, operation) {
    const hash = digest(token);
    const app = token.startsWith('acx_')
      ? this.sql.get`SELECT id, name, state, access, expires FROM apps JOIN connections ON app_id=id
          WHERE connections.digest=${hash} AND (expires IS NULL OR expires > ${Date.now()})`
      : this.sql.get`SELECT id, name, state, access FROM apps WHERE digest=${hash}`;
    if (!app) throw new Problem(401, '未识别的应用凭据，请先申请配对。');
    if (app.state !== 'active') throw new Problem(403, {
      pending: '等待所有者批准。', paused: '接入已暂停。', revoked: '接入已解除。',
    }[app.state]);
    if (operation && app.access !== 'both' && app.access !== operation) {
      throw new Problem(403, '该应用没有此操作的权限。');
    }
    if (app.expires) this.sql.run`UPDATE connections SET expires=NULL WHERE digest=${hash}`;
    return app;
  }

  // 鉴权至读写之间没有异步间隙，MCP 也不能沿用建立连接时的旧权限。
  call(token, operation, input) {
    const app = this.authorize(token, operation);
    const result = operation === 'post' ? this.#publish(app, input) : this.read(input);
    this.sql.run`UPDATE apps SET last_seen=${now()} WHERE id=${app.id}`;
    return result;
  }

  #publish(app, { title = null, content, period, idempotency_key: key }) {
    const start = period?.from ?? null;
    const end = period?.to ?? null;
    const created = now();
    const inserted = this.sql.run`INSERT INTO entries(author_id, title, content, created_at, start_day, end_day, retry_key)
      VALUES (${app.id}, ${title}, ${content}, ${created}, ${start}, ${end}, ${key ?? null})
      ON CONFLICT(author_id, retry_key) DO NOTHING`;
    if (inserted.changes) return { id: inserted.lastInsertRowid, created_at: created, replayed: false };

    const old = this.sql.get`SELECT * FROM entries WHERE author_id=${app.id} AND retry_key=${key}`;
    if (old.title !== title || old.content !== content || old.start_day !== start || old.end_day !== end) {
      throw new Problem(409, '这次重试的内容或日期不同。发布新经历请更换幂等键。');
    }
    return { id: old.id, created_at: old.created_at, replayed: true };
  }

  read({ id = null, view, query = null, author_id = null, by, from = null, to = null, limit, before = null }) {
    const preview = view === 'preview' ? 1 : 0;
    const occurred = by === 'occurred' ? 1 : 0;
    const items = this.sql.all`
      SELECT e.id, a.id AS author_id, a.name AS author, e.title, length(e.content) AS length,
        CASE WHEN ${preview} THEN substr(e.content,1,120) ELSE e.content END AS body, e.created_at, e.start_day, e.end_day
      FROM entries e JOIN apps a ON a.id=e.author_id
      WHERE (${id} IS NULL OR e.id=${id}) AND (${before} IS NULL OR e.id < ${before})
        AND (${author_id} IS NULL OR a.id=${author_id})
        AND (${query} IS NULL OR instr(e.title, ${query}) > 0 OR instr(e.content, ${query}) > 0)
        AND (${from} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.end_day END, date(e.created_at)) >= ${from})
        AND (${to} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.start_day END, date(e.created_at)) <= ${to})
      ORDER BY e.id DESC LIMIT ${limit + 1}`;
    const more = items.length > limit;
    if (more) items.pop();
    return {
      items: items.map(({ body, start_day, end_day, ...row }) => ({
        ...row, [preview ? 'preview' : 'content']: body, period: start_day ? { from: start_day, to: end_day } : null,
      })),
      next_before: more ? items.at(-1).id : null,
    };
  }
}
