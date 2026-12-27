import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { newKey, start } from './support.js';
import { manualToml, serverName } from '../web/src/connection.ts';
import { browser } from './oauth-support.js';

async function codex(t, config) {
  const home = mkdtempSync(join(tmpdir(), 'commons-codex-'));
  writeFileSync(join(home, 'config.toml'), 'mcp_oauth_credentials_store = "file"\n' + config, { mode: 0o600 });
  const child = spawn('codex', ['app-server', '--stdio'], {
    cwd: tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: home },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function receive(matches) {
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error('Codex 已退出，未返回 ' + method);
      const message = JSON.parse(value);
      if (matches(message)) return message;
    }
  }
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ method, params, id: ++id }) + '\n');
    const message = await receive(m => m.id === id);
    if (message.error) throw new Error(method + ' failed with ' + message.error.code);
    return message.result;
  }
  const timer = setTimeout(() => child.kill(), 40000);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const closed = once(child, 'close');
      child.stdin.end();
      await closed;
    }
    clearTimeout(timer);
    // Windows 上 App Server 退出后，临时目录的文件句柄可能仍在释放。
    await rm(home, { recursive: true, force: true, maxRetries: 24 });
  });
  await once(child, 'spawn');
  await request('initialize', {
    clientInfo: { name: 'commons_test', version: '1' },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  child.stdin.write('{"method":"initialized","params":{}}\n');
  return { request, receive };
}

// 仅用 Codex 本身的 MCP 客户端。临时配置、临时线程，不发送模型请求。
test('Codex App Server 发现并调用 post / read', { timeout: 45000 }, async t => {
  const { url, owner, api } = await start(t);
  const writer = newKey();
  const source = (await api(writer, '/pair', { name: '外部日报' })).data;
  await api(owner, '/admin/apps/' + source.id, { action: 'approve', access: 'post' });
  const draft = { content: '虚构试航：白帆号靠岸。', idempotency_key: 'daily-1' };
  await api(writer, '/post', draft);
  await api(writer, '/post', draft);
  const token = newKey();
  const { data: app } = await api(token, '/pair', { name: 'Codex 测试' });
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'both' });
  const issued = await api(owner, '/admin/apps/' + app.id + '/key', {});
  const config = manualToml({ ...issued.data, origin: url });
  const { request } = await codex(t, config);
  const { thread } = await request('thread/start', { ephemeral: true, cwd: tmpdir() });
  const scope = { threadId: thread.id, server: serverName(app.id) };
  const status = await request('mcpServerStatus/list', { threadId: thread.id, serverName: scope.server });
  assert.deepEqual(Object.keys(status.data[0]?.tools ?? {}).sort(), ['post', 'read']);
  const call = (tool, args) => request('mcpServer/tool/call', { ...scope, tool, arguments: args });
  const input = await call('read', { author_id: source.id });
  assert.deepEqual(input.structuredContent.items.map(row => row.content), [draft.content]);
  const content = '虚构回顾：白帆号此次航程结束。';
  const receipt = await call('post', { content });
  assert.ok(!receipt.isError);
  const page = await call('read', { query: '白帆号' });
  assert.equal(page.structuredContent.items[0].content, content);
  assert.equal(page.structuredContent.items[0].id, receipt.structuredContent.id);
  assert.equal((await api(owner, '/admin/entries')).data.items[0].author_id, app.id);
});

test('Codex App Server 仅配置 MCP 地址，通过标准动态注册和回调登录', { timeout: 45000 }, async t => {
  const server = await start(t);
  const config = '[mcp_servers.voyage]\nurl = "' + server.url + '/mcp"\n';
  const { request, receive } = await codex(t, config);
  // 选择动态注册，测试期间无须请求互联网上的客户端元数据。
  const login = await request('mcpServer/oauth/login', {
    name: 'voyage', clientRegistration: 'dcr', timeoutSecs: 25,
  });
  const url = new URL(login.authorizationUrl);
  assert.equal(url.origin, server.url);
  const callback = new URL(url.searchParams.get('redirect_uri'));
  assert.ok(callback.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(callback.hostname));
  const page = await browser(server, url);
  const result = await page.complete({ name: '蓝帆笔记', access: 'both' });
  assert.ok(result.has('code'));
  callback.search = result.toString();
  const response = await fetch(callback, { redirect: 'manual' });
  assert.equal(response.status, 200);
  await response.text();
  const done = await receive(m => m.method === 'mcpServer/oauthLogin/completed' && m.params.name === 'voyage');
  assert.equal(done.params.success, true);
  const { thread } = await request('thread/start', { ephemeral: true, cwd: tmpdir() });
  const status = await request('mcpServerStatus/list', { threadId: thread.id, serverName: 'voyage' });
  assert.deepEqual(Object.keys(status.data.find(s => s.name === 'voyage')?.tools ?? {}).sort(), ['post', 'read']);
});
