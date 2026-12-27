import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newKey, start } from './support.js';

test('虚构航海日志 · HTTP 脚本与 MCP 应用共享经历', async t => {
  const { api, connect, owner } = await start(t);
  const writer = newKey();
  const analyst = newKey();
  const draft = { content: '白帆号在青屿完成第一次试航。', idempotency_key: 'sail-1' };
  const first = await api(writer, '/pair', { name: '试航日报' });
  assert.equal(first.status, 202);
  assert.deepEqual(await api(writer, '/pair', { name: '试航日报' }), first);
  const writerPath = '/admin/apps/' + first.data.id;
  const history = () => api(owner, '/admin/entries');
  await t.test('重复申请只有一条，批准前不能发布', async () => {
    assert.equal((await api(owner, '/admin/apps')).data.length, 1);
    assert.equal((await api(writer, '/post', draft)).status, 403);
    assert.deepEqual((await history()).data.items, []);
  });
  await t.test('批准仅写，丢失响应后重试，保留一条记录且禁止回读', async () => {
    assert.equal((await api(owner, writerPath, { action: 'approve', access: 'post' })).status, 204);
    const sent = await api(writer, '/post', draft);
    const retry = await api(writer, '/post', draft);
    assert.equal(sent.status, 201);
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.data, { ...sent.data, replayed: true });
    assert.equal((await history()).data.items.length, 1);
    assert.equal((await api(writer, '/read')).status, 403);
  });

  const other = await api(analyst, '/pair', { name: '航线回顾' });
  const analystPath = '/admin/apps/' + other.data.id;
  assert.equal((await api(owner, analystPath, { action: 'approve', access: 'both' })).status, 204);
  const client = await connect(analyst);
  const mcp = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  };
  await t.test('MCP 读取脚本发布的原文，再补录一段跨月经历', async () => {
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ['post', 'read']);
    const { items } = await mcp('read', { query: '青屿' });
    assert.equal(items[0].author, '试航日报');
    assert.equal(items[0].content, draft.content);
    const record = await mcp('post', {
      content: '青屿旧航线完成勘测。', period: { from: '2020-02-15', to: '2020-04-01' },
    });
    const when = record.created_at.slice(0, 10);
    const published = await api(analyst, '/read?from=' + when + '&to=' + when);
    const occurred = await api(analyst, '/read?by=occurred&from=2020-03-01&to=2020-03-31');
    assert.deepEqual(occurred.data.items.map(row => row.id), [record.id]);
    assert.deepEqual(occurred.data.items[0], published.data.items[0]);
  });
  await t.test('按关键词跨页读取，不重复也不漏掉旧记录', async () => {
    const page = await mcp('read', { limit: 1, query: '青屿' });
    assert.equal(page.items[0].author_id, other.data.id);
    assert.ok(page.next_before);
    const next = await mcp('read', { limit: 1, query: '青屿', before: page.next_before });
    assert.equal(next.items[0].author_id, first.data.id);
    assert.equal(next.next_before, null);
  });
  await t.test('改名同步到历史来源，清空后回退注册名，备注不外发', async () => {
    for (const alias of ['航海笔记本', '']) {
      assert.equal((await api(owner, writerPath, {
        action: 'edit', access: 'post', alias, note: '船长私注',
      })).status, 204);
      const page = await mcp('read', { author_id: first.data.id, view: 'preview' });
      const row = page.items[0];
      assert.equal(row.author_id, first.data.id);
      assert.equal(row.author, alias || '试航日报');
      assert.ok(!JSON.stringify(row).includes('船长私注'));
      assert.equal((await api(analyst, '/read?id=' + row.id)).data.items[0].author, row.author);
    }
  });
  await t.test('解除离线脚本，旧钥匙不能再用，MCP 仍能看到来源', async () => {
    assert.equal((await api(owner, writerPath, { action: 'revoke' })).status, 204);
    assert.equal((await api(writer, '/post', draft)).status, 403);
    assert.equal((await api(writer, '/pair', { name: '试航日报' })).status, 403);
    const page = await mcp('read', { author_id: first.data.id });
    assert.equal(page.items[0].content, draft.content);
    assert.equal(page.items[0].author, '试航日报');
  });
  await t.test('已连接的 MCP 客户端在撤销后也不能继续读写', async () => {
    assert.equal((await api(owner, analystPath, { action: 'revoke' })).status, 204);
    await assert.rejects(mcp('read', {}), { code: 403 });
    await assert.rejects(mcp('post', draft), { code: 403 });
    assert.equal((await history()).data.items.length, 2);
  });
});
