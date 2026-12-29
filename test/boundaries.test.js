import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeApi, newKey, start } from './support.js';

test('MCP 标题规则不依赖 Unicode 属性转义，保留 C0、DEL、C1 限制', async t => {
  const { api, owner, connect } = await start(t);
  const key = newKey();
  const { id } = (await api(key, '/pair', { name: '边界检查' })).data;
  await api(owner, '/admin/apps/' + id, { action: 'approve', access: 'post' });
  const client = await connect(key);
  const [tool] = (await client.listTools()).tools;
  const { pattern } = tool.inputSchema.properties.title;
  assert.doesNotMatch(pattern, /\\[pP]\{/);
  const title = new RegExp(pattern, 'u');
  assert.ok(title.test('阅读笔记 📚'));
  for (const value of [0, 31, 127, 128, 133, 159]) {
    assert.equal(title.test('甲' + String.fromCharCode(value) + '乙'), false);
  }
});

test('同名应用互不继承权限，暂停、恢复和解除均由所有者控制', async t => {
  const { api, owner, connect } = await start(t);
  const first = newKey();
  const second = newKey();
  const name = '白帆号';
  const a = (await api(first, '/pair', { name })).data;
  const b = (await api(second, '/pair', { name })).data;
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.code, b.code);
  const path = '/admin/apps/' + a.id;
  const approval = { action: 'approve', access: 'read' };
  assert.equal((await api(first, path, approval)).status, 401);
  assert.equal((await api(owner, path, approval)).status, 204);
  assert.equal((await api(second, '/read')).status, 403);
  assert.equal((await api(first, '/post', { content: '未授权写入' })).status, 403);
  const view = () => api(owner, path + '/key', {});
  assert.equal((await api(first, path + '/key', {})).status, 401);
  const extra = (await view()).data.token;
  assert.ok(extra && extra !== first && (await view()).data.token === extra);
  assert.equal((await api(extra, '/read')).status, 200);
  const reader = await connect(first);
  assert.match(reader.getInstructions(), /权限为仅读取全部经历/);
  assert.doesNotMatch(reader.getInstructions(), /可用 post/);
  assert.deepEqual((await reader.listTools()).tools.map(tool => tool.name), ['read']);
  await assert.rejects(reader.callTool({ name: 'post', arguments: { content: '不可写' } }), { code: -32602 });
  await api(owner, path, { action: 'pause' });
  assert.equal((await api(extra, '/read')).status, 403);
  await assert.rejects(reader.listTools(), { code: 403 });
  assert.equal((await api(owner, path, { action: 'resume' })).status, 204);
  assert.deepEqual((await reader.callTool({ name: 'read', arguments: {} })).structuredContent.items, []);
  await api(owner, path, { action: 'revoke' });
  assert.equal((await api(owner, path, { action: 'resume' })).status, 409);
  assert.equal((await api(owner, path, approval)).status, 409);
  assert.equal((await api(first, '/read')).status, 403);
  assert.equal((await view()).status, 409);
  assert.equal((await api(extra, '/read')).status, 401);
});

test('并发重试只写一次，同键不同内容明确冲突，另一应用可用相同的键', async t => {
  const { api, owner } = await start(t);
  const keys = [newKey(), newKey()];
  for (const key of keys) {
    const { data } = await api(key, '/pair', { name: '日志' });
    await api(owner, '/admin/apps/' + data.id, { action: 'approve', access: 'both' });
  }
  const draft = { content: '潮位上升 5%。', idempotency_key: 'noon' };
  const results = await Promise.all(Array.from({ length: 8 }, () => api(keys[0], '/post', draft)));
  assert.equal(results.filter(result => result.status === 201).length, 1);
  assert.equal(new Set(results.map(result => result.data.id)).size, 1);
  assert.equal((await api(keys[0], '/post', { ...draft, content: '风力减弱' })).status, 409);
  assert.equal((await api(keys[1], '/post', draft)).status, 201);
  await api(keys[0], '/post', { content: '风力减弱' });
  const rows = (await api(keys[0], '/read?query=%25')).data.items;
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].author_id, rows[1].author_id);
});

test('日期按闭区间相交，翻页期间新写入不会挤掉剩余记录', async t => {
  const { api, owner } = await start(t);
  const token = newKey();
  const { data } = await api(token, '/pair', { name: '测量日志' });
  await api(owner, '/admin/apps/' + data.id, { action: 'approve', access: 'both' });
  for (const day of ['01', '02', '03']) {
    const period = { from: '2022-01-' + day, to: '2022-02-' + day };
    await api(token, '/post', { content: day, period });
  }
  const route = '/read?by=occurred&from=2022-02-02&to=2022-02-02&limit=1';
  const page = (await api(token, route)).data;
  assert.equal(page.items[0].content, '03');
  await api(token, '/post', { content: '后来补录', period: { from: '2022-01-31', to: '2022-02-02' } });
  const next = (await api(token, route + '&before=' + page.next_before)).data;
  assert.equal(next.items[0].content, '02');
  assert.equal(next.next_before, null);
});

test('仅正文的表单可发布，空正文、伪造来源、无效日期和越权请求不写入', async t => {
  const { api, owner, url } = await start(t);
  const key = newKey();
  const { data: app } = await api(key, '/pair', { name: '港口' });
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'post' });
  const response = await fetch(url + '/post', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key },
    body: new URLSearchParams({ content: '晴' }),
  });
  assert.equal(response.status, 201);
  for (const body of [{ content: ' ' }, { content: '晴', author_id: 123 },
    { content: '晴', period: { from: '2022-02-29', to: '2022-03-02' } },
    { content: '晴', period: { from: '2022-03-01', to: '2022-02-11' } }]) {
    assert.equal((await api(key, '/post', body)).status, 400);
  }
  assert.equal((await api(owner, '/post', { content: '模拟应用' })).status, 401);
  assert.equal((await api(key, '/admin/entries')).status, 401);
  assert.equal((await fetch(url + '/admin/apps')).status, 401);
  assert.equal((await fetch(url + '/admin/apps', {
    headers: { Origin: 'https://example.org', Authorization: 'Bearer ' + owner },
  })).status, 403);
  const rows = (await api(owner, '/admin/entries')).data.items;
  assert.deepEqual(rows.map(item => item.content), ['晴']);
});

test('重启后配对、幂等键、撤销和来源保留', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'commons-store-'));
  t.after(() => rm(directory, { recursive: true, maxRetries: 5 }));
  async function boot(step) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url))], {
      cwd: directory, env: { ...process.env, PORT: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    });
    step.after(async () => {
      if (child.exitCode !== null) return;
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    });
    const lines = createInterface({ input: child.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    const url = value?.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(url, '启动失败');
    const owner = await readFile(join(directory, '.local', 'owner.key'), 'utf8');
    return { api: makeApi(url), owner };
  }
  const key = newKey();
  const draft = { content: '白帆号返航', idempotency_key: 'home' };
  const details = { name: '日报' };
  let id;
  await t.test('首次写入', async step => {
    const { api, owner } = await boot(step);
    id = (await api(key, '/pair', details)).data.id;
    await api(owner, '/admin/apps/' + id, { action: 'approve', access: 'post', key });
    assert.equal((await api(key, '/post', draft)).status, 201);
  });
  await t.test('沿用凭据并解除', async step => {
    const { api, owner } = await boot(step);
    assert.ok(!(await readFile(join(directory, '.local', 'commons.db'))).includes(key));
    assert.ok((await api(owner, '/admin/apps/' + id + '/key', {})).data.token === key);
    assert.equal((await api(key, '/pair', details)).data.id, id);
    assert.equal((await api(key, '/post', draft)).data.replayed, true);
    await api(owner, '/admin/apps/' + id, { action: 'revoke' });
  });
  await t.test('旧凭据不再生效', async step => {
    const { api, owner } = await boot(step);
    assert.equal((await api(key, '/post', draft)).status, 403);
    const entries = (await api(owner, '/admin/entries')).data.items;
    assert.deepEqual(entries.map(item => item.author_id), [id]);
  });
});

test('预览按 Unicode 字符截断，按 ID 读取原文，应用换钥后不改变历史身份', async t => {
  const { api, owner, connect } = await start(t);
  const key = newKey();
  const { data: app } = await api(key, '/pair', { name: '笔记' });
  const path = '/admin/apps/' + app.id;
  await api(owner, path, { action: 'approve', access: 'both' });
  const draft = { title: 'Project C', content: '🌱'.repeat(121), idempotency_key: '1' };
  const sent = await api(key, '/post', draft);
  assert.equal(sent.status, 201);
  assert.equal((await api(key, '/post', { ...draft, title: '改标题' })).status, 409);
  const client = await connect(key);
  const page = await client.callTool({ name: 'read', arguments: { view: 'preview', query: 'Project' } });
  const [item] = page.structuredContent.items;
  assert.equal(item.preview, '🌱'.repeat(120));
  assert.equal(item.length, 121);
  assert.ok(!('content' in item));
  const next = newKey();
  await api(owner, path, { action: 'pause' });
  assert.equal((await api(owner, path, { action: 'rotate', key: next })).status, 204);
  assert.equal((await api(next, '/read')).status, 403);
  await api(owner, path, { action: 'resume' });
  assert.equal((await api(key, '/read')).status, 401);
  const detail = (await api(next, '/read?id=' + item.id)).data.items[0];
  assert.equal(detail.author_id, app.id);
  assert.equal(detail.content, draft.content);
  assert.equal((await api(next, '/post', draft)).data.replayed, true);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 1);
});

test('长期配置可延迟首次使用并反复复制，重置后旧连接失效', async t => {
  const { api, owner } = await start(t);
  const key = newKey();
  const { data: app } = await api(key, '/pair', { name: '资料回顾' });
  const path = '/admin/apps/' + app.id;
  const view = () => api(owner, path + '/key', {});
  assert.equal((await view()).status, 409);
  await api(owner, path, { action: 'approve', access: 'read' });
  const token = (await view()).data.token;
  const later = Date.now() + 30 * 86400000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await api(token, '/read')).status, 200);
  assert.ok((await view()).data.token === token);
  assert.equal((await api(token, '/post', { content: '越权' })).status, 403);
  const rotated = newKey();
  await api(owner, path, { action: 'rotate', key: rotated });
  assert.ok((await view()).data.token === rotated);
  for (const credential of [key, token]) {
    assert.equal((await api(credential, '/read')).status, 401);
  }
});

test('仅所有者可删除经历，删除后来源计数更新且记录编号不复用', async t => {
  const { api, owner, url } = await start(t);
  const key = newKey();
  const { data: app } = await api(key, '/pair', { name: '试航笔记' });
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'both' });
  const first = (await api(key, '/post', { title: '草稿一', content: '测试内容一', idempotency_key: 'k1' })).data;
  const second = (await api(key, '/post', { title: '草稿二', content: '测试内容二', idempotency_key: 'k2' })).data;
  assert.deepEqual([first.id, second.id], [1, 2]);

  // 未登录、外部应用、非法 ID 和跨源浏览器请求均不得删除
  assert.equal((await fetch(url + '/admin/entries/2', { method: 'DELETE' })).status, 401);
  assert.equal((await api(key, '/admin/entries/2', undefined, 'DELETE')).status, 401);
  assert.equal((await fetch(url + '/admin/entries/2', {
    method: 'DELETE', headers: { Origin: 'https://evil.example', Authorization: 'Bearer ' + owner },
  })).status, 403);
  assert.equal((await api(owner, '/admin/entries/0', undefined, 'DELETE')).status, 400);
  assert.equal((await api(owner, '/admin/entries/999', undefined, 'DELETE')).status, 404);

  // 删除最新一条后不可重复删除，新发记录编号递增不复用 #2，且旧幂等键不会报错
  assert.equal((await api(owner, '/admin/entries/2', undefined, 'DELETE')).status, 204);
  assert.equal((await api(owner, '/admin/entries/2', undefined, 'DELETE')).status, 404);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 1);
  assert.deepEqual((await api(key, '/read')).data.items.map(item => item.id), [1]);

  const third = (await api(key, '/post', { title: '重发二', content: '新内容', idempotency_key: 'k2' })).data;
  assert.equal(third.id, 3);
  assert.equal(third.replayed, false);

  // 删空该来源的全部记录后，来源筛选列表不再出现空来源
  assert.equal((await api(owner, '/admin/entries/1', undefined, 'DELETE')).status, 204);
  assert.equal((await api(owner, '/admin/entries/3', undefined, 'DELETE')).status, 204);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 0);
  assert.deepEqual((await api(owner, '/admin/sources')).data, []);

  // 下一次写入继续递增，即使所有记录已清空
  const fourth = (await api(key, '/post', { content: '重新开始' })).data;
  assert.equal(fourth.id, 4);
});
