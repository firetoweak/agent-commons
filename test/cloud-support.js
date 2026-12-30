import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirebaseOwnerAuth } from '../src/auth.js';
import { createApp } from '../src/http.js';
import { FirestoreStore } from '../src/store-firestore.js';
import { makeApi } from './support.js';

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
            if (v == null) return false;
            if (op === '<') return v < value;
            if (op === '<=') return v <= value;
            if (op === '>') return v > value;
            if (op === '>=') return v >= value;
            throw new Error('Unsupported op: ' + op);
          });
        }
        if (order) {
          rows = rows.filter(r => r._raw[order.field] !== undefined);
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

export async function startCloud(t, options = {}) {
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
  const server = createApp(store, ownerAuth, { mode: 'cloud', ...options }).listen(0, '127.0.0.1');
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
