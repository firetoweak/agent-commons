import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirebaseOwnerAuth } from '../src/auth.js';
import { createApp } from '../src/http.js';
import { FirestoreStore } from '../src/store-firestore.js';
import { makeApi, newKey } from './support.js';

// 轻量内存 Firestore 替身，验证事务、条件查询、排序与分页语义。
function createMemoryFirestore() {
  const collections = new Map();
  let lock = Promise.resolve();

  function getMap(name) {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  }

  function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
  }

  function makeDocRef(colName, id) {
    return {
      colName,
      id,
      async get() {
        const data = getMap(colName).get(id);
        return { exists: data !== undefined, id, ref: makeDocRef(colName, id), data: () => clone(data) };
      },
      async set(data) {
        getMap(colName).set(id, clone(data));
      },
      async update(patch) {
        const map = getMap(colName);
        if (!map.has(id)) throw new Error('NOT_FOUND: ' + colName + '/' + id);
        map.set(id, { ...map.get(id), ...clone(patch) });
      },
      async delete() {
        getMap(colName).delete(id);
      },
    };
  }

  function makeQuery(colName, filters = [], order = null, max = null) {
    const query = {
      where(field, op, value) {
        return makeQuery(colName, [...filters, { field, op, value }], order, max);
      },
      orderBy(field, dir = 'asc') {
        return makeQuery(colName, filters, { field, dir }, max);
      },
      limit(n) {
        return makeQuery(colName, filters, order, n);
      },
      async get() {
        let rows = [...getMap(colName).entries()].map(([id, data]) => ({
          id,
          ref: makeDocRef(colName, id),
          data: () => clone(data),
          _raw: data,
        }));
        for (const { field, op, value } of filters) {
          rows = rows.filter(r => {
            const v = r._raw[field];
            if (op === '==') return v === value;
            if (op === '<') return v < value;
            if (op === '<=') return v <= value;
            if (op === '>') return v > value;
            if (op === '>=') return v >= value;
            throw new Error('Unsupported op: ' + op);
          });
        }
        if (order) {
          const mul = order.dir === 'desc' ? -1 : 1;
          rows.sort((a, b) => (a._raw[order.field] > b._raw[order.field] ? 1 : a._raw[order.field] < b._raw[order.field] ? -1 : 0) * mul);
        }
        if (max != null) rows = rows.slice(0, max);
        return { empty: rows.length === 0, docs: rows };
      },
    };
    return query;
  }

  return {
    async getAll(...refs) {
      assert.deepEqual(refs.pop().fieldMask, ['alias', 'name']);
      assert.equal(new Set(refs.map(ref => ref.id)).size, refs.length);
      return Promise.all(refs.map(ref => ref.get()));
    },
    collection(name) {
      return {
        doc: id => makeDocRef(name, id),
        ...makeQuery(name),
      };
    },
    async runTransaction(fn) {
      const prev = lock;
      let release;
      lock = new Promise(resolve => { release = resolve; });
      await prev;
      try {
        const writes = [];
        const tx = {
          get: target => target.get(),
          set: (ref, data) => writes.push(() => ref.set(data)),
          update: (ref, patch) => writes.push(() => ref.update(patch)),
          delete: ref => writes.push(() => ref.delete()),
        };
        const result = await fn(tx);
        for (const write of writes) await write();
        return result;
      } finally {
        release();
      }
    },
    _dump: collections,
  };
}

async function startCloud(t, { allowedHosts } = {}) {
  const db = createMemoryFirestore();
  const store = new FirestoreStore(db);
  const ownerAuth = createFirebaseOwnerAuth({
    verifyIdToken: async token => {
      if (token === 'owner-id-token') return { uid: 'uid-owner', email: 'owner@example.com', email_verified: true };
      if (token === 'unverified-owner-token') return { uid: 'uid-owner', email: 'owner@example.com', email_verified: false };
      if (token === 'stranger-id-token') return { uid: 'uid-stranger', email: 'stranger@example.com', email_verified: true };
      throw new Error('invalid token');
    },
    ownerEmail: 'owner@example.com',
    firebase: {
      apiKey: 'public-api-key',
      authDomain: 'demo.firebaseapp.com',
      projectId: 'demo-project',
      appId: '1:123:web:abc',
    },
  });
  const server = createApp(store, ownerAuth, { mode: 'cloud', allowedHosts }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await new Promise(resolve => server.close(resolve));
  });
  async function connect(token) {
    const client = new Client({ name: 'cloud-check', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    return client;
  }
  return { url, db, api: makeApi(url), connect };
}

test('云端模式必须预配置唯一所有者，拒绝首位访客认领和非所有者账号', async t => {
  assert.throws(() => createFirebaseOwnerAuth({
    verifyIdToken: async () => ({}),
    firebase: { apiKey: 'k', authDomain: 'a', projectId: 'p', appId: 'i' },
  }), /OWNER_EMAIL/);

  const { url, api } = await startCloud(t);
  const cfg = await (await fetch(url + '/auth-config.json')).json();
  assert.equal(cfg.mode, 'firebase');
  assert.equal(cfg.oneTimeKeys, true);
  assert.equal(cfg.firebase.projectId, 'demo-project');

  assert.equal((await fetch(url + '/admin/apps')).status, 401);
  assert.equal((await api('bad-token', '/admin/apps')).status, 401);
  assert.equal((await api('unverified-owner-token', '/admin/apps')).status, 403);
  assert.equal((await api('stranger-id-token', '/admin/apps')).status, 403);
  assert.equal((await api('owner-id-token', '/admin/apps')).status, 200);
});

test('云端模式校验同源与 Host 白名单，同时允许外部非浏览器客户端直连', async t => {
  const { url, api } = await startCloud(t, { allowedHosts: ['127.0.0.1'] });
  // 跨源浏览器请求被拒绝
  const crossOrigin = await fetch(url + '/admin/apps', {
    headers: { Origin: 'https://evil.example', Authorization: 'Bearer owner-id-token' },
  });
  assert.equal(crossOrigin.status, 403);

  // 代理后的 HTTPS 同源浏览器请求被允许
  const host = new URL(url).host;
  const sameOriginHttps = await fetch(url + '/admin/apps', {
    headers: {
      'X-Forwarded-Proto': 'https',
      Origin: 'https://' + host,
      Authorization: 'Bearer owner-id-token',
    },
  });
  assert.equal(sameOriginHttps.status, 200);

  // 无 Origin 的外部脚本 / MCP 请求被允许
  assert.equal((await api('owner-id-token', '/admin/apps')).status, 200);
});

test('FirestoreStore 完整闭环：配对、并发幂等、Unicode 预览、区间分页、单向哈希密钥、轮换、MCP 与回收站', async t => {
  const { api, connect, db } = await startCloud(t);
  const owner = 'owner-id-token';
  const writerKey = newKey();
  const readerKey = newKey();

  const w = (await api(writerKey, '/pair', { name: '家庭 Codex' })).data;
  const r = (await api(readerKey, '/pair', { name: '公司 Konden' })).data;
  assert.equal(w.id, 1);
  assert.equal(r.id, 2);
  // 同凭据同名幂等复用
  assert.equal((await api(writerKey, '/pair', { name: '家庭 Codex' })).data.id, 1);
  assert.equal((await api(writerKey, '/pair', { name: '冒名应用' })).status, 409);

  await api(owner, '/admin/apps/' + w.id, { action: 'approve', access: 'post', key: writerKey });
  await api(owner, '/admin/apps/' + r.id, { action: 'approve', access: 'read', key: readerKey });

  // 数据库中不能出现任何明文密钥
  const serialized = JSON.stringify([...db._dump.entries()].map(([k, v]) => [k, [...v.entries()]]));
  assert.ok(!serialized.includes(writerKey));
  assert.ok(!serialized.includes(readerKey));

  // 并发幂等发布只写入一次
  const draft = { title: '跨端记录', content: '🌱'.repeat(121), period: { from: '2026-12-01', to: '2026-12-10' }, idempotency_key: 'day-1' };
  const results = await Promise.all(Array.from({ length: 8 }, () => api(writerKey, '/post', draft)));
  assert.equal(results.filter(x => x.status === 201).length, 1);
  assert.equal(new Set(results.map(x => x.data.id)).size, 1);
  assert.equal((await api(writerKey, '/post', { ...draft, content: '篡改内容' })).status, 409);

  // 追加两条测试区间相交与分页
  await api(writerKey, '/post', { content: '第二条记录', period: { from: '2026-12-05', to: '2026-12-20' } });
  await api(writerKey, '/post', { content: '第三条记录', period: { from: '2026-12-15', to: '2026-12-27' } });

  // 仅读端通过远程 Streamable HTTP MCP 验证
  assert.equal((await api(owner, '/admin/apps/' + w.id, {
    action: 'edit', access: 'post', alias: '航海笔记本', note: '内部备注',
  })).status, 204);
  const detail = (await api(readerKey, '/read?id=1')).data.items[0];
  assert.equal(detail.author, '航海笔记本');
  assert.equal(detail.author_id, w.id);
  assert.ok(!JSON.stringify(detail).includes('内部备注'));
  const mcpClient = await connect(readerKey);
  assert.deepEqual((await mcpClient.listTools()).tools.map(tool => tool.name), ['read']);
  const page1 = (await mcpClient.callTool({
    name: 'read',
    arguments: { view: 'preview', by: 'occurred', from: '2026-12-08', to: '2026-12-16', limit: 1 },
  })).structuredContent;
  assert.equal(page1.items.length, 1);
  assert.equal(page1.items[0].id, 3);
  assert.equal(page1.items[0].author, '航海笔记本');
  const page2 = (await mcpClient.callTool({
    name: 'read',
    arguments: { view: 'preview', by: 'occurred', from: '2026-12-08', to: '2026-12-16', limit: 1, before: page1.next_before },
  })).structuredContent;
  assert.equal(page2.items[0].id, 2);
  const page3 = (await mcpClient.callTool({
    name: 'read',
    arguments: { view: 'preview', by: 'occurred', from: '2026-12-08', to: '2026-12-16', limit: 1, before: page2.next_before },
  })).structuredContent;
  assert.equal(page3.items[0].id, 1);
  assert.equal(page3.items[0].preview, '🌱'.repeat(120));
  assert.equal(page3.items[0].length, 121);
  assert.equal(page3.next_before, null);

  // 看板一次性签发连接凭据，并在轮换后使旧凭据失效
  const issued = (await api(owner, '/admin/apps/' + r.id + '/key', {})).data;
  assert.equal(issued.one_time, true);
  assert.ok(issued.token.startsWith('acx_'));
  assert.equal((await api(issued.token, '/read')).status, 200);

  const rotatedKey = newKey();
  assert.equal((await api(owner, '/admin/apps/' + r.id, { action: 'rotate', key: rotatedKey })).status, 204);
  assert.equal((await api(readerKey, '/read')).status, 401);
  assert.equal((await api(issued.token, '/read')).status, 401);
  assert.equal((await api(rotatedKey, '/read')).status, 200);

  // 撤销应用后历史经历保留、回收站可见可清空
  assert.equal((await api(owner, '/admin/apps/' + w.id, { action: 'revoke' })).status, 204);
  assert.equal((await api(writerKey, '/post', { content: '撤销后写入' })).status, 403);
  assert.equal((await api(owner, '/admin/entries')).data.items.length, 3);
  const trash = (await api(owner, '/admin/trash')).data;
  assert.equal(trash.length, 1);
  assert.equal(trash[0].id, w.id);
  assert.equal((await api(owner, '/admin/trash/clear', { ids: [w.id] })).data.cleared, 1);
  assert.equal((await api(rotatedKey, '/read')).data.items[0].author, '航海笔记本');
  assert.equal((await api(owner, '/admin/trash')).data.length, 0);
  assert.equal((await api(owner, '/admin/sources')).data.length, 1);
});
