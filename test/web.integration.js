import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { clientAuth } from './oauth-support.js';
import { chromium } from 'playwright-core';
import { start, newKey } from './support.js';
import { startCloud } from './cloud-support.js';

async function openPage(t) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
  });
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole('button', { name, exact: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return { page, button };
}

test('审批重试后分别复制说明和令牌，手机端可解除接入', async t => {
  const { url, api, owner, connect } = await start(t);
  const { page, button } = await openPage(t);
  await page.goto(url);
  await page.locator('#keyFile').setInputFiles({
    name: 'owner.key', mimeType: 'text/plain', buffer: Buffer.from(owner),
  });
  await page.locator('#appNav').click();
  await button('复制 MCP 地址').click();
  assert.equal(await page.evaluate(() => window.copied), url + '/mcp');
  await button('复制给智能体').click();
  assert.match(await page.evaluate(() => window.copied), /OAuth/);
  assert.equal((await api(owner, '/admin/apps')).data.length, 0);
  await page.locator('#create').click();
  await page.getByLabel('应用名称').fill('试航日志');
  // 服务端已完成授权，但首次响应未能到达浏览器。
  await page.route('**/admin/apps/*', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 204);
    await route.abort();
  }, { times: 1 });
  await button('授权接入').click();
  await page.locator('#panelError').waitFor();
  await button('授权接入').click();
  const manual = page.locator('#setupPreview summary');
  await manual.waitFor();
  assert.ok(await page.locator('#panel').isHidden());
  await manual.click();
  assert.equal(await page.locator('#profile').getByText(/acx?_[\w-]{43}/).count(), 0);
  assert.equal(await page.locator('#configText').inputValue(), '');
  await page.reload();
  await manual.click();
  await button('复制连接令牌').click();
  await page.waitForFunction(() => !!window.copied);
  const key = await page.evaluate(() => window.copied);
  assert.ok(/^ac_[\w-]{43}$/.test(key));
  assert.equal((await api(owner, '/admin/apps')).data.length, 1);
  assert.equal((await api(key, '/read')).status, 403);
  assert.equal((await api(owner, '/admin/entries')).data.items.length, 0);
  const content = '## 航海日志\n\n' + '白帆号。'.repeat(2000) + '\n\n<img src=x>';
  assert.equal((await api(key, '/post', { title: '春季航线回顾', content })).status, 201);
  await page.locator('#entryNav').click();
  await page.getByRole('link', { name: '春季航线回顾' }).click();
  await page.locator('#body h2').waitFor();
  assert.equal(await page.locator('#body img').count(), 0);
  await button('原文').click();
  assert.equal(await page.locator('#body pre').textContent(), content);
  await page.locator('#appNav').click();

  for (let i = 1; i <= 3; i++) await api(newKey(), '/pair', { name: '申请 ' + i });
  await page.setViewportSize({ width: 375, height: 812 });
  await button('刷新').click();
  await button('申请 3').waitFor();
  await page.locator('#apps a').filter({ hasText: '试航日志' }).click();
  const copy = async name => {
    await page.evaluate(() => { window.copied = ''; });
    await button(name).click();
    await page.waitForFunction(() => !!window.copied);
    const value = await page.evaluate(() => window.copied);
    assert.ok(value && !value.includes(owner));
    return value;
  };
  const guide = await copy('复制给智能体');
  assert.ok(!guide.includes(key) && !/acx?_[\w-]{43}/.test(guide));
  assert.ok(guide.includes(url + '/mcp') && guide.includes('tools/list') && !guide.includes('/connect'));
  assert.ok(await copy('复制给智能体') === guide);
  await manual.click();
  assert.ok(await copy('复制连接令牌') === key);
  assert.ok(await copy('复制请求头值') === 'Bearer ' + key);
  const client = await connect(key);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['post']);
  const preview = async name => {
    await page.evaluate(() => { window.copied = '原内容'; });
    await button(name).click();
    const inline = page.locator('#setupPreview #configPreview');
    await inline.locator('label').filter({ hasText: name.slice(3) }).waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);
    const text = await inline.locator('textarea').inputValue();
    assert.ok(await page.evaluate(() => window.copied) === '原内容');
    assert.ok(await copy('复制') === text);
    return text;
  };
  const generic = await preview('查看通用 MCP 配置');
  assert.ok(generic.includes(url + '/mcp') && generic.includes('Authorization: Bearer ' + key));
  assert.ok(!/Codex|Konden|mcp_servers/.test(generic));
  const mcp = await preview('查看 MCP 示例（TOML）');
  assert.ok(guide.includes('试航日志') && guide.includes('#1') && !/Codex|config\.toml|mcp_servers/.test(guide));
  assert.ok(mcp.includes('[mcp_servers.commons_1]') && mcp.includes('Bearer ' + key));
  const post = await preview('查看 HTTP 调用代码');
  assert.ok(post.includes('/post') && !post.includes('/read'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByLabel('显示名称').fill('航线日报');
  await page.evaluate(() => { window.copied = ''; });
  await button('复制给智能体').click();
  await page.locator('#notice').filter({ hasText: '请先保存更改' }).waitFor();
  assert.ok(await page.evaluate(() => window.copied === ''));
  await page.locator('#settings textarea').fill('私人备注');
  await page.locator('#settings select').selectOption('read');
  await button('保存更改').click();
  await page.locator('#profileName').filter({hasText:'航线日报'}).waitFor();
  const renamed = await copy('复制给智能体');
  assert.ok(renamed.includes('航线日报') && renamed.includes('读取全部经历'));
  assert.ok(!/私人备注|试航日志|post（/.test(renamed) && !renamed.includes(key));
  await page.locator('#setupPreview summary').click();
  const read = await preview('查看 HTTP 调用代码');
  assert.ok(read.includes('/read') && !read.includes('/post'));
  assert.equal((await api(key, '/read')).data.items[0].author, '航线日报');
  page.once('dialog', dialog => dialog.accept());
  const oldUrl = page.url();
  await button('解除接入').click();
  await page.waitForURL(url + '/#apps');
  await page.locator('#connections').waitFor();
  assert.equal(await page.locator('#apps tr').filter({ hasText: '航线日报' }).count(), 0);
  assert.equal((await api(owner, '/admin/apps')).data.length, 3);
  assert.equal((await api(key, '/read')).status, 403);
  await assert.rejects(client.listTools());
  await page.goto(oldUrl);
  await page.waitForURL(url + '/#apps');
  await page.locator('#trashNav').click();
  await page.locator('#archives').getByText('已解除').waitFor();
  assert.equal(await page.locator('#archives tbody tr').count(), 1);
  await button('查看投递记录（1）').click();
  await button('筛选').click();
  assert.equal(await page.locator('select[name=author_id]').inputValue(), '1');
  await button('查找').click();
  await page.getByRole('link', { name: '春季航线回顾' }).waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 1);
  await api(owner, '/admin/apps/2', { action: 'revoke' });
  await page.locator('#trashNav').click();
  const rejected = page.locator('#archives tr').filter({ hasText: '已拒绝' });
  await rejected.getByText('清除', { exact: true }).click();
  await button('确认清除').click();
  await rejected.waitFor({ state: 'detached' });
  await button('清空回收站').click();
  await button('取消').click();
  assert.equal(await page.locator('#archives tbody tr').count(), 1);
  await button('清空回收站').click();
  await button('确认清空').click();
  await page.getByText('回收站为空').waitFor();
  await page.reload();
  await page.getByText('回收站为空').waitFor();
  assert.ok(await button('清空回收站').isDisabled());
  assert.equal((await api(key, '/read')).status, 403);
  assert.equal((await api(owner, '/admin/entries?author_id=1')).data.items.length, 1);
  assert.equal((await api(owner, '/admin/sources')).data[0].id, 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('来源按需读取，条件切换不串页，详情返回保留翻页，清除后不残留旧条件', async t => {
  const { url, api, owner } = await start(t);
  const { page, button } = await openPage(t);
  const key = newKey();
  const { data } = await api(key, '/pair', { name: '青屿日志' });
  await api(owner, '/admin/apps/' + data.id, { action: 'approve', access: 'post' });
  for (let i = 1; i <= 21; i++) await api(key, '/post', {
    title: '记录 ' + i,
    content: '[来源](https://example.org) [本机](/admin/apps) ![图片](https://example.org/img.png)',
    period: { from: '2020-04-30', to: '2020-05-01' },
  });

  const requests = [];
  page.on('request', r => requests.push(new URL(r.url()).pathname));
  await page.goto(url);
  await page.locator('#ownerKey').fill(owner);
  await button('打开看板').click();
  await button('加载更多记录').click();
  const first = page.getByRole('link', { name: '记录 1', exact: true });
  await first.click();
  const link = page.locator('#body a');
  await link.first().waitFor();
  assert.equal(await page.locator('#body a[href^="/"]').count(), 0);
  assert.equal(await link.filter({ hasText: '来源' }).getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await page.locator('#body img').count(), 0);
  await button('返回经历列表').click();
  await first.waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 21);
  assert.equal(requests.filter(p => p === '/admin/entries').length, 3);
  assert.ok(!requests.includes('/admin/sources'));
  await button('筛选').click();
  await page.locator('select[name=author_id]').selectOption({ label: '青屿日志 · #1' });
  await page.locator('select[name=by]').selectOption('occurred');
  await page.locator('input[name=from]').fill('2020-05-01');
  await button('筛选').click();
  await button('筛选').click();
  const search = page.getByLabel('搜索标题或正文');
  const held = Promise.withResolvers();
  const intercepted = page.waitForRequest('**/admin/entries?**');
  await page.route('**/admin/entries?**', async route => {
    await held.promise;
    await route.fulfill({ json: { items: [], next_before: null } });
  }, { times: 1 });
  await search.fill('慢查询');
  await button('查找').click();
  await intercepted;
  await search.fill('记录 21');
  await button('查找').click();
  await page.getByText('记录 21', { exact: true }).waitFor();
  held.resolve();
  await page.locator('#summary').filter({ hasText: '来源 #1' }).waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 1);
  assert.equal(requests.filter(p => p === '/admin/sources').length, 1);
  await button('清除筛选').click();
  await button('加载更多记录').waitFor();
  assert.equal(await search.inputValue(), '');
  await button('筛选').click();
  assert.equal(await page.locator('select[name=author_id]').inputValue(), '');
  assert.equal(await page.locator('select[name=by]').inputValue(), 'published');
  assert.equal(await page.locator('input[name=from]').inputValue(), '');
  await button('锁定看板').click();
  await button('打开看板').waitFor();
  assert.equal(await page.locator('#board').count(), 0);
  assert.ok(await page.evaluate(() => !sessionStorage.getItem('owner')));
});

test('登录配置出错不降级到本机密钥入口', async t => {
  const { url } = await start(t);
  const { page, button } = await openPage(t);
  await page.route('**/auth-config.json', route => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto(url);
  await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('#ownerKey').count(), 0);
  await button('重新连接').click();
  await button('打开看板').waitFor();
});

async function mockFirebase(page) {
  // 只在本机模拟 Firebase 浏览器边界，不向外部提供账号或发请求。
  await page.route('https://**/*', route => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (!['firebase-app.js', 'firebase-auth.js'].includes(name)) return route.abort();
    return route.fulfill({
      contentType: 'application/javascript',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: name === 'firebase-app.js' ? 'export const initializeApp = config => config;' : `
        export function getAuth() { return {}; }
        export class GoogleAuthProvider { setCustomParameters() {} }
        let change, count = 0;
        export function onAuthStateChanged(auth, listener) {
          change = listener;
          change(null);
          return () => {};
        }
        export async function signInWithPopup() {
          const token = ++count === 1 ? 'stranger-id-token' : 'owner-id-token';
          change({ email: 'captain-of-a-long-voyage@example.com', getIdToken: async () => token });
        }
        export async function signOut() { change(null); }
      `,
    });
  });
}

test('云端登录和审批隔离，按需签发，改名不补发，退出后清理配置', { timeout: 30000 }, async t => {
  const { url, api } = await startCloud(t);
  const { page, button } = await openPage(t);
  const appKey = newKey();
  const app = (await api(appKey, '/pair', { name: '试航笔记' })).data;
  const host = url.replace('127.0.0.1', 'localhost');
  await mockFirebase(page);
  let issued = 0;
  page.on('request', req => { if (req.url().endsWith('/key')) issued++; });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(host + '/#apps');
  const login = button('使用 Google 账号登录');
  await login.click();
  await page.getByRole('alert').filter({ hasText: '不是本实例的所有者' }).waitFor();
  assert.equal(await page.locator('#board').count(), 0);
  await login.click();
  await button('审批').click();
  await page.getByText('核对码', { exact: false }).filter({ hasText: app.code }).last().waitFor();
  await page.locator('#grant select').selectOption('both');
  await button('批准接入').click();
  const guideButton = button('复制给智能体');
  const tokenButton = button('复制连接令牌');
  await guideButton.waitFor();
  assert.equal(issued, 0);
  const copy = async target => {
    await page.evaluate(() => { window.copied = ''; });
    await target.click();
    await page.waitForFunction(() => !!window.copied);
    return page.evaluate(() => window.copied);
  };
  const guide = await copy(guideButton);
  assert.ok(guide.includes('试航笔记') && guide.includes('发布并读取全部经历'));
  assert.ok(!/acx?_[\w-]{43}/.test(guide));
  assert.equal(issued, 0);
  await page.evaluate(() => { window.copied = ''; });
  // 签发已完成但响应尚未到达，此时切换页面不能写剪贴板，返回也不能再签一把。
  const release = Promise.withResolvers();
  const sent = page.waitForRequest('**/admin/apps/*/key');
  await page.route('**/admin/apps/*/key', async route => {
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const manual = page.locator('#setupPreview summary');
  await manual.click();
  await tokenButton.click();
  await sent;
  await page.getByText('返回接入管理').click();
  await page.locator('#apps a').filter({ hasText: '试航笔记' }).click();
  await manual.click();
  await tokenButton.waitFor();
  assert.ok(await page.evaluate(() => !window.copied));
  const pendingToken = copy(tokenButton);
  await page.waitForFunction(() => document.querySelector('#copyToken')?.disabled);
  release.resolve();
  const issuedKey = await pendingToken;
  assert.ok(/^acx?_[\w-]{43}$/.test(issuedKey));
  assert.equal((await api(issuedKey, '/read')).status, 200);
  await page.getByLabel('显示名称').fill('青屿笔记');
  await button('保存更改').click();
  await page.locator('#profileName').filter({ hasText: '青屿笔记' }).waitFor();
  const renamed = await copy(guideButton);
  assert.ok(renamed.includes('青屿笔记') && !renamed.includes(issuedKey));
  await manual.click();
  assert.ok(await copy(tokenButton) === issuedKey);
  assert.equal(issued, 1);
  await button('暂停接入').click();
  await button('恢复接入').waitFor();
  await manual.click();
  assert.ok(await guideButton.isDisabled() && await tokenButton.isDisabled());
  await button('恢复接入').click();
  await button('暂停接入').waitFor();
  let rotationPrompt;
  page.once('dialog', dialog => { rotationPrompt = dialog.message(); return dialog.accept(); });
  await button('轮换密钥').click();
  assert.match(rotationPrompt, /OAuth.*重新授权/);
  assert.doesNotMatch(rotationPrompt, /给智能体/);
  await page.getByText(/密钥已轮换/).waitFor();
  await manual.click();
  const next = await copy(tokenButton);
  assert.ok(next !== issuedKey);
  assert.equal((await api(issuedKey, '/read')).status, 401);
  assert.equal((await api(next, '/read')).status, 200);
  assert.equal(issued, 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button('退出登录').click();
  await login.waitFor();
  assert.equal(await page.locator('#board').count(), 0);
  await login.click();
  await copy(guideButton);
  assert.equal(issued, 1);
  await manual.click();
  await copy(tokenButton);
  assert.equal(issued, 2);
});

test('剪贴板不可用时说明可手选，显示令牌须另行确认，折叠后清除预览', async t => {
  const { url, owner, api } = await start(t);
  const key = newKey();
  const app = (await api(key, '/pair', { name: '虚构航线' })).data;
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'both' });
  const { page, button } = await openPage(t);
  await page.goto(url + '/#apps/' + app.id);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('blocked'); }; });
  await page.locator('#keyFile').setInputFiles({
    name: 'owner.key', mimeType: 'text/plain', buffer: Buffer.from(owner),
  });
  await button('复制给智能体').click();
  const guide = await page.locator('#copyText').inputValue();
  await page.locator('#setupPreview summary').click();
  const preview = page.locator('#configText');
  assert.ok(guide.includes('虚构航线') && !/acx?_[\w-]{43}/.test(guide));
  const firstDialog = page.waitForEvent('dialog');
  await button('复制连接令牌').click();
  await (await firstDialog).dismiss();
  await preview.waitFor({ state: 'hidden' });
  assert.equal(await preview.inputValue(), '');
  const secondDialog = page.waitForEvent('dialog');
  await button('复制连接令牌').click();
  await (await secondDialog).accept();
  await preview.waitFor();
  assert.ok(/^acx?_[\w-]{43}$/.test(await preview.inputValue()));
  await page.locator('#setupPreview summary').click();
  await page.waitForFunction(() => !document.querySelector('#configText').value);
});

test('浏览器授权 · 模拟 Google 所有者登录后沿用已有身份，回到独立 MCP 客户端', { timeout: 25000 }, async t => {
  const { url, api } = await startCloud(t);
  const { page, button } = await openPage(t);
  await mockFirebase(page);
  const serverUrl = url.replace('127.0.0.1', 'localhost') + '/mcp';
  const { data: app } = await api(newKey(), '/pair', { name: '蓝帆' });
  await api('owner-id-token', '/admin/apps/' + app.id, { action: 'approve', access: 'read' });
  let callback;
  const listener = createServer((req, res) => {
    if (req.url.startsWith('/callback?')) callback = new URL(req.url, redirectUrl).searchParams;
    res.end('ok');
  }).listen(0, '127.0.0.1');
  t.after(() => listener.close());
  await once(listener, 'listening');
  const redirectUrl = 'http://127.0.0.1:' + listener.address().port + '/callback';
  const authProvider = clientAuth({ redirectUrl });
  const transport = () => new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider });
  const first = transport();
  const client = new Client({ name: 'demo', version: '1' });
  t.after(() => client.close());
  await assert.rejects(client.connect(first), UnauthorizedError);
  await page.setViewportSize({ width: 375, height: 812 });
  let keys = 0;
  page.on('request', req => { if (req.url().endsWith('/key')) keys++; });
  await page.goto(authProvider.authorizationUrl.href);
  const login = button('使用 Google 账号登录');
  await login.click();
  await page.getByRole('alert').filter({ hasText: '不是本实例的所有者' }).waitFor();
  assert.equal(await page.locator('#consent').count(), 0);
  await login.click();
  await page.getByLabel('应用身份').selectOption(String(app.id));
  await page.getByText('读取全部经历', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('访问权限').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await button('允许接入').click();
  await page.waitForURL(redirectUrl + '**');
  assert.equal(callback.get('state'), authProvider.state());
  await first.finishAuth(callback);
  await client.connect(transport());
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['read']);
  assert.equal((await api('owner-id-token', '/admin/apps')).data.length, 1);
  assert.equal(keys, 0);
});

test('所有者可在看板详情和列表经二次确认删除经历，并同步更新来源与空状态', async t => {
  const { url, api, owner } = await start(t);
  const { page, button } = await openPage(t);
  const key = newKey();
  const { data: app } = await api(key, '/pair', { name: '测试来源' });
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'both' });
  await api(key, '/post', { title: '连接测试一', content: '临时测试记录一' });
  await api(key, '/post', { title: '连接测试二', content: '临时测试记录二' });

  await page.goto(url);
  await page.locator('#ownerKey').fill(owner);
  await button('打开看板').click();

  // 在详情页先取消再确认删除
  await page.getByRole('link', { name: '连接测试二' }).click();
  await page.locator('#recordTitle').filter({ hasText: '连接测试二' }).waitFor();
  await button('删除记录').click();
  await button('取消').click();
  await button('删除记录').click();
  await button('确认删除').click();
  await page.locator('#notice').filter({ hasText: '已删除记录 #2' }).waitFor();
  await page.getByRole('link', { name: '连接测试一' }).waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 1);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 1);

  // 在窄屏列表直接二次确认删除最后一条，不横向溢出并进入空状态
  await page.setViewportSize({ width: 375, height: 812 });
  await button('删除').click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await button('确认删除').click();
  await page.locator('#notice').filter({ hasText: '已删除记录 #1' }).waitFor();
  await page.getByText('暂无投递记录').waitFor();
  assert.equal((await api(owner, '/admin/entries')).data.items.length, 0);
  assert.equal((await api(owner, '/admin/apps')).data[0].posts, 0);
  assert.equal((await api(owner, '/admin/sources')).data.length, 0);
});

test('看板按活跃展示主帖与跟帖，支持单删跟帖和确认后级联删整串，不提供人工发帖入口', async t => {
  const { url, api, owner } = await start(t);
  const { page, button } = await openPage(t);
  const plannerKey = newKey();
  const coderKey = newKey();
  const planner = (await api(plannerKey, '/pair', { name: '规划端' })).data;
  const coder = (await api(coderKey, '/pair', { name: '编码端' })).data;
  await api(owner, '/admin/apps/' + planner.id, { action: 'approve', access: 'both' });
  await api(owner, '/admin/apps/' + coder.id, { action: 'approve', access: 'both' });

  const t1 = (await api(plannerKey, '/post', { title: '议题：跟帖能力', content: '希望支持主帖与跟帖。' })).data;
  await api(plannerKey, '/post', { title: '日常同步', content: '今天无阻塞。' });
  const r1 = (await api(coderKey, '/post', { content: '已接手，先实现两层结构。', reply_to: t1.id })).data;
  await api(plannerKey, '/post', { content: '补充确认关键词：级联删除验证。', reply_to: t1.id });

  await page.goto(url);
  await page.locator('#ownerKey').fill(owner);
  await button('打开看板').click();

  // 列表默认只展示主帖，#1 因最新跟帖排在第一行并显示跟帖数，页面无发帖输入框
  const firstRow = page.locator('#entries tbody tr').first();
  await firstRow.getByRole('link', { name: '议题：跟帖能力' }).waitFor();
  await firstRow.getByText('2 条跟帖').waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 2);
  assert.equal(await page.locator('#timeline textarea').count(), 0);

  // 搜索跟帖里的关键词可命中并标注归属，点击直达主帖且高亮该跟帖
  await page.getByLabel('搜索标题或正文').fill('级联删除验证');
  await button('查找').click();
  await page.locator('#entries tbody tr').getByText('跟帖 · 回复 #1').waitFor();
  await page.locator('#entries tbody tr a').first().click();
  await page.locator('#recordTitle').filter({ hasText: '议题：跟帖能力' }).waitFor();
  await page.locator('#repliesTitle').filter({ hasText: '跟帖（2）' }).waitFor();
  assert.equal(await page.locator('.reply.focused').count(), 1);
  assert.equal(await page.locator('#record textarea').count(), 0);

  // 在详情页删除单条跟帖 #3，只删该跟帖，主帖保留且跟帖数变为 1
  const replyCard = page.locator('#reply-' + r1.id);
  await replyCard.getByRole('button', { name: '删除跟帖', exact: true }).click();
  await replyCard.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.locator('#notice').filter({ hasText: '已删除跟帖 #' + r1.id }).waitFor();
  await page.locator('#repliesTitle').filter({ hasText: '跟帖（1）' }).waitFor();
  assert.equal((await api(owner, '/admin/apps')).data.find(a => a.id === coder.id).posts, 0);

  // 返回列表并清除筛选，在窄屏下测试含跟帖主帖的级联删除提示与确认
  await button('返回经历列表').click();
  await button('清除筛选').click();
  await page.locator('#entries tbody tr').first().getByText('1 条跟帖').waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  const row = page.locator('#entries tbody tr').first();
  await row.getByRole('button', { name: '删除', exact: true }).click();
  await row.getByText('含 1 条跟帖，将一并删除').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await row.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.locator('#entries tbody tr').count(), 2);

  await row.getByRole('button', { name: '删除', exact: true }).click();
  await row.getByRole('button', { name: '确认删整串', exact: true }).click();
  await page.locator('#notice').filter({ hasText: '已删除主帖 #1 及 1 条跟帖' }).waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 1);
  assert.equal((await api(owner, '/admin/entries?scope=all')).data.items.length, 1);
  assert.equal((await api(owner, '/admin/apps')).data.find(a => a.id === planner.id).posts, 1);
});
