import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { errors } from 'oidc-provider';

// 实例的签名材料由服务端保管。重启、换容器或并发冷启动都沿用同一份。
function newKeys() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    jwks: { keys: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256' }] },
    cookie: randomBytes(32).toString('base64url'),
  };
}

export function sqliteOAuth(db, sql) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth (
      id TEXT PRIMARY KEY, data TEXT NOT NULL, uid TEXT, grant_id TEXT,
      expires INTEGER, consumed INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS oauth_by_uid ON oauth(uid);
    CREATE INDEX IF NOT EXISTS oauth_by_grant ON oauth(grant_id);
    CREATE INDEX IF NOT EXISTS oauth_by_expiry ON oauth(expires);
  `);
  return {
    keys() {
      const read = () => sql.get`SELECT data FROM oauth WHERE id='keys'`?.data;
      const saved = read();
      if (saved) return JSON.parse(saved);
      sql.run`INSERT OR IGNORE INTO oauth(id, data) VALUES ('keys', ${JSON.stringify(newKeys())})`;
      return JSON.parse(read());
    },
    get: id => sql.get`SELECT * FROM oauth WHERE id=${id}`,
    byUid: uid => sql.get`SELECT * FROM oauth WHERE uid=${uid}`,
    set(id, { data, uid, grantId, expires }) {
      sql.run`DELETE FROM oauth WHERE expires <= ${Date.now()}`;
      sql.run`INSERT INTO oauth(id, data, uid, grant_id, expires)
        VALUES (${id}, ${data}, ${uid}, ${grantId}, ${expires?.getTime() ?? null})
        ON CONFLICT(id) DO UPDATE SET data=excluded.data, uid=excluded.uid,
          grant_id=excluded.grant_id, expires=excluded.expires`;
    },
    take: (id, time) => sql.run`UPDATE oauth SET consumed=${time}
      WHERE id=${id} AND consumed IS NULL AND expires > ${Date.now()}`.changes,
    delete: id => sql.run`DELETE FROM oauth WHERE id=${id}`,
    revoke: grant => sql.run`DELETE FROM oauth WHERE grant_id=${grant}`,
  };
}

export function firestoreOAuth(db) {
  const col = db.collection('oauth');
  return {
    keys: () => db.runTransaction(async tx => {
      const ref = db.collection('meta').doc('oauthKeys');
      const saved = await tx.get(ref);
      if (saved.exists) return saved.data();
      const keys = newKeys();
      tx.set(ref, keys);
      return keys;
    }),
    get: async id => (await col.doc(id).get()).data(),
    byUid: async uid => (await col.where('uid', '==', uid).limit(1).get()).docs[0]?.data(),
    set: (id, row) => col.doc(id).set(row, { merge: true }),
    take: (id, consumed) => db.runTransaction(async tx => {
      const ref = col.doc(id);
      const row = (await tx.get(ref)).data();
      if (!live(row) || row.consumed) return false;
      tx.update(ref, { consumed });
      return true;
    }),
    delete: id => col.doc(id).delete(),
    revoke: grant => db.runTransaction(async tx => {
      const entries = await tx.get(col.where('grantId', '==', grant));
      for (const doc of entries.docs) tx.delete(doc.ref);
    }),
  };
}

function live(row) {
  if (!row) return false;
  const expiry = row.expires?.toMillis?.() ?? row.expires;
  return expiry == null || Number(expiry) > Date.now();
}

// 共享 oidc-provider 适配器。授权码和不透明令牌只按摘要查找，不能从表中取回。
export function adapterFor(storage, issuer) {
  const key = (type, id) => createHash('sha256').update(JSON.stringify([issuer, type, id])).digest('hex');
  return model => {
    const opaque = ['AuthorizationCode', 'AccessToken', 'RefreshToken'].includes(model);
    const decode = (row, id) => {
      if (!live(row)) return undefined;
      const value = JSON.parse(row.data);
      if (opaque) value.jti = id;
      if (row.consumed) value.consumed = row.consumed;
      return value;
    };
    return {
      async upsert(id, payload, ttl) {
        const data = { ...payload };
        if (opaque) delete data.jti;
        await storage.set(key(model, id), {
          data: JSON.stringify(data),
          uid: model === 'Session' ? key('uid', payload.uid) : null,
          grantId: opaque && payload.grantId ? key('Grant', payload.grantId) : null,
          expires: typeof ttl === 'number' ? new Date(Date.now() + ttl * 1000) : null,
        });
      },
      find: async id => decode(await storage.get(key(model, id)), id),
      findByUid: async uid => decode(await storage.byUid(key('uid', uid))),
      async consume(id) {
        if (!await storage.take(key(model, id), Math.floor(Date.now() / 1000))) {
          throw new errors.InvalidGrant('already used or expired');
        }
      },
      destroy: id => storage.delete(key(model, id)),
      revokeByGrantId: id => storage.revoke(key('Grant', id)),
    };
  };
}
