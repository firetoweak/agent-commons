import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createFirebaseOwnerAuth, loadFirebaseConfig } from './auth.js';
import { createApp } from './http.js';

const isCloud = process.env.COMMONS_MODE === 'cloud' || Boolean(process.env.K_SERVICE);

if (isCloud) {
  if (!existsSync(new URL('../web/dist/index.html', import.meta.url))) {
    throw new Error('缺少看板静态资源。请在部署前运行 npm run build 并上传 web/dist/。');
  }
  const { initializeApp } = await import('firebase-admin/app');
  const { getAuth } = await import('firebase-admin/auth');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { FirestoreStore } = await import('./store-firestore.js');

  const firebase = loadFirebaseConfig();
  const adminApp = initializeApp({ projectId: firebase.projectId });
  const db = getFirestore(adminApp, firebase.firestoreDatabaseId);
  const auth = getAuth(adminApp);
  const ownerAuth = createFirebaseOwnerAuth({
    verifyIdToken: token => auth.verifyIdToken(token),
    ownerEmail: process.env.OWNER_EMAIL,
    ownerUid: process.env.OWNER_UID,
    firebase,
  });
  const list = value => value?.split(',').map(v => v.trim()).filter(Boolean);
  const allowedHosts = list(process.env.ALLOWED_HOSTS);
  const mcpAllowedOrigins = list(process.env.MCP_ALLOWED_ORIGINS);
  const store = new FirestoreStore(db);
  const port = Number(process.env.PORT ?? 8080);
  const server = createApp(store, ownerAuth, { mode: 'cloud', allowedHosts, mcpAllowedOrigins }).listen(port, '0.0.0.0', error => {
    if (error) throw error;
    console.log('Agent Commons (cloud) listening on 0.0.0.0:' + server.address().port);
  });
} else {
  if (process.argv.includes('--build-local')) {
    const { build } = await import('vite');
    await build({ root: 'web' });
  }
  const { Store } = await import('./store.js');
  const port = Number(process.env.PORT ?? 4317);
  mkdirSync('.local', { recursive: true, mode: 0o700 });
  const keyFile = '.local/owner.key';
  if (!existsSync(keyFile)) {
    writeFileSync(keyFile, 'owner_' + randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
  }
  const key = readFileSync(keyFile, 'utf8').trim();
  if (!/^owner_[\w-]{43}$/.test(key)) throw new Error('管理密钥格式有误，请检查 ' + keyFile);
  const store = new Store('.local/commons.db');
  const server = createApp(store, key).listen(port, '127.0.0.1', error => {
    if (error) throw error;
    console.log('Agent Commons  http://127.0.0.1:' + server.address().port);
    console.log('本机管理密钥保存在 ' + keyFile + '，请勿发给接入应用。');
  });
}
