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
  assert.deepEqual((await reader.listTools()).tools.map(tool => tool.name), ['read']);
  assert.ok((await reader.callTool({ name: 'post', arguments: { content: '不可写' } })).isError);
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

test('一次性接入码只能兑换一次，暂停取消待接入配置，重置使全部连接失效', async t => {
  const { api, owner } = await start(t);
  const key = newKey();
  const { data: app } = await api(key, '/pair', { name: '资料回顾' });
  const path = '/admin/apps/' + app.id;
  const issue = kind => api(owner, path + '/connect', { kind });
  assert.equal((await issue('invite')).status, 409);
  await api(owner, path, { action: 'approve', access: 'read' });
  assert.equal((await api(key, path + '/connect', { kind: 'key' })).status, 401);
  const invite = (await issue('invite')).data.token;
  assert.equal((await api(invite, '/read')).status, 401);
  const claims = await Promise.all([api(invite, '/connect', {}), api(invite, '/connect', {})]);
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 403]);
  const claimed = claims.find(r => r.status === 200).data.token;
  const direct = (await issue('key')).data.token;
  assert.equal((await api(direct, '/connect', {})).status, 401);
  assert.equal((await api(direct, '/read')).status, 200);
  const pending = (await issue('invite')).data.token;
  const unused = (await issue('key')).data.token;
  await api(owner, path, { action: 'pause' });
  assert.equal((await api(claimed, '/read')).status, 403);
  await api(owner, path, { action: 'resume' });
  assert.equal((await api(pending, '/connect', {})).status, 403);
  assert.equal((await api(unused, '/read')).status, 401);
  for (const credential of [key, claimed, direct]) {
    assert.equal((await api(credential, '/read')).status, 200);
    assert.equal((await api(credential, '/post', { content: '越权' })).status, 403);
  }
  await api(owner, path, { action: 'rotate', key: newKey() });
  for (const credential of [key, claimed, direct]) {
    assert.equal((await api(credential, '/read')).status, 401);
  }
});

test('未兑换的接入码和未使用的手动配置在十分钟后失效', async t => {
  const { api, owner } = await start(t);
  const { data } = await api(newKey(), '/pair', { name: '到期验证' });
  const path = '/admin/apps/' + data.id;
  await api(owner, path, { action: 'approve', access: 'read' });
  const invite = (await api(owner, path + '/connect', { kind: 'invite' })).data.token;
  const token = (await api(owner, path + '/connect', { kind: 'key' })).data.token;
  const later = Date.now() + 600001;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await api(invite, '/connect', {})).status, 403);
  assert.equal((await api(token, '/read')).status, 401);
});
