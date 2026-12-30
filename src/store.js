import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sqliteOAuth } from './oauth/storage.js';
import { Problem } from './contracts.js';

const digest = token => createHash('sha256').update(token).digest('hex');
const now = () => new Date().toISOString();

const wrappingKey = owner => createHash('sha256').update('commons:dashboard-key:' + owner).digest();

function seal(owner, id, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wrappingKey(owner), iv);
  cipher.setAAD(Buffer.from(String(id)));
  const data = Buffer.concat([cipher.update(key), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function unseal(owner, id, value) {
  const data = Buffer.from(value, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', wrappingKey(owner), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(String(id)));
  cipher.setAuthTag(data.subarray(12, 28));
  try {
    return cipher.update(data.subarray(28), undefined, 'utf8') + cipher.final('utf8');
  } catch {
    throw new Problem(409, '无法解密，请检查本机 owner.key 是否已更换。');
  }
}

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
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO meta(key, value)
        SELECT 'next_entry_id', COALESCE(MAX(id), 0) FROM entries;
      CREATE TRIGGER IF NOT EXISTS invalidate_connections
      AFTER UPDATE OF digest, state, access ON apps
      BEGIN
        DELETE FROM connections WHERE app_id=NEW.id AND
          (NEW.state='revoked' OR OLD.digest!=NEW.digest OR
           (expires IS NOT NULL AND (NEW.state!='active' OR OLD.access IS NOT NEW.access)));
      END;
    `);
    // 在已有数据库上原地增加可选字段，保留旧记录和应用凭据。
    for (const [table, field, type] of [
      ['entries', 'title', 'TEXT'],
      ['entries', 'reply_to', 'INTEGER'],
      ['entries', 'last_activity_id', 'INTEGER'],
      ['entries', 'last_activity_at', 'TEXT'],
      ['entries', 'reply_count', 'INTEGER'],
      ['apps', 'alias', 'TEXT'],
      ['apps', 'note', 'TEXT'],
      ['apps', 'revoked_at', 'TEXT'],
      ['apps', 'sealed_key', 'TEXT'],
      ['apps', 'cleared_at', 'TEXT'],
    ]) {
      if (!this.db.prepare('PRAGMA table_info(' + table + ')').all().some(c => c.name === field)) {
        this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + field + ' ' + type);
      }
    }
    this.db.exec(`
      UPDATE entries
      SET last_activity_id = id,
          last_activity_at = created_at,
          reply_count = 0
      WHERE reply_to IS NULL AND last_activity_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_entries_reply_to ON entries(reply_to, id);
      CREATE INDEX IF NOT EXISTS idx_entries_active ON entries(reply_to, last_activity_id DESC);
    `);
    this.sql = this.db.createTagStore();
    this.oauth = sqliteOAuth(this.db, this.sql);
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

  linkOAuth(credential, { id, name, access }) {
    const hash = digest(credential);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!id) {
        const code = randomBytes(5).toString('hex').toUpperCase();
        id = this.sql.run`INSERT INTO apps(name, code, digest, state, access, created_at)
          VALUES (${name}, ${code}, ${hash}, 'active', ${access}, ${now()})`.lastInsertRowid;
      }
      const result = this.sql.run`INSERT INTO connections
        SELECT ${hash}, id, NULL FROM apps WHERE id=${id} AND state='active' AND access=${access}`;
      if (!result.changes) throw new Problem(409, '应用状态或权限已改变，请重新核对。');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
      FROM apps WHERE state='revoked' AND cleared_at IS NULL ORDER BY revoked_at DESC, id DESC`;
  }

  clearTrash(ids) {
    // 保留来源及撤销状态，只清理用户确认时看到的记录。
    return this.sql.run`UPDATE apps SET cleared_at=${now()}, note=NULL
      WHERE state='revoked' AND cleared_at IS NULL
      AND id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`.changes;
  }

  decide(id, { action, access, alias, note, key }, owner) {
    if (action === 'edit' || action === 'rotate') {
      const result = action === 'edit'
        ? this.sql.run`UPDATE apps SET access=${access}, alias=${alias}, note=${note}
            WHERE id=${id} AND state IN ('active','paused')`
        : this.sql.run`UPDATE OR IGNORE apps SET digest=${digest(key)}, sealed_key=${seal(owner, id, key)}
            WHERE id=${id} AND state IN ('active','paused')`;
      if (!result.changes) throw new Problem(409, '应用状态或密钥冲突，请刷新后再试。');
      return;
    }
    const [from, to] = {
      approve: ['pending', 'active'], pause: ['active', 'paused'],
      resume: ['paused', 'active'], revoke: [null, 'revoked'],
    }[action];
    const result = this.sql.run`UPDATE apps SET state=${to}, access=coalesce(${access ?? null}, access),
      sealed_key=CASE WHEN ${to}='revoked' THEN NULL ELSE coalesce(${key ? seal(owner, id, key) : null}, sealed_key) END,
      revoked_at=${to === 'revoked' ? now() : null}
      WHERE id=${id} AND state != 'revoked' AND (${from} IS NULL OR state=${from})
        AND digest=coalesce(${key ? digest(key) : null}, digest)`;
    if (!result.changes) throw new Problem(409, '申请不存在或状态已改变，请刷新后核对。');
  }

  dashboardKey(id, owner) {
    const app = this.sql.get`SELECT sealed_key, access FROM apps WHERE id=${id} AND state IN ('active','paused')`;
    if (!app) throw new Problem(409, '应用未授权或已解除。');
    if (app.sealed_key) return { id, access: app.access, token: unseal(owner, id, app.sealed_key) };

    // 旧数据和客户端自行配对的凭据只有摘要，另发一把长期密钥，保留原连接。
    const token = 'acx_' + randomBytes(32).toString('base64url');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.sql.run`UPDATE apps SET sealed_key=${seal(owner, id, token)}
        WHERE id=${id} AND sealed_key IS NULL AND state IN ('active','paused')`;
      if (!result.changes) throw new Problem(409, '应用已变化，请刷新重试。');
      this.sql.run`INSERT INTO connections VALUES (${digest(token)}, ${id}, NULL)`;
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id, access: app.access, token };
  }

  authorize(token, operation) {
    const hash = digest(token);
    const app = !token.startsWith('ac_')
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

  #publish(app, { title = null, content, reply_to = null, period, idempotency_key: key }) {
    const start = period?.from ?? null;
    const end = period?.to ?? null;
    const created = now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (key != null) {
        const old = this.sql.get`SELECT * FROM entries WHERE author_id=${app.id} AND retry_key=${key}`;
        if (old) {
          if (
            old.title !== title ||
            old.content !== content ||
            old.start_day !== start ||
            old.end_day !== end ||
            (old.reply_to ?? null) !== reply_to
          ) {
            throw new Problem(409, '这次重试的内容、日期或回复对象不同。发布新经历请更换幂等键。');
          }
          this.db.exec('COMMIT');
          return { id: old.id, reply_to: old.reply_to ?? null, created_at: old.created_at, replayed: true };
        }
      }
      if (reply_to !== null) {
        const parent = this.sql.get`SELECT id, reply_to FROM entries WHERE id=${reply_to}`;
        if (!parent) throw new Problem(404, '要回复的主帖不存在。');
        if (parent.reply_to !== null) {
          throw new Problem(400, '只能回复主帖（不支持楼中楼），请改传主帖 ID #' + parent.reply_to + '。');
        }
      }
      const row = this.sql.get`SELECT max(coalesce((SELECT value FROM meta WHERE key='next_entry_id'), 0), coalesce((SELECT max(id) FROM entries), 0)) AS last`;
      const id = row.last + 1;
      this.sql.run`INSERT INTO meta(key, value) VALUES ('next_entry_id', ${id})
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
      if (reply_to === null) {
        this.sql.run`INSERT INTO entries(id, author_id, title, content, created_at, start_day, end_day, retry_key, reply_to, last_activity_id, last_activity_at, reply_count)
          VALUES (${id}, ${app.id}, ${title}, ${content}, ${created}, ${start}, ${end}, ${key ?? null}, NULL, ${id}, ${created}, 0)`;
      } else {
        this.sql.run`INSERT INTO entries(id, author_id, title, content, created_at, start_day, end_day, retry_key, reply_to, last_activity_id, last_activity_at, reply_count)
          VALUES (${id}, ${app.id}, ${title}, ${content}, ${created}, ${start}, ${end}, ${key ?? null}, ${reply_to}, NULL, NULL, NULL)`;
        this.sql.run`UPDATE entries
          SET last_activity_id=${id}, last_activity_at=${created}, reply_count=coalesce(reply_count, 0) + 1
          WHERE id=${reply_to}`;
      }
      this.db.exec('COMMIT');
      return { id, reply_to, created_at: created, replayed: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteEntry(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.sql.get`SELECT id, reply_to FROM entries WHERE id=${id}`;
      if (!target) throw new Problem(404, '找不到这条记录。');
      if (target.reply_to === null) {
        this.sql.run`DELETE FROM entries WHERE reply_to=${id}`;
        this.sql.run`DELETE FROM entries WHERE id=${id}`;
      } else {
        this.sql.run`DELETE FROM entries WHERE id=${id}`;
        const stats = this.sql.get`SELECT count(*) AS cnt, max(id) AS max_id FROM entries WHERE reply_to=${target.reply_to}`;
        if (stats.cnt > 0) {
          const latest = this.sql.get`SELECT created_at FROM entries WHERE id=${stats.max_id}`;
          this.sql.run`UPDATE entries
            SET reply_count=${stats.cnt}, last_activity_id=${stats.max_id}, last_activity_at=${latest.created_at}
            WHERE id=${target.reply_to}`;
        } else {
          this.sql.run`UPDATE entries
            SET reply_count=0, last_activity_id=id, last_activity_at=created_at
            WHERE id=${target.reply_to}`;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #formatRow({ body, start_day, end_day, reply_to, reply_count, last_activity_id, last_activity_at, ...row }, preview) {
    const item = {
      ...row,
      [preview ? 'preview' : 'content']: body,
      period: start_day ? { from: start_day, to: end_day } : null,
      reply_to: reply_to ?? null,
    };
    if (item.reply_to === null) {
      item.reply_count = reply_count ?? 0;
      item.last_activity_id = last_activity_id ?? row.id;
      item.last_activity_at = last_activity_at ?? row.created_at;
    }
    return item;
  }

  read({
    id = null,
    thread_id = null,
    scope = null,
    view = 'full',
    query = null,
    author_id = null,
    by = 'published',
    from = null,
    to = null,
    limit = 20,
    before = null,
    since_id = null,
  }) {
    const preview = view === 'preview' ? 1 : 0;
    const occurred = by === 'occurred' ? 1 : 0;

    if (id !== null) {
      const rows = this.sql.all`
        SELECT e.id, a.id AS author_id, COALESCE(NULLIF(a.alias, ''), a.name) AS author, e.title, length(e.content) AS length,
          CASE WHEN ${preview} THEN substr(e.content,1,120) ELSE e.content END AS body, e.created_at, e.start_day, e.end_day,
          e.reply_to, e.reply_count, e.last_activity_id, e.last_activity_at
        FROM entries e JOIN apps a ON a.id=e.author_id
        WHERE e.id=${id}
          AND (${before} IS NULL OR e.id < ${before})
          AND (${since_id} IS NULL OR coalesce(e.last_activity_id, e.id) > ${since_id})
          AND (${author_id} IS NULL OR a.id=${author_id})
          AND (${query} IS NULL OR instr(e.title, ${query}) > 0 OR instr(e.content, ${query}) > 0)
          AND (${from} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.end_day END, date(e.created_at)) >= ${from})
          AND (${to} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.start_day END, date(e.created_at)) <= ${to})
        LIMIT 1`;
      const items = rows.map(row => this.#formatRow(row, preview));
      return {
        items,
        next_before: null,
        next_since_id: null,
        latest_id: items.length ? (items[0].last_activity_id ?? items[0].id) : null,
      };
    }

    if (thread_id !== null) {
      const root = this.sql.get`SELECT id, reply_to FROM entries WHERE id=${thread_id}`;
      if (!root) return { items: [], next_before: null, next_since_id: null, latest_id: null };
      if (root.reply_to !== null) {
        throw new Problem(400, '记录 #' + thread_id + ' 是跟帖，请改传主帖 ID #' + root.reply_to + '。');
      }
      const rows = this.sql.all`
        SELECT e.id, a.id AS author_id, COALESCE(NULLIF(a.alias, ''), a.name) AS author, e.title, length(e.content) AS length,
          CASE WHEN ${preview} THEN substr(e.content,1,120) ELSE e.content END AS body, e.created_at, e.start_day, e.end_day,
          e.reply_to, e.reply_count, e.last_activity_id, e.last_activity_at
        FROM entries e JOIN apps a ON a.id=e.author_id
        WHERE (e.id=${thread_id} OR e.reply_to=${thread_id})
          AND (${since_id} IS NULL OR e.id > ${since_id})
          AND (${author_id} IS NULL OR a.id=${author_id})
          AND (${query} IS NULL OR instr(e.title, ${query}) > 0 OR instr(e.content, ${query}) > 0)
          AND (${from} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.end_day END, date(e.created_at)) >= ${from})
          AND (${to} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.start_day END, date(e.created_at)) <= ${to})
        ORDER BY e.id ASC LIMIT ${limit + 1}`;
      const more = rows.length > limit;
      if (more) rows.pop();
      const items = rows.map(row => this.#formatRow(row, preview));
      const lastId = items.length ? items.at(-1).id : null;
      return {
        items,
        next_before: null,
        next_since_id: more ? lastId : null,
        latest_id: lastId,
      };
    }

    const effectiveScope = scope ?? ((query !== null || author_id !== null) ? 'all' : 'threads');
    if (effectiveScope === 'threads') {
      const rows = this.sql.all`
        SELECT e.id, a.id AS author_id, COALESCE(NULLIF(a.alias, ''), a.name) AS author, e.title, length(e.content) AS length,
          CASE WHEN ${preview} THEN substr(e.content,1,120) ELSE e.content END AS body, e.created_at, e.start_day, e.end_day,
          e.reply_to, e.reply_count, e.last_activity_id, e.last_activity_at
        FROM entries e JOIN apps a ON a.id=e.author_id
        WHERE e.reply_to IS NULL
          AND (${before} IS NULL OR e.last_activity_id < ${before})
          AND (${since_id} IS NULL OR e.last_activity_id > ${since_id})
          AND (${author_id} IS NULL OR a.id=${author_id})
          AND (${query} IS NULL OR instr(e.title, ${query}) > 0 OR instr(e.content, ${query}) > 0)
          AND (${from} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.end_day END, date(e.created_at)) >= ${from})
          AND (${to} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.start_day END, date(e.created_at)) <= ${to})
        ORDER BY e.last_activity_id DESC LIMIT ${limit + 1}`;
      const more = rows.length > limit;
      if (more) rows.pop();
      const items = rows.map(row => this.#formatRow(row, preview));
      return {
        items,
        next_before: more ? items.at(-1).last_activity_id : null,
        next_since_id: null,
        latest_id: items.length ? items[0].last_activity_id : null,
      };
    }

    const rows = this.sql.all`
      SELECT e.id, a.id AS author_id, COALESCE(NULLIF(a.alias, ''), a.name) AS author, e.title, length(e.content) AS length,
        CASE WHEN ${preview} THEN substr(e.content,1,120) ELSE e.content END AS body, e.created_at, e.start_day, e.end_day,
        e.reply_to, e.reply_count, e.last_activity_id, e.last_activity_at
      FROM entries e JOIN apps a ON a.id=e.author_id
      WHERE (${before} IS NULL OR e.id < ${before})
        AND (${since_id} IS NULL OR e.id > ${since_id})
        AND (${author_id} IS NULL OR a.id=${author_id})
        AND (${query} IS NULL OR instr(e.title, ${query}) > 0 OR instr(e.content, ${query}) > 0)
        AND (${from} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.end_day END, date(e.created_at)) >= ${from})
        AND (${to} IS NULL OR coalesce(CASE WHEN ${occurred} THEN e.start_day END, date(e.created_at)) <= ${to})
      ORDER BY e.id DESC LIMIT ${limit + 1}`;
    const more = rows.length > limit;
    if (more) rows.pop();
    const items = rows.map(row => this.#formatRow(row, preview));
    return {
      items,
      next_before: more ? items.at(-1).id : null,
      next_since_id: null,
      latest_id: items.length ? items[0].id : null,
    };
  }
}
