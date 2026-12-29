import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFirebaseOwnerAuth } from '../src/auth.js';
import { newKey } from './support.js';
import { startCloud } from './cloud-support.js';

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

test('FirestoreStore 仅所有者可删除经历，同步扣减来源计数、清理幂等键且不复用编号', async t => {
  const { api } = await startCloud(t);
  const owner = 'owner-id-token';
  const key = newKey();
  const app = (await api(key, '/pair', { name: '云端试航' })).data;
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'both', key });

  const first = (await api(key, '/post', { title: '第一条', content: '保留内容', idempotency_key: 'f1' })).data;
  const second = (await api(key, '/post', { title: '第二条', content: '待删内容', idempotency_key: 'f2' })).data;
  assert.deepEqual([first.id, second.id], [1, 2]);

  // 非所有者和外部应用无法删除
  assert.equal((await api('stranger-id-token', '/admin/entries/2', undefined, 'DELETE')).status, 403);
  assert.equal((await api(key, '/admin/entries/2', undefined, 'DELETE')).status, 401);
  assert.equal((await api(owner, '/admin/entries/99', undefined, 'DELETE')).status, 404);

  // 删除最新一条并验证计数与幂等键清理
  assert.equal((await api(owner, '/admin/entries/2', undefined, 'DELETE')).status, 204);
  assert.equal((await api(owner, '/admin/entries/2', undefined, 'DELETE')).status, 404);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 1);
  assert.deepEqual((await api(key, '/read')).data.items.map(item => item.id), [1]);

  // 用原幂等键再次写入不会因悬空引用报错，且编号递增为 #3
  const third = (await api(key, '/post', { title: '新第二条', content: '不同内容', idempotency_key: 'f2' })).data;
  assert.equal(third.id, 3);
  assert.equal(third.replayed, false);

  // 删空后来源筛选列表不再列出空来源，新写入继续递增为 #4
  assert.equal((await api(owner, '/admin/entries/1', undefined, 'DELETE')).status, 204);
  assert.equal((await api(owner, '/admin/entries/3', undefined, 'DELETE')).status, 204);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 0);
  assert.deepEqual((await api(owner, '/admin/sources')).data, []);
  assert.equal((await api(key, '/post', { content: '第四条' })).data.id, 4);
});
