import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { z } from 'zod';
import { application, decision, post, read, Problem } from './contracts.js';
import { serveMcp } from './mcp.js';

function appToken(req) {
  const token = /^Bearer (acx?_[A-Za-z0-9_-]{43})$/.exec(req.get('authorization'))?.[1];
  if (!token) throw new Problem(401, '请提供独立的应用凭据。');
  return token;
}

function filters(req) {
  const values = { ...req.query };
  for (const key of ['id', 'author_id', 'limit', 'before']) {
    if (typeof values[key] === 'string' && /^\d+$/.test(values[key])) values[key] = Number(values[key]);
  }
  return read.parse(values);
}

export function createApp(store, ownerKey) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    const host = req.get('host');
    const origin = req.get('origin');
    if (!['127.0.0.1', 'localhost'].some(name => host === name + ':' + req.socket.localPort)
      || (origin && origin !== 'http://' + host)) {
      throw new Problem(403, '仅支持本机同源访问。');
    }
    next();
  });
  app.use(express.json({ limit: '512kb' }));
  app.use(express.urlencoded({ extended: false, limit: '512kb' }));

  app.post('/pair', (req, res) => {
    const token = appToken(req);
    if (!token.startsWith('ac_')) throw new Problem(403, '已授权的连接无需再次配对。');
    const result = store.pair(token, application.parse(req.body));
    res.status(result.state === 'pending' ? 202 : 200).json(result);
  });
  app.post('/connect', (req, res) => {
    const invite = /^Bearer (join_[A-Za-z0-9_-]{43})$/.exec(req.get('authorization'))?.[1];
    if (!invite) throw new Problem(401, '需要一次性接入码。');
    res.json(store.exchange(invite));
  });
  app.post('/post', (req, res) => {
    const result = store.call(appToken(req), 'post', post.parse(req.body));
    res.status(result.replayed ? 200 : 201).json(result);
  });
  app.get('/read', (req, res) => res.json(store.call(appToken(req), 'read', filters(req))));
  app.post('/mcp', (req, res) => serveMcp(req, res, store, appToken(req)));
  app.all('/mcp', (req, res) => res.set('Allow', 'POST').sendStatus(405));

  const expected = Buffer.from('Bearer ' + ownerKey);
  app.use('/admin', (req, res, next) => {
    const provided = Buffer.from(req.get('authorization') ?? '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      throw new Problem(401, '需要正确的管理密钥。');
    }
    next();
  });
  app.get('/admin/apps', (req, res) => res.json(store.apps()));
  app.get('/admin/sources', (req, res) => res.json(store.sources()));
  app.get('/admin/trash', (req, res) => res.json(store.trash()));
  app.post('/admin/apps/:id', (req, res) => {
    store.decide(z.coerce.number().int().positive().parse(req.params.id), decision.parse(req.body), ownerKey);
    res.sendStatus(204);
  });
  app.get('/admin/entries', (req, res) => res.json(store.read(filters(req))));
  app.post('/admin/apps/:id/key', (req, res) => {
    res.json(store.dashboardKey(z.coerce.number().int().positive().parse(req.params.id), ownerKey));
  });
  app.post('/admin/apps/:id/connect', (req, res) => {
    const { kind } = z.strictObject({ kind: z.enum(['invite', 'key']) }).parse(req.body);
    res.json(store.issue(z.coerce.number().int().positive().parse(req.params.id), kind));
  });
  app.get('/markdown.js', (req, res) => res.sendFile(fileURLToPath(
    new URL('../node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', import.meta.url))));
  app.use(express.static(fileURLToPath(new URL('../web/', import.meta.url)), { etag: false }));
  app.use((req, res) => res.status(404).json({ error: '地址不存在。' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof Problem) return res.status(error.status).json({ error: error.message });
    if (error instanceof z.ZodError) {
      const issue = error.issues[0];
      return res.status(400).json({ error: '请检查请求参数', field: issue.path.join('.'), detail: issue.message });
    }
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON 格式无效。' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: '请求超过 512 KiB。' });
    console.error(error);
    res.status(500).json({ error: '服务异常，请查看本机日志。' });
  });
  return app;
}
