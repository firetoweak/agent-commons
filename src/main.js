import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createApp } from './http.js';
import { Store } from './store.js';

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
