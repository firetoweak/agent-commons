import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp } from '../src/http.js';
import { Client, StreamableHTTPClientTransport, UnauthorizedError, auth } from '@modelcontextprotocol/client';
import { start, newKey, makeApi } from './support.js';
import { startCloud } from './cloud-support.js';
import { browser, clientAuth, form } from './oauth-support.js';

async function connectWithOAuth(t, server, authProvider, choice) {
  const resource = new URL('/mcp', server.url);
  const client = new Client({ name: 'boat', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  t.after(() => client.close());
  const transport = () => new StreamableHTTPClientTransport(resource, { authProvider });
  const first = transport();
  await assert.rejects(client.connect(first), UnauthorizedError);
  const page = await browser(server, authProvider.authorizationUrl);
  const details = await page.details();
  assert.equal(details.status, 200);
  assert.equal((await details.json()).name, authProvider.clientMetadata.client_name);
  const params = await page.complete(choice);
  assert.equal(params.get('error'), null, params.get('error_description'));
  assert.equal(params.get('state'), authProvider.state());
  assert.equal(params.get('iss'), server.url);
  await first.finishAuth(params);
  await client.connect(transport());
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  return client;
}

for (const [storage, create] of [['SQLite', start], ['Firestore', startCloud]]) {
  test(storage + ' · 官方 MCP 客户端从空配置发现授权并通过浏览器接入', async t => {
    const server = await create(t);
    const provider = clientAuth();
    const client = await connectWithOAuth(t, server, provider, { name: '航海笔记', access: 'both' });
    assert.ok(provider.tokens().refresh_token);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['post', 'read']);
    const write = await client.callTool({ name: 'post', arguments: { content: '白帆归港' } });
    assert.ok(write.structuredContent.id);
    const page = await client.callTool({ name: 'read', arguments: {} });
    assert.equal(page.structuredContent.items[0].author, '航海笔记');
  });
}

test('客户端元数据文档可代替动态注册，不需要预先分配 ID 或密钥', async t => {
  const server = await start(t);
  const clientMetadataUrl = 'https://client.example.invalid/ocean.json';
  const provider = clientAuth({ clientMetadataUrl });
  const local = globalThis.fetch;
  let fetched = 0;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input.url ?? input);
    if (url.href === clientMetadataUrl) {
      assert.equal(options.redirect, 'manual');
      assert.ok(options.dispatcher);
      fetched++;
      return Response.json({ ...provider.clientMetadata, client_id: clientMetadataUrl });
    }
    assert.equal(url.origin, server.url);
    assert.notEqual(url.pathname, '/oauth/register');
    return local(input, options);
  });
  const client = await connectWithOAuth(t, server, provider, { name: '青屿', access: 'post' });
  assert.equal(provider.clientInformation().client_id, clientMetadataUrl);
  assert.ok(fetched > 0);
  assert.match(client.getInstructions(), /权限为仅发布/);
  assert.doesNotMatch(client.getInstructions(), /可用 read/);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['post']);
});

test('未认证返回资源发现地址，附带错误的令牌也可重新发现。云端以实际 HTTPS 主机为准', async t => {
  const { url } = await startCloud(t);
  const issuer = url.replace('http:', 'https:');
  const headers = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'wrong.example.invalid' };
  for (const value of ['', 'Bearer denied']) {
    const response = await fetch(url + '/mcp', { method: 'POST', headers: { ...headers, Authorization: value } });
    assert.equal(response.status, 401);
    const challenge = response.headers.get('www-authenticate');
    assert.ok(challenge.includes('resource_metadata="' + issuer + '/.well-known/oauth-protected-resource/mcp"'));
  }
  for (const tail of ['/mcp', '']) {
    const meta = await (await fetch(url + '/.well-known/oauth-protected-resource' + tail, { headers })).json();
    assert.equal(meta.resource, issuer + '/mcp');
    assert.deepEqual(meta.authorization_servers, [issuer]);
    assert.deepEqual(meta.scopes_supported, ['mcp']);
  }
  const metadata = await (await fetch(url + '/.well-known/oauth-authorization-server', { headers })).json();
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.authorization_endpoint, issuer + '/oauth/authorize');
  assert.equal(metadata.registration_endpoint, issuer + '/oauth/register');
  assert.equal(metadata.token_endpoint, issuer + '/oauth/token');
  assert.ok(metadata.client_id_metadata_document_supported);
  assert.ok(metadata.authorization_response_iss_parameter_supported);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
});

async function begin(server, provider = clientAuth()) {
  const status = await auth(provider, { serverUrl: server.url + '/mcp' });
  assert.equal(status, 'REDIRECT');
  return { provider, page: await browser(server, provider.authorizationUrl) };
}

function refresh(server, provider, refreshToken) {
  return form(server.url + '/oauth/token', {
    grant_type: 'refresh_token',
    client_id: provider.clientInformation().client_id,
    resource: server.url + '/mcp',
    refresh_token: refreshToken,
  });
}

test('授权绑定浏览器和所有者，拒绝后原样带回 state，不创建应用', async t => {
  const server = await startCloud(t);
  const { page, provider } = await begin(server);
  const body = { name: '海图', access: 'read' };
  assert.equal((await page.details('stranger-id-token')).status, 403);
  assert.equal((await page.submit(body, 'stranger-id-token')).status, 403);
  const noCookie = await server.api('owner-id-token', page.path, body);
  assert.equal(noCookie.status, 409);
  const params = await page.complete({ deny: true });
  assert.equal(params.get('error'), 'access_denied');
  assert.equal(params.get('state'), provider.state());
  assert.ok(!params.has('code'));
  assert.equal((await page.submit(body)).status, 409);
  assert.deepEqual((await server.api('owner-id-token', '/admin/apps')).data, []);
});

test('拒绝非回环 HTTP 回调、错误资源、无 PKCE 和授权码重放', async t => {
  const server = await start(t);
  const { provider, page } = await begin(server);
  const bad = await fetch(server.url + '/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...provider.clientMetadata, redirect_uris: ['http://wrong.example.invalid/cb'] }),
  });
  assert.equal(bad.status, 400);
  for (const [key, value] of [['resource', server.url + '/read'], ['code_challenge', null], ['scope', 'offline_access']]) {
    const target = new URL(provider.authorizationUrl);
    if (value) target.searchParams.set(key, value);
    else target.searchParams.delete(key);
    const refused = await fetch(target, { redirect: 'manual' });
    assert.ok(new URL(refused.headers.get('location')).searchParams.has('error'));
  }
  const params = await page.complete({ name: '蓝帆', access: 'both' });
  const token = (overrides = {}) => form(server.url + '/oauth/token', {
    grant_type: 'authorization_code', code: params.get('code'), client_id: provider.clientInformation().client_id,
    redirect_uri: provider.redirectUrl, code_verifier: provider.codeVerifier(), resource: server.url + '/mcp', ...overrides,
  });
  assert.equal((await token({ code_verifier: 'a'.repeat(43) })).status, 400);
  const issued = await token();
  assert.equal(issued.status, 200);
  const access = (await issued.json()).access_token;
  assert.equal((await token()).status, 400);
  assert.equal((await server.api(access, '/mcp', {})).status, 401);
});

for (const [storage, create] of [['SQLite', start], ['Firestore', startCloud]]) {
  test(storage + ' · 刷新轮换、权限调整、暂停和轮换密钥即时生效，旧身份不丢失', async t => {
    const server = await create(t);
    const { api, owner = 'owner-id-token' } = server;
    const legacy = newKey();
    const { id } = (await api(legacy, '/pair', { name: '蓝帆' })).data;
    const manage = (action, data) => api(owner, '/admin/apps/' + id, { action, ...data });
    await manage('approve', { access: 'both' });
    const provider = clientAuth();
    const client = await connectWithOAuth(t, server, provider, { id, access: 'both' });
    const instructions = client.getInstructions();
    assert.ok(instructions.includes('当前应用 #' + id + '，本次连接权限为发布并读取全部经历'));
    assert.match(instructions, /同一位用户.*共享经历/);
    assert.match(instructions, /50000 字符.*暂不支持附件|50000 字符.*当前不支持附件/);
    assert.match(instructions, /view="preview"/);
    assert.match(instructions, /精确字面子串匹配/);
    assert.match(instructions, /author_id.*显示名称/);
    assert.match(instructions, /解除应用接入不会删除/);
    assert.match(instructions, /reply_to/);
    assert.match(instructions, /since_id/);
    assert.match(instructions, /thread_id/);
    const { tools } = await client.listTools();
    assert.ok(tools.every(tool => tool.description.endsWith('当前应用 #' + id + '。')));
    assert.match(tools[0].description, /主帖或跟帖.*reply_to.*50000 字符.*暂不支持附件/);
    assert.match(tools[1].description, /主帖列表.*view="preview".*since_id.*thread_id.*精确字面子串匹配/);
    const first = provider.tokens();
    assert.equal((await api(first.access_token, '/read')).status, 401);
    const result = await refresh(server, provider, first.refresh_token);
    assert.equal(result.status, 200);
    const fresh = await result.json();
    assert.ok(fresh.refresh_token && fresh.refresh_token !== first.refresh_token);
    const renewed = await server.connect(fresh.access_token);
    await renewed.callTool({ name: 'post', arguments: { content: '已离港' } });
    assert.equal((await api(legacy, '/read')).data.items[0].author_id, id);
    await manage('edit', { alias: '新航线', access: 'read', note: '' });
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['read']);
    const history = (await renewed.callTool({ name: 'read', arguments: {} })).structuredContent;
    assert.equal(history.items[0].author, '新航线');
    assert.equal((await api(owner, '/admin/apps')).data.length, 1);
    await manage('pause');
    await assert.rejects(renewed.listTools(), { code: 403 });
    assert.equal((await refresh(server, provider, fresh.refresh_token)).status, 400);
    await manage('resume');
    assert.deepEqual((await renewed.listTools()).tools.map(t => t.name), ['read']);
    const next = newKey();
    await manage('rotate', { key: next });
    assert.equal((await api(fresh.access_token, '/mcp', {})).status, 401);
    assert.equal((await refresh(server, provider, fresh.refresh_token)).status, 400);
    assert.equal((await api(legacy, '/read')).status, 401);
    assert.equal((await api(next, '/read')).data.items[0].author_id, id);

    const again = clientAuth();
    const reader = await connectWithOAuth(t, server, again, { id, access: 'read' });
    assert.deepEqual((await reader.listTools()).tools.map(t => t.name), ['read']);
    await manage('revoke');
    assert.equal((await api(again.tokens().access_token, '/mcp', {})).status, 401);
    assert.equal((await refresh(server, again, again.tokens().refresh_token)).status, 400);
    assert.equal((await api(owner, '/admin/entries')).data.items[0].author_id, id);
    if (server.db) {
      const records = JSON.stringify([...server.db._dump].map(([key, value]) => [key, [...value]]));
      assert.ok(![first.access_token, first.refresh_token, fresh.access_token, fresh.refresh_token].some(v => records.includes(v)));
    }
  });

  test(storage + ' · 并发确认一次只创建一个身份，旧刷新令牌重放使整组令牌失效', async t => {
    const server = await create(t);
    const { page } = await begin(server);
    const results = await Promise.all([1, 2].map(() => page.submit({ name: '帆船', access: 'post' })));
    assert.deepEqual(results.map(v => v.status).sort(), [200, 409]);
    assert.equal((await server.api(server.owner ?? 'owner-id-token', '/admin/apps')).data.length, 1);
    const provider = clientAuth();
    await connectWithOAuth(t, server, provider, { name: '分帆', access: 'both' });
    const original = provider.tokens().refresh_token;
    const issued = await refresh(server, provider, original);
    assert.equal(issued.status, 200);
    const rotated = await issued.json();
    assert.equal((await refresh(server, provider, original)).status, 400);
    assert.equal((await server.api(rotated.access_token, '/mcp', {})).status, 401);
    assert.equal((await refresh(server, provider, rotated.refresh_token)).status, 400);
  });
}

test('云端只为显式允许的网页客户端开放 MCP 和发现端点，管理和审批保持同源', async t => {
  const origin = 'https://boat.example.invalid';
  const { url } = await startCloud(t, { mcpAllowedOrigins: [origin] });
  const preflight = (path, from = origin) => fetch(url + path, {
    method: 'OPTIONS', headers: { Origin: from, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type, mcp-protocol-version, mcp-method' },
  });
  for (const path of ['/mcp', '/oauth/register', '/oauth/token', '/.well-known/oauth-protected-resource/mcp']) {
    const cors = await preflight(path);
    assert.equal(cors.status, 204);
    assert.equal(cors.headers.get('access-control-allow-origin'), origin);
    assert.equal((await preflight(path, 'https://other.example.invalid')).status, 403);
  }
  for (const path of ['/admin/apps', '/consent/example', '/post', '/oauth/authorize']) {
    assert.equal((await preflight(path)).status, 403);
  }
  const auth = await fetch(url + '/mcp', { method: 'POST', headers: { Origin: origin } });
  assert.equal(auth.status, 401);
  assert.match(auth.headers.get('access-control-expose-headers'), /WWW-Authenticate/);
  assert.equal((await fetch(url + '/mcp', { method: 'POST', headers: { Origin: 'null' } })).status, 403);
});

test('SQLite 重启保留授权中的交互、已发凭据和续期能力，换来源不能通用', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'commons-authorization-'));
  const owner = 'owner_fixture';
  let store, app;
  // 保留外层监听端口，重建全部应用对象，避免操作系统把同一端口分配给别的进程。
  const http = createServer((req, res) => app(req, res)).listen(0, '127.0.0.1');
  await once(http, 'listening');
  const port = http.address().port;
  t.after(async () => {
    await new Promise(resolve => http.close(resolve));
    store?.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  function restart() {
    store?.close();
    store = new Store(join(folder, 'fixture.db'));
    app = createApp(store, owner);
  }
  restart();
  const url = 'http://127.0.0.1:' + port;
  const server = { url, owner, api: makeApi(url) };
  const { page, provider } = await begin(server);
  restart();
  const params = await page.complete({ name: '双桅', access: 'read' });
  restart();
  const result = await auth(provider, {
    serverUrl: url + '/mcp', authorizationCode: params.get('code'), iss: params.get('iss'),
  });
  assert.equal(result, 'AUTHORIZED');
  restart();
  const { access_token, refresh_token } = provider.tokens();
  const other = makeApi('http://localhost:' + port);
  assert.equal((await other(access_token, '/mcp', {})).status, 401);
  assert.equal((await server.api(owner, '/admin/apps')).data.length, 1);
  const response = await refresh(server, provider, refresh_token);
  assert.equal(response.status, 200);
  const client = new Client({ name: 'returning', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), { authProvider: provider }));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['read']);
  } finally {
    await client.close();
  }
});

test('授权前应用权限发生变化时阻止沿用，重复提交不创建多余身份', async t => {
  const server = await start(t);
  const { api, owner } = server;
  const key = newKey();
  const { id } = (await api(key, '/pair', { name: '记录员' })).data;
  const path = '/admin/apps/' + id;
  await api(owner, path, { action: 'approve', access: 'post' });
  const { page } = await begin(server);
  await api(owner, path, { action: 'edit', access: 'both', alias: '新名称', note: '' });
  assert.equal((await page.submit({ id, access: 'post' })).status, 409);
  assert.equal((await page.submit({ name: '记录员', access: 'post' })).status, 409);
  assert.equal((await api(owner, '/admin/apps')).data.length, 1);
  assert.equal((await api(key, '/read')).status, 200);
});
