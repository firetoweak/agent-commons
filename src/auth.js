import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Problem } from './contracts.js';

export const isAppToken = token => /^acx?_[\w-]{43}$/.test(token);

export function createLocalOwnerAuth(ownerKey) {
  const expected = Buffer.from('Bearer ' + ownerKey);
  return {
    mode: 'local',
    publicConfig: { mode: 'local', oneTimeKeys: false },
    async verify(req) {
      const provided = Buffer.from(req.get('authorization') ?? '');
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        throw new Problem(401, '需要正确的管理密钥。');
      }
      return { ownerKey };
    },
  };
}

export function createFirebaseOwnerAuth({ verifyIdToken, ownerEmail, ownerUid, firebase }) {
  const normalizedEmail = ownerEmail?.trim().toLowerCase() || null;
  const normalizedUid = ownerUid?.trim() || null;
  if (!normalizedEmail && !normalizedUid) {
    throw new Error('云端模式必须通过 OWNER_EMAIL 或 OWNER_UID 预先指定唯一所有者。');
  }
  return {
    mode: 'firebase',
    publicConfig: {
      mode: 'firebase',
      oneTimeKeys: true,
      firebase: {
        apiKey: firebase.apiKey,
        authDomain: firebase.authDomain,
        projectId: firebase.projectId,
        appId: firebase.appId,
      },
    },
    async verify(req) {
      const match = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '');
      if (!match) throw new Problem(401, '请先使用所有者 Google 账号登录。');
      let decoded;
      try {
        decoded = await verifyIdToken(match[1]);
      } catch (error) {
        console.error('Owner ID token verification failed:', error?.code || error?.message || error);
        throw new Problem(401, '登录状态已失效，请重新登录。');
      }
      const uidMatch = !normalizedUid || decoded.uid === normalizedUid;
      const emailMatch = !normalizedEmail || (
        decoded.email_verified === true && decoded.email?.toLowerCase() === normalizedEmail
      );
      if (!uidMatch || !emailMatch) {
        throw new Problem(403, '此 Google 账号不是本实例的所有者，无法访问看板。');
      }
      return { uid: decoded.uid, email: decoded.email ?? null };
    },
  };
}

export function loadFirebaseConfig(configPath = 'firebase-applet-config.json') {
  let fileConfig = {};
  if (existsSync(configPath)) {
    fileConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  }
  const config = {
    apiKey: process.env.FIREBASE_API_KEY || fileConfig.apiKey || '',
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || fileConfig.authDomain || '',
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || fileConfig.projectId || '',
    appId: process.env.FIREBASE_APP_ID || fileConfig.appId || '',
    firestoreDatabaseId: process.env.FIRESTORE_DATABASE_ID || fileConfig.firestoreDatabaseId || '',
  };
  for (const field of ['apiKey', 'authDomain', 'projectId', 'appId', 'firestoreDatabaseId']) {
    if (!config[field]) {
      throw new Error('缺少云端 Firebase 配置项：' + field);
    }
  }
  return config;
}
