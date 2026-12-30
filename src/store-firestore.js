import { createHash, randomBytes } from 'node:crypto';
import { firestoreOAuth } from './oauth/storage.js';
import { Problem } from './contracts.js';

const digest = token => createHash('sha256').update(token).digest('hex');
const now = () => new Date().toISOString();

function unicodeLength(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function unicodePreview(text, max = 120) {
  let out = '';
  let count = 0;
  for (const ch of text) {
    if (count >= max) break;
    out += ch;
    count++;
  }
  return out;
}

function matchesEntry(
  entry,
  { id = null, author_id = null, query = null, by = 'published', from = null, to = null, before = null, since_id = null, useActivityCursor = false },
) {
  if (id !== null && entry.id !== id) return false;
  const cursorValue = useActivityCursor ? (entry.last_activity_id ?? entry.id) : entry.id;
  if (before !== null && cursorValue >= before) return false;
  if (since_id !== null && cursorValue <= since_id) return false;
  if (author_id !== null && entry.author_id !== author_id) return false;
  if (query !== null) {
    const inTitle = typeof entry.title === 'string' && entry.title.includes(query);
    const inContent = entry.content.includes(query);
    if (!inTitle && !inContent) return false;
  }
  const occurred = by === 'occurred';
  const createdDay = entry.created_at.slice(0, 10);
  if (from !== null) {
    const upper = (occurred && entry.end_day) ? entry.end_day : createdDay;
    if (upper < from) return false;
  }
  if (to !== null) {
    const lower = (occurred && entry.start_day) ? entry.start_day : createdDay;
    if (lower > to) return false;
  }
  return true;
}

function formatEntry(entry, view) {
  const preview = view === 'preview';
  const replyTo = entry.reply_to ?? null;
  const item = {
    id: entry.id,
    author_id: entry.author_id,
    author: entry.author,
    title: entry.title ?? null,
    length: unicodeLength(entry.content),
    [preview ? 'preview' : 'content']: preview ? unicodePreview(entry.content, 120) : entry.content,
    created_at: entry.created_at,
    period: entry.start_day ? { from: entry.start_day, to: entry.end_day } : null,
    reply_to: replyTo,
  };
  if (replyTo === null) {
    item.reply_count = entry.reply_count ?? 0;
    item.last_activity_id = entry.last_activity_id ?? entry.id;
    item.last_activity_at = entry.last_activity_at ?? entry.created_at;
  }
  return item;
}

export class FirestoreStore {
  #schemaReady = false;
  #schemaPromise = null;

  constructor(db) {
    this.db = db;
    this.oauth = firestoreOAuth(db);
    this.countersRef = db.collection('meta').doc('counters');
    this.appsCol = db.collection('apps');
    this.tokensCol = db.collection('app_tokens');
    this.entriesCol = db.collection('entries');
    this.idempotencyCol = db.collection('idempotency');
  }

  close() {}

  // 对历史无 thread 字段的旧记录做一次幂等回填，避免 orderBy('last_activity_id') 漏掉旧主帖。
  async #ensureThreadSchema() {
    if (this.#schemaReady) return;
    this.#schemaPromise ??= (async () => {
      const counterSnap = await this.countersRef.get();
      const counters = counterSnap.exists ? counterSnap.data() : null;
      if (counters?.threadSchemaVersion >= 1) {
        this.#schemaReady = true;
        return;
      }
      let cursor = null;
      const batchSize = 200;
      for (;;) {
        let q = this.entriesCol;
        if (cursor !== null) q = q.where('id', '>', cursor);
        const snap = await q.orderBy('id', 'asc').limit(batchSize).get();
        if (snap.empty) break;
        for (const doc of snap.docs) {
          const entry = doc.data();
          const isRoot = entry.reply_to == null;
          if (isRoot && (entry.reply_to === undefined || entry.last_activity_id == null || entry.last_activity_at == null || entry.reply_count == null)) {
            await doc.ref.update({
              reply_to: null,
              last_activity_id: entry.last_activity_id ?? entry.id,
              last_activity_at: entry.last_activity_at ?? entry.created_at,
              reply_count: entry.reply_count ?? 0,
            });
          }
        }
        if (snap.docs.length < batchSize) break;
        cursor = snap.docs.at(-1).data().id;
      }
      await this.db.runTransaction(async tx => {
        const snap = await tx.get(this.countersRef);
        const current = snap.exists ? snap.data() : { nextAppId: 0, nextEntryId: 0 };
        tx.set(this.countersRef, {
          nextAppId: current.nextAppId ?? 0,
          nextEntryId: current.nextEntryId ?? 0,
          threadSchemaVersion: 1,
        });
      });
      this.#schemaReady = true;
    })().catch(error => {
      this.#schemaPromise = null;
      throw error;
    });
    await this.#schemaPromise;
  }

  async pair(token, { name }) {
    const hash = digest(token);
    const tokenRef = this.tokensCol.doc(hash);
    return this.db.runTransaction(async tx => {
      const tokenSnap = await tx.get(tokenRef);
      if (tokenSnap.exists) {
        const appSnap = await tx.get(this.appsCol.doc(String(tokenSnap.data().app_id)));
        const app = appSnap.data();
        if (!app || app.state === 'revoked') throw new Problem(403, '接入已解除，请换用新凭据重新申请。');
        if (app.name !== name) throw new Problem(409, '此凭据已经用于其他名称。');
        return { id: app.id, name: app.name, code: app.code, state: app.state, access: app.access ?? null };
      }
      return this.#newApp(tx, hash, name);
    });
  }

  async #newApp(tx, hash, name, access = null) {
    const counters = (await tx.get(this.countersRef)).data();
    const id = (counters?.nextAppId ?? 0) + 1;
    const code = randomBytes(5).toString('hex').toUpperCase();
    const state = access ? 'active' : 'pending';
    const created_at = now();
    tx.set(this.countersRef, {
      nextAppId: id,
      nextEntryId: counters?.nextEntryId ?? 0,
      ...(counters?.threadSchemaVersion ? { threadSchemaVersion: counters.threadSchemaVersion } : {}),
    });
    tx.set(this.appsCol.doc(String(id)), {
      id, name, alias: null, note: null, code, digest: hash, state, access,
      created_at, last_seen: null, revoked_at: null, cleared_at: null, posts: 0,
    });
    tx.set(this.tokensCol.doc(hash), {
      digest: hash, app_id: id, kind: access ? 'connection' : 'primary', expires: null, created_at,
    });
    return { id, name, code, state, access };
  }

  async linkOAuth(credential, { id, name, access }) {
    const hash = digest(credential);
    await this.db.runTransaction(async tx => {
      if (!id) return this.#newApp(tx, hash, name, access);
      const app = (await tx.get(this.appsCol.doc(String(id)))).data();
      if (app?.state !== 'active' || app.access !== access) {
        throw new Problem(409, '应用状态或权限已改变，请重新核对。');
      }
      tx.set(this.tokensCol.doc(hash), {
        digest: hash, app_id: id, kind: 'connection', expires: null, created_at: now(),
      });
    });
  }

  async apps() {
    const snap = await this.appsCol.get();
    return snap.docs
      .map(doc => doc.data())
      .filter(a => a.state !== 'revoked')
      .sort((a, b) => Number(b.state === 'pending') - Number(a.state === 'pending') || b.id - a.id)
      .map(a => ({
        id: a.id,
        name: a.name,
        alias: a.alias ?? null,
        note: a.note ?? null,
        code: a.code,
        state: a.state,
        access: a.access ?? null,
        created_at: a.created_at,
        last_seen: a.last_seen ?? null,
        posts: a.posts ?? 0,
      }));
  }

  async sources() {
    const snap = await this.appsCol.get();
    return snap.docs
      .map(doc => doc.data())
      .filter(a => (a.posts ?? 0) > 0)
      .sort((a, b) => b.id - a.id)
      .map(a => ({ id: a.id, name: a.name, alias: a.alias ?? null }));
  }

  async trash() {
    const snap = await this.appsCol.get();
    return snap.docs
      .map(doc => doc.data())
      .filter(a => a.state === 'revoked' && !a.cleared_at)
      .sort((a, b) => String(b.revoked_at ?? '').localeCompare(String(a.revoked_at ?? '')) || b.id - a.id)
      .map(a => ({
        id: a.id,
        name: a.name,
        alias: a.alias ?? null,
        note: a.note ?? null,
        revoked_at: a.revoked_at ?? null,
        rejected: a.access == null ? 1 : 0,
        posts: a.posts ?? 0,
      }));
  }

  async clearTrash(ids) {
    const uniqueIds = [...new Set(ids)];
    return this.db.runTransaction(async tx => {
      const refs = uniqueIds.map(id => this.appsCol.doc(String(id)));
      const snaps = await Promise.all(refs.map(ref => tx.get(ref)));
      const clearedAt = now();
      let cleared = 0;
      for (let i = 0; i < snaps.length; i++) {
        const snap = snaps[i];
        if (!snap.exists) continue;
        const app = snap.data();
        if (app.state === 'revoked' && !app.cleared_at) {
          tx.update(refs[i], { cleared_at: clearedAt, note: null });
          cleared++;
        }
      }
      return cleared;
    });
  }

  async decide(id, { action, access, alias, note, key }) {
    const appRef = this.appsCol.doc(String(id));
    if (action === 'edit') {
      await this.db.runTransaction(async tx => {
        const appSnap = await tx.get(appRef);
        const tokenSnaps = await tx.get(this.tokensCol.where('app_id', '==', id));
        const app = appSnap.exists ? appSnap.data() : null;
        if (!app || !['active', 'paused'].includes(app.state)) {
          throw new Problem(409, '应用状态或密钥冲突，请刷新后再试。');
        }
        tx.update(appRef, { access, alias, note });
        if (app.access !== access) {
          for (const doc of tokenSnaps.docs) {
            if (doc.data().kind === 'connection' && doc.data().expires != null) tx.delete(doc.ref);
          }
        }
      });
      return;
    }

    if (action === 'rotate') {
      const newHash = digest(key);
      const newTokenRef = this.tokensCol.doc(newHash);
      await this.db.runTransaction(async tx => {
        const [appSnap, existingNew, tokenSnaps] = await Promise.all([
          tx.get(appRef),
          tx.get(newTokenRef),
          tx.get(this.tokensCol.where('app_id', '==', id)),
        ]);
        const app = appSnap.exists ? appSnap.data() : null;
        if (!app || !['active', 'paused'].includes(app.state) || existingNew.exists) {
          throw new Problem(409, '应用状态或密钥冲突，请刷新后再试。');
        }
        for (const doc of tokenSnaps.docs) tx.delete(doc.ref);
        tx.update(appRef, { digest: newHash });
        tx.set(newTokenRef, {
          digest: newHash,
          app_id: id,
          kind: 'primary',
          expires: null,
          created_at: now(),
        });
      });
      return;
    }

    const [from, to] = {
      approve: ['pending', 'active'],
      pause: ['active', 'paused'],
      resume: ['paused', 'active'],
      revoke: [null, 'revoked'],
    }[action];
    const keyHash = key ? digest(key) : null;

    await this.db.runTransaction(async tx => {
      const appSnap = await tx.get(appRef);
      const needTokens = to === 'revoked' || to === 'paused';
      const tokenSnaps = needTokens ? await tx.get(this.tokensCol.where('app_id', '==', id)) : null;
      const app = appSnap.exists ? appSnap.data() : null;
      if (!app || app.state === 'revoked' || (from !== null && app.state !== from) || (keyHash && app.digest !== keyHash)) {
        throw new Problem(409, '申请不存在或状态已改变，请刷新后核对。');
      }
      tx.update(appRef, {
        state: to,
        access: access ?? app.access ?? null,
        revoked_at: to === 'revoked' ? now() : null,
      });
      if (to === 'revoked') {
        for (const doc of tokenSnaps.docs) {
          if (doc.data().kind === 'connection') tx.delete(doc.ref);
        }
      } else if (to === 'paused') {
        for (const doc of tokenSnaps.docs) {
          if (doc.data().kind === 'connection' && doc.data().expires != null) tx.delete(doc.ref);
        }
      }
    });
  }

  // 云端模式不保存明文或可逆加密密钥；每次请求签发一把独立连接凭据并仅存其哈希。
  async dashboardKey(id) {
    const appRef = this.appsCol.doc(String(id));
    const token = 'acx_' + randomBytes(32).toString('base64url');
    const hash = digest(token);
    const tokenRef = this.tokensCol.doc(hash);
    return this.db.runTransaction(async tx => {
      const appSnap = await tx.get(appRef);
      const app = appSnap.exists ? appSnap.data() : null;
      if (!app || !['active', 'paused'].includes(app.state)) {
        throw new Problem(409, '应用未授权或已解除。');
      }
      tx.set(tokenRef, {
        digest: hash,
        app_id: id,
        kind: 'connection',
        expires: null,
        created_at: now(),
      });
      return { id, access: app.access, token, one_time: true };
    });
  }

  async #resolveAuth(tx, token, operation) {
    const hash = digest(token);
    const tokenRef = this.tokensCol.doc(hash);
    const tokenSnap = tx ? await tx.get(tokenRef) : await tokenRef.get();
    if (!tokenSnap.exists) throw new Problem(401, '未识别的应用凭据，请先申请配对。');
    const tokenDoc = tokenSnap.data();
    const isConnection = !token.startsWith('ac_');
    if (isConnection ? tokenDoc.kind !== 'connection' : tokenDoc.kind !== 'primary') {
      throw new Problem(401, '未识别的应用凭据，请先申请配对。');
    }
    if (tokenDoc.expires != null && tokenDoc.expires <= Date.now()) {
      throw new Problem(401, '未识别的应用凭据，请先申请配对。');
    }
    const appRef = this.appsCol.doc(String(tokenDoc.app_id));
    const appSnap = tx ? await tx.get(appRef) : await appRef.get();
    if (!appSnap.exists) throw new Problem(401, '未识别的应用凭据，请先申请配对。');
    const app = appSnap.data();
    if (app.state !== 'active') {
      throw new Problem(403, {
        pending: '等待所有者批准。',
        paused: '接入已暂停。',
        revoked: '接入已解除。',
      }[app.state]);
    }
    if (operation && app.access !== 'both' && app.access !== operation) {
      throw new Problem(403, '该应用没有此操作的权限。');
    }
    return { app, appRef, tokenDoc, tokenRef };
  }

  async authorize(token, operation) {
    const { app, tokenDoc, tokenRef } = await this.#resolveAuth(null, token, operation);
    if (tokenDoc.expires != null) await tokenRef.update({ expires: null });
    return { id: app.id, name: app.name, state: app.state, access: app.access };
  }

  async call(token, operation, input) {
    if (operation === 'post') return this.#publish(token, input);
    const { app, appRef, tokenDoc, tokenRef } = await this.#resolveAuth(null, token, 'read');
    if (tokenDoc.expires != null) await tokenRef.update({ expires: null });
    const result = await this.read(input);
    await appRef.update({ last_seen: now() });
    return result;
  }

  async #publish(token, { title = null, content, reply_to = null, period, idempotency_key: key }) {
    await this.#ensureThreadSchema();
    const start = period?.from ?? null;
    const end = period?.to ?? null;
    return this.db.runTransaction(async tx => {
      const { app, appRef, tokenDoc, tokenRef } = await this.#resolveAuth(tx, token, 'post');
      const idemRef = key ? this.idempotencyCol.doc(`${app.id}_${digest(key)}`) : null;
      const parentRef = reply_to !== null ? this.entriesCol.doc(String(reply_to)) : null;
      const [idemSnap, parentSnap, counterSnap] = await Promise.all([
        idemRef ? tx.get(idemRef) : Promise.resolve(null),
        parentRef ? tx.get(parentRef) : Promise.resolve(null),
        tx.get(this.countersRef),
      ]);
      if (idemSnap?.exists) {
        const oldSnap = await tx.get(this.entriesCol.doc(String(idemSnap.data().entry_id)));
        const old = oldSnap.data();
        if (
          (old.title ?? null) !== title ||
          old.content !== content ||
          (old.start_day ?? null) !== start ||
          (old.end_day ?? null) !== end ||
          (old.reply_to ?? null) !== reply_to
        ) {
          throw new Problem(409, '这次重试的内容、日期或回复对象不同。发布新经历请更换幂等键。');
        }
        if (tokenDoc.expires != null) tx.update(tokenRef, { expires: null });
        tx.update(appRef, { last_seen: now() });
        return { id: old.id, reply_to: old.reply_to ?? null, created_at: old.created_at, replayed: true };
      }

      let parent = null;
      if (parentRef) {
        if (!parentSnap?.exists) throw new Problem(404, '要回复的主帖不存在。');
        parent = parentSnap.data();
        if ((parent.reply_to ?? null) !== null) {
          throw new Problem(400, '只能回复主帖（不支持楼中楼），请改传主帖 ID #' + parent.reply_to + '。');
        }
      }

      const counters = counterSnap.exists ? counterSnap.data() : { nextAppId: 0, nextEntryId: 0 };
      const id = (counters.nextEntryId ?? 0) + 1;
      const created = now();
      tx.set(this.countersRef, {
        nextAppId: counters.nextAppId ?? 0,
        nextEntryId: id,
        threadSchemaVersion: 1,
      });
      if (reply_to === null) {
        tx.set(this.entriesCol.doc(String(id)), {
          id,
          author_id: app.id,
          author: app.name,
          title,
          content,
          created_at: created,
          start_day: start,
          end_day: end,
          retry_key: key ?? null,
          reply_to: null,
          last_activity_id: id,
          last_activity_at: created,
          reply_count: 0,
        });
      } else {
        tx.set(this.entriesCol.doc(String(id)), {
          id,
          author_id: app.id,
          author: app.name,
          title,
          content,
          created_at: created,
          start_day: start,
          end_day: end,
          retry_key: key ?? null,
          reply_to,
          last_activity_id: null,
          last_activity_at: null,
          reply_count: null,
        });
        tx.update(parentRef, {
          last_activity_id: id,
          last_activity_at: created,
          reply_count: (parent.reply_count ?? 0) + 1,
        });
      }
      if (idemRef) {
        tx.set(idemRef, {
          author_id: app.id,
          retry_key: key,
          entry_id: id,
          created_at: created,
        });
      }
      if (tokenDoc.expires != null) tx.update(tokenRef, { expires: null });
      tx.update(appRef, { last_seen: created, posts: (app.posts ?? 0) + 1 });
      return { id, reply_to, created_at: created, replayed: false };
    });
  }

  // 仅查询本页出现的来源。旧记录保留注册名快照，无需回写历史。
  async #formatPage(entries, view) {
    if (!entries.length) return [];
    const ids = [...new Set(entries.map(e => e.author_id))];
    const apps = await this.db.getAll(...ids.map(id => this.appsCol.doc(String(id))),
      { fieldMask: ['alias', 'name'] });
    const names = new Map(apps.map(doc => {
      const app = doc.data();
      return [doc.id, app?.alias || app?.name];
    }));
    return entries.map(entry => ({
      ...formatEntry(entry, view),
      author: names.get(String(entry.author_id)) || entry.author,
    }));
  }

  async read({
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
    await this.#ensureThreadSchema();

    if (id !== null) {
      const snap = await this.entriesCol.doc(String(id)).get();
      if (!snap.exists) return { items: [], next_before: null, next_since_id: null, latest_id: null };
      const entry = snap.data();
      const isRoot = (entry.reply_to ?? null) === null;
      if (before !== null && entry.id >= before) return { items: [], next_before: null, next_since_id: null, latest_id: null };
      if (since_id !== null && (isRoot ? (entry.last_activity_id ?? entry.id) : entry.id) <= since_id) {
        return { items: [], next_before: null, next_since_id: null, latest_id: null };
      }
      if (!matchesEntry(entry, { id, author_id, query, by, from, to })) {
        return { items: [], next_before: null, next_since_id: null, latest_id: null };
      }
      const items = await this.#formatPage([entry], view);
      return {
        items,
        next_before: null,
        next_since_id: null,
        latest_id: items[0].last_activity_id ?? items[0].id,
      };
    }

    if (thread_id !== null) {
      const rootSnap = await this.entriesCol.doc(String(thread_id)).get();
      if (!rootSnap.exists) return { items: [], next_before: null, next_since_id: null, latest_id: null };
      const root = rootSnap.data();
      if ((root.reply_to ?? null) !== null) {
        throw new Problem(400, '记录 #' + thread_id + ' 是跟帖，请改传主帖 ID #' + root.reply_to + '。');
      }
      const replySnap = await this.entriesCol.where('reply_to', '==', thread_id).get();
      const all = [root, ...replySnap.docs.map(doc => doc.data())].sort((a, b) => a.id - b.id);
      const filter = { author_id, query, by, from, to, since_id, useActivityCursor: false };
      const matched = all.filter(entry => matchesEntry(entry, filter));
      const more = matched.length > limit;
      const page = more ? matched.slice(0, limit) : matched;
      const items = await this.#formatPage(page, view);
      const lastId = items.length ? items.at(-1).id : null;
      return {
        items,
        next_before: null,
        next_since_id: more ? lastId : null,
        latest_id: lastId,
      };
    }

    const effectiveScope = scope ?? ((query !== null || author_id !== null) ? 'all' : 'threads');
    const matched = [];
    const batchSize = Math.max(limit * 4, 100);
    let cursor = before;

    if (effectiveScope === 'threads') {
      const filter = { author_id, query, by, from, to, before, since_id, useActivityCursor: true };
      const lowerBound = since_id ?? 0;
      while (matched.length <= limit) {
        let q = this.entriesCol.where('last_activity_id', '>', lowerBound);
        if (cursor !== null) q = q.where('last_activity_id', '<', cursor);
        const snap = await q.orderBy('last_activity_id', 'desc').limit(batchSize).get();
        if (snap.empty) break;
        for (const doc of snap.docs) {
          const entry = doc.data();
          if ((entry.reply_to ?? null) === null && matchesEntry(entry, filter)) {
            matched.push(entry);
            if (matched.length > limit) break;
          }
        }
        if (snap.docs.length < batchSize) break;
        cursor = snap.docs.at(-1).data().last_activity_id;
      }
      const more = matched.length > limit;
      if (more) matched.pop();
      const items = await this.#formatPage(matched, view);
      return {
        items,
        next_before: more ? items.at(-1).last_activity_id : null,
        next_since_id: null,
        latest_id: items.length ? items[0].last_activity_id : null,
      };
    }

    const filter = { author_id, query, by, from, to, before, since_id, useActivityCursor: false };
    while (matched.length <= limit) {
      let q = this.entriesCol;
      if (cursor !== null) q = q.where('id', '<', cursor);
      if (since_id !== null) q = q.where('id', '>', since_id);
      const snap = await q.orderBy('id', 'desc').limit(batchSize).get();
      if (snap.empty) break;
      for (const doc of snap.docs) {
        const entry = doc.data();
        if (matchesEntry(entry, filter)) {
          matched.push(entry);
          if (matched.length > limit) break;
        }
      }
      if (snap.docs.length < batchSize) break;
      cursor = snap.docs.at(-1).data().id;
    }

    const more = matched.length > limit;
    if (more) matched.pop();
    const items = await this.#formatPage(matched, view);
    return {
      items,
      next_before: more ? items.at(-1).id : null,
      next_since_id: null,
      latest_id: items.length ? items[0].id : null,
    };
  }

  async deleteEntry(id) {
    await this.#ensureThreadSchema();
    const entryRef = this.entriesCol.doc(String(id));
    await this.db.runTransaction(async tx => {
      const entrySnap = await tx.get(entryRef);
      if (!entrySnap.exists) throw new Problem(404, '找不到这条记录。');
      const entry = entrySnap.data();

      if ((entry.reply_to ?? null) === null) {
        const replySnaps = await tx.get(this.entriesCol.where('reply_to', '==', id));
        const targets = [{ ref: entryRef, data: entry }, ...replySnaps.docs.map(d => ({ ref: d.ref, data: d.data() }))];
        const authorDeltas = new Map();
        const idemChecks = [];
        for (const { data } of targets) {
          authorDeltas.set(data.author_id, (authorDeltas.get(data.author_id) ?? 0) + 1);
          if (data.retry_key) {
            idemChecks.push({
              entryId: data.id,
              ref: this.idempotencyCol.doc(`${data.author_id}_${digest(data.retry_key)}`),
            });
          }
        }
        const authorIds = [...authorDeltas.keys()];
        const appRefs = authorIds.map(authorId => this.appsCol.doc(String(authorId)));
        const [appSnaps, idemSnaps] = await Promise.all([
          Promise.all(appRefs.map(ref => tx.get(ref))),
          Promise.all(idemChecks.map(item => tx.get(item.ref))),
        ]);
        for (const { ref } of targets) tx.delete(ref);
        for (let i = 0; i < idemSnaps.length; i++) {
          if (idemSnaps[i].exists && idemSnaps[i].data().entry_id === idemChecks[i].entryId) {
            tx.delete(idemChecks[i].ref);
          }
        }
        for (let i = 0; i < appSnaps.length; i++) {
          if (appSnaps[i].exists) {
            const delta = authorDeltas.get(authorIds[i]);
            tx.update(appRefs[i], { posts: Math.max(0, (appSnaps[i].data().posts ?? 0) - delta) });
          }
        }
        return;
      }

      const parentRef = this.entriesCol.doc(String(entry.reply_to));
      const appRef = this.appsCol.doc(String(entry.author_id));
      const idemRef = entry.retry_key ? this.idempotencyCol.doc(`${entry.author_id}_${digest(entry.retry_key)}`) : null;
      const [parentSnap, siblingSnaps, appSnap, idemSnap] = await Promise.all([
        tx.get(parentRef),
        tx.get(this.entriesCol.where('reply_to', '==', entry.reply_to)),
        tx.get(appRef),
        idemRef ? tx.get(idemRef) : Promise.resolve(null),
      ]);
      tx.delete(entryRef);
      if (idemSnap?.exists && idemSnap.data().entry_id === id) tx.delete(idemRef);
      if (appSnap.exists) {
        tx.update(appRef, { posts: Math.max(0, (appSnap.data().posts ?? 0) - 1) });
      }
      if (parentSnap.exists) {
        const parent = parentSnap.data();
        const remaining = siblingSnaps.docs.map(d => d.data()).filter(d => d.id !== id);
        const latest = remaining.reduce((best, cur) => (!best || cur.id > best.id ? cur : best), null);
        tx.update(parentRef, {
          reply_count: remaining.length,
          last_activity_id: latest ? latest.id : parent.id,
          last_activity_at: latest ? latest.created_at : parent.created_at,
        });
      }
    });
  }
}
