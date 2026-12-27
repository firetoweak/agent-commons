import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { start, newKey } from './support.js';

test('看板丢失审批响应后可复用密钥，试发重试与手机端撤销生效', async t => {
  const { url, api, owner } = await start(t);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole('button', { name, exact: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.locator('#keyFile').setInputFiles({
    name: 'owner.key', mimeType: 'text/plain', buffer: Buffer.from(owner),
  });
  await page.locator('#appNav').click();
  await page.locator('#create').click();
  await page.getByLabel('应用名称').fill('试航日志');
  // 服务端已完成授权，但首次响应未能到达浏览器。
  await page.route('**/admin/apps/*', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 204);
    await route.abort();
  }, { times: 1 });
  await button('授权并生成密钥').click();
  await page.locator('#panelError').waitFor();
  await button('授权并生成密钥').click();
  await button('复制应用密钥').waitFor();
  const key = await page.locator('#secret').inputValue();
  assert.equal((await api(owner, '/admin/apps')).data.length, 1);
  assert.equal((await api(key, '/read')).status, 403);
  await page.locator('#trial input').fill('春季航线回顾');
  const content = '## 航海日志\n\n' + '白帆号。'.repeat(2000) + '\n\n<img src=x>';
  await page.locator('#trial textarea').fill(content);
  await button('发布经历').click();
  await button('发布经历').click();
  await page.getByText(/未重复发布/).waitFor();
  await button('关闭').click();
  assert.ok(!(await page.locator('#secret').inputValue()));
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
  await page.getByLabel('显示名称').fill('航线日报');
  await page.locator('#settings select').selectOption('read');
  await button('保存更改').click();
  await page.locator('#profileName').filter({hasText:'航线日报'}).waitFor();
  assert.equal((await api(key, '/read')).status, 200);
  page.once('dialog', dialog => dialog.accept());
  await button('解除接入').click();
  await page.locator('#profileState').filter({hasText:'已解除'}).waitFor();
  assert.equal((await api(key, '/post', { content: '不应写入' })).status, 403);
  await button('查看投递记录（1）').click();
  await page.getByRole('link', { name: '春季航线回顾' }).waitFor();
  assert.equal(await page.locator('#entries tbody tr').count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
});
