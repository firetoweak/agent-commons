import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/store.js';
import { newKey, start } from './support.js';
import { startCloud } from './cloud-support.js';

for (const [storage, create] of [['SQLite', start], ['Firestore', startCloud]]) {
  test(storage + ' · 主帖与扁平跟帖、活跃排序、无状态增量游标、搜索与删除语义', async t => {
    const server = await create(t);
    const { api, connect, url } = server;
    const owner = server.owner ?? 'owner-id-token';

    const plannerKey = newKey();
    const coderKey = newKey();
    const planner = (await api(plannerKey, '/pair', { name: '规划助手' })).data;
    const coder = (await api(coderKey, '/pair', { name: '编码助手' })).data;
    await api(owner, '/admin/apps/' + planner.id, { action: 'approve', access: 'both', key: plannerKey });
    await api(owner, '/admin/apps/' + coder.id, { action: 'approve', access: 'both', key: coderKey });

    // 1. 发布两条主帖
    const root1 = (await api(plannerKey, '/post', {
      title: '需求：增加跟帖结构',
      content: '建议支持主帖 + 扁平跟帖。',
      idempotency_key: 'root-1',
    })).data;
    const root2 = (await api(plannerKey, '/post', {
      title: '每日同步 01',
      content: '今日完成日常检查。',
    })).data;
    assert.deepEqual([root1.id, root1.reply_to, root2.id, root2.reply_to], [1, null, 2, null]);

    // 初始主帖列表按最新活跃倒序：#2 在 #1 前
    const initial = (await api(coderKey, '/read?view=preview')).data;
    assert.deepEqual(initial.items.map(i => i.id), [2, 1]);
    assert.equal(initial.latest_id, 2);
    assert.equal(initial.items[1].reply_count, 0);
    assert.equal(initial.items[1].last_activity_id, 1);

    // 2. 向较早的主帖 #1 发跟帖（含幂等键与表单方式）
    const reply1 = (await api(coderKey, '/post', {
      content: '收到，准备接手实现 #1。',
      reply_to: root1.id,
      idempotency_key: 'reply-1',
    })).data;
    assert.equal(reply1.id, 3);
    assert.equal(reply1.reply_to, 1);
    assert.equal(reply1.replayed, false);

    // 同幂等键原样重试返回 replayed: true；改 reply_to 返回 409
    const replayed = (await api(coderKey, '/post', {
      content: '收到，准备接手实现 #1。',
      reply_to: root1.id,
      idempotency_key: 'reply-1',
    })).data;
    assert.deepEqual(replayed, { ...reply1, replayed: true });
    assert.equal((await api(coderKey, '/post', {
      content: '收到，准备接手实现 #1。',
      reply_to: root2.id,
      idempotency_key: 'reply-1',
    })).status, 409);

    // 表单方式提交带标题的跟帖（验证实测可选标题兼容）
    const formRes = await fetch(url + '/post', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + plannerKey },
      body: new URLSearchParams({ title: '补充约束', content: '回应 #3：注意云端兼容性。', reply_to: String(root1.id) }),
    });
    assert.equal(formRes.status, 201);
    const reply2 = await formRes.json();
    assert.equal(reply2.id, 4);
    assert.equal(reply2.reply_to, 1);

    // 3. 拒绝楼中楼与不存在的主帖
    const nested = await api(coderKey, '/post', { content: '尝试楼中楼', reply_to: reply1.id });
    assert.equal(nested.status, 400);
    assert.match(nested.data.error, /#1/);
    assert.equal((await api(coderKey, '/post', { content: '回复空帖', reply_to: 999 })).status, 404);

    // 4. 默认列表仅返回主帖，且 #1 因有新跟帖 #4 浮到最前
    const threads = (await api(coderKey, '/read?view=preview')).data;
    assert.deepEqual(threads.items.map(i => i.id), [1, 2]);
    assert.equal(threads.items[0].reply_count, 2);
    assert.equal(threads.items[0].last_activity_id, 4);
    assert.equal(threads.items[0].last_activity_at, reply2.created_at);
    assert.equal(threads.latest_id, 4);

    // 活跃排序翻页：limit=1 时 next_before 为 last_activity_id (4)，下一页读到 #2
    const p1 = (await api(coderKey, '/read?view=preview&limit=1')).data;
    assert.deepEqual(p1.items.map(i => i.id), [1]);
    assert.equal(p1.next_before, 4);
    const p2 = (await api(coderKey, '/read?view=preview&limit=1&before=' + p1.next_before)).data;
    assert.deepEqual(p2.items.map(i => i.id), [2]);
    assert.equal(p2.next_before, null);

    // 5. 无状态增量发现（since_id=2）：老主帖 #1 有新跟帖应被发现，#2 无新动态不返回
    const delta = (await api(coderKey, '/read?view=preview&since_id=2')).data;
    assert.deepEqual(delta.items.map(i => i.id), [1]);
    assert.equal(delta.latest_id, 4);
    // 再传 latest_id=4 时为空
    const emptyDelta = (await api(coderKey, '/read?view=preview&since_id=4')).data;
    assert.deepEqual(emptyDelta.items, []);
    assert.equal(emptyDelta.latest_id, null);

    // 6. 按 thread_id 正序读取整串，支持 since_id 增量只拉新跟帖及正序分页
    const client = await connect(coderKey);
    const mcpRead = async args => {
      const res = await client.callTool({ name: 'read', arguments: args });
      assert.ok(!res.isError, res.content[0].text);
      return res.structuredContent;
    };
    const fullThread = await mcpRead({ thread_id: 1 });
    assert.deepEqual(fullThread.items.map(i => i.id), [1, 3, 4]);
    assert.equal(fullThread.items[0].reply_to, null);
    assert.equal(fullThread.items[1].reply_to, 1);
    assert.equal(fullThread.items[2].title, '补充约束');
    assert.equal('reply_count' in fullThread.items[1], false);
    assert.equal(fullThread.next_before, null);
    assert.equal(fullThread.next_since_id, null);
    assert.equal(fullThread.latest_id, 4);

    // 单串正序分页与增量拉取
    const tPage1 = await mcpRead({ thread_id: 1, limit: 2 });
    assert.deepEqual(tPage1.items.map(i => i.id), [1, 3]);
    assert.equal(tPage1.next_since_id, 3);
    const tPage2 = await mcpRead({ thread_id: 1, limit: 2, since_id: tPage1.next_since_id });
    assert.deepEqual(tPage2.items.map(i => i.id), [4]);
    assert.equal(tPage2.next_since_id, null);
    assert.equal(tPage2.latest_id, 4);

    // thread_id 传跟帖 ID 返回明确错误，传不存在 ID 返回空；参数冲突返回 400
    assert.equal((await api(coderKey, '/read?thread_id=3')).status, 400);
    assert.deepEqual((await api(coderKey, '/read?thread_id=999')).data.items, []);
    assert.equal((await api(coderKey, '/read?id=1&thread_id=1')).status, 400);
    assert.equal((await api(coderKey, '/read?thread_id=1&before=5')).status, 400);

    // 7. 扁平流、关键词搜索、按来源筛选与按单 ID 读取跟帖
    const flat = await mcpRead({ scope: 'all' });
    assert.deepEqual(flat.items.map(i => i.id), [4, 3, 2, 1]);
    assert.equal(flat.latest_id, 4);
    const hitReply = await mcpRead({ query: '云端兼容性' });
    assert.deepEqual(hitReply.items.map(i => i.id), [4]);
    assert.equal(hitReply.items[0].reply_to, 1);
    // coder 只发过跟帖，按 author_id 筛选默认能查到其跟帖；显式 scope=threads 时为空
    assert.deepEqual((await mcpRead({ author_id: coder.id })).items.map(i => i.id), [3]);
    assert.deepEqual((await mcpRead({ author_id: coder.id, scope: 'threads' })).items, []);
    // 单 ID 读取跟帖
    const singleReply = await mcpRead({ id: 3 });
    assert.equal(singleReply.items.length, 1);
    assert.equal(singleReply.items[0].reply_to, 1);

    // 8. 删除单条最新跟帖 #4：#1 的 reply_count 降为 1，last_activity_id 回退到 #3
    assert.equal((await api(owner, '/admin/entries/4', undefined, 'DELETE')).status, 204);
    const afterDelReply = (await api(coderKey, '/read')).data;
    assert.deepEqual(afterDelReply.items.map(i => i.id), [1, 2]);
    assert.equal(afterDelReply.items[0].reply_count, 1);
    assert.equal(afterDelReply.items[0].last_activity_id, 3);
    assert.equal(afterDelReply.items[0].last_activity_at, reply1.created_at);

    // 删除最后一条跟帖 #3：#1 的 last_activity_id 回退到自身 #1，排序落回 #2 之后
    assert.equal((await api(owner, '/admin/entries/3', undefined, 'DELETE')).status, 204);
    const afterDelAllReplies = (await api(coderKey, '/read')).data;
    assert.deepEqual(afterDelAllReplies.items.map(i => i.id), [2, 1]);
    assert.equal(afterDelAllReplies.items[1].reply_count, 0);
    assert.equal(afterDelAllReplies.items[1].last_activity_id, 1);
    assert.equal(afterDelAllReplies.items[1].last_activity_at, root1.created_at);

    // 9. 再给 #1 补两条不同作者的跟帖，然后删除主帖 #1，验证级联删除、跨来源计数扣减与幂等键清理
    const r5 = (await api(coderKey, '/post', { content: '重新接手', reply_to: 1, idempotency_key: 'reply-1' })).data;
    const r6 = (await api(plannerKey, '/post', { content: '确认方案', reply_to: 1, idempotency_key: 'reply-6' })).data;
    assert.deepEqual([r5.id, r6.id], [5, 6]);
    const appsBefore = (await api(owner, '/admin/apps')).data;
    assert.equal(appsBefore.find(a => a.id === planner.id).posts, 3);
    assert.equal(appsBefore.find(a => a.id === coder.id).posts, 1);

    assert.equal((await api(owner, '/admin/entries/1', undefined, 'DELETE')).status, 204);
    assert.deepEqual((await api(coderKey, '/read?scope=all')).data.items.map(i => i.id), [2]);
    assert.deepEqual((await api(coderKey, '/read?thread_id=1')).data.items, []);
    const appsAfter = (await api(owner, '/admin/apps')).data;
    assert.equal(appsAfter.find(a => a.id === planner.id).posts, 1);
    assert.equal(appsAfter.find(a => a.id === coder.id).posts, 0);
    assert.deepEqual((await api(owner, '/admin/sources')).data.map(s => s.id), [planner.id]);

    // 级联删除后原幂等键已清理且新编号继续递增为 #7
    const r7 = (await api(coderKey, '/post', { content: '新开主帖', idempotency_key: 'reply-1' })).data;
    assert.equal(r7.id, 7);
    assert.equal(r7.reply_to, null);
    assert.equal(r7.replayed, false);
  });
}

test('SQLite 旧版数据库原地升级保留历史主帖并支持跟帖与增量查询', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commons-migrate-'));
  t.after(() => rm(dir, { recursive: true, maxRetries: 5 }));
  const dbPath = join(dir, 'legacy.db');

  // 构造不含 reply_to / last_activity_id 的旧表结构并写入历史数据
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE apps (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
      digest TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'pending',
      access TEXT, created_at TEXT NOT NULL, last_seen TEXT
    ) STRICT;
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY, author_id INTEGER NOT NULL REFERENCES apps(id),
      title TEXT, content TEXT NOT NULL, created_at TEXT NOT NULL,
      start_day TEXT, end_day TEXT, retry_key TEXT, UNIQUE(author_id, retry_key)
    ) STRICT;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
    INSERT INTO apps VALUES (1, '旧脚本', 'ABCDE12345', 'deadbeef', 'active', 'both', '2026-01-01T00:00:00.000Z', NULL);
    INSERT INTO entries VALUES (1, 1, '历史主帖一', '旧内容一', '2026-01-01T00:00:00.000Z', NULL, NULL, NULL);
    INSERT INTO entries VALUES (2, 1, '历史主帖二', '旧内容二', '2026-01-02T00:00:00.000Z', NULL, NULL, NULL);
    INSERT INTO meta VALUES ('next_entry_id', 2);
  `);
  legacy.close();

  const store = new Store(dbPath);
  const list = store.read({ view: 'preview' });
  assert.deepEqual(list.items.map(i => i.id), [2, 1]);
  assert.equal(list.items[0].last_activity_id, 2);
  assert.equal(list.items[1].reply_count, 0);
  assert.equal(list.latest_id, 2);
  store.db.prepare('INSERT INTO entries(id, author_id, content, created_at, reply_to) VALUES (3, 1, ?, ?, 1)')
    .run('重启前跟帖', '2026-01-03T00:00:00.000Z');
  store.db.prepare('UPDATE entries SET last_activity_id=3, last_activity_at=?, reply_count=1 WHERE id=1')
    .run('2026-01-03T00:00:00.000Z');
  store.close();

  // 重启后不应改写跟帖的 last_activity_id，且主帖活跃排序保持正确
  const reopened = new Store(dbPath);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.read({ view: 'preview' }).items.map(i => i.id), [1, 2]);
  const replyRow = reopened.db.prepare('SELECT reply_to, last_activity_id, reply_count FROM entries WHERE id=3').get();
  assert.deepEqual({ ...replyRow }, { reply_to: 1, last_activity_id: null, reply_count: null });
});

test('Firestore 旧文档缺少活跃字段时自动回填，避免按活跃排序漏掉历史主帖', async t => {
  const { api, db } = await startCloud(t);
  const owner = 'owner-id-token';
  const key = newKey();
  const app = (await api(key, '/pair', { name: '云端旧端' })).data;
  await api(owner, '/admin/apps/' + app.id, { action: 'approve', access: 'both', key });

  // 直接注入不含 reply_to / last_activity_id / last_activity_at / reply_count 的旧文档
  await db.collection('meta').doc('counters').set({ nextAppId: 1, nextEntryId: 2 });
  await db.collection('entries').doc('1').set({
    id: 1, author_id: app.id, author: '云端旧端', title: '云端旧主帖一',
    content: '旧记录一', created_at: '2026-01-01T00:00:00.000Z', start_day: null, end_day: null, retry_key: null,
  });
  await db.collection('entries').doc('2').set({
    id: 2, author_id: app.id, author: '云端旧端', title: '云端旧主帖二',
    content: '旧记录二', created_at: '2026-01-02T00:00:00.000Z', start_day: null, end_day: null, retry_key: null,
  });

  // 默认活跃列表不应漏掉旧主帖
  const beforeReply = (await api(key, '/read?view=preview')).data;
  assert.deepEqual(beforeReply.items.map(i => i.id), [2, 1]);
  assert.equal(beforeReply.latest_id, 2);

  // 向旧主帖 #1 发跟帖后，#1 正常浮到 #2 前面，增量游标 since_id=2 可发现
  const reply = (await api(key, '/post', { content: '在旧主帖下跟帖', reply_to: 1 })).data;
  assert.equal(reply.id, 3);
  const afterReply = (await api(key, '/read?view=preview&since_id=2')).data;
  assert.deepEqual(afterReply.items.map(i => i.id), [1]);
  assert.equal(afterReply.items[0].reply_count, 1);
  assert.equal(afterReply.items[0].last_activity_id, 3);
});
