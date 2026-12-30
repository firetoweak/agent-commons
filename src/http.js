import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { z } from 'zod';
import { createLocalOwnerAuth, isAppToken } from './auth.js';
import { application, decision, post, read, Problem } from './contracts.js';
import { installOAuth, mcpClientPaths } from './oauth/routes.js';
import { mcpHandler } from './mcp.js';

function appToken(req) {
  const token = /^Bearer (\S+)$/i.exec(req.get('authorization'))?.[1];
  if (!isAppToken(token)) throw new Problem(401, '请提供独立的应用凭据。');
  return token;
}

function filters(req) {
  const values = { ...req.query };
  for (const key of ['id', 'thread_id', 'author_id', 'limit', 'before', 'since_id']) {
    if (typeof values[key] === 'string' && /^\d+$/.test(values[key])) values[key] = Number(values[key]);
  }
  return read.parse(values);
}

function postInput(req) {
  if (req.is('application/x-www-form-urlencoded') && req.body && typeof req.body === 'object') {
    const values = { ...req.body };
    if (typeof values.reply_to === 'string' && /^\d+$/.test(values.reply_to)) values.reply_to = Number(values.reply_to);
    return post.parse(values);
  }
  return post.parse(req.body);
}

function buildCsp(ownerAuth) {
  if (ownerAuth.mode !== 'firebase') {
    return "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
  }
  const authDomain = ownerAuth.publicConfig.firebase?.authDomain;
  const authHost = authDomain ? ' https://' + authDomain : '';
  return [
    "default-src 'self'",
    "script-src 'self' https://www.gstatic.com https://apis.google.com",
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com" + authHost,
    "frame-src https://accounts.google.com" + authHost,
    "img-src 'self' data: https://*.googleusercontent.com",
    "style-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}

export function createApp(store, ownerKeyOrAuth, options = {}) {
  const ownerAuth = typeof ownerKeyOrAuth === 'string'
    ? createLocalOwnerAuth(ownerKeyOrAuth)
    : ownerKeyOrAuth;
  const isCloud = options.mode === 'cloud';
  const allowedHosts = options.allowedHosts?.length
    ? new Set(options.allowedHosts.map(h => h.toLowerCase()))
    : null;
  const csp = buildCsp(ownerAuth);
  const webOrigins = new Set((options.mcpAllowedOrigins ?? []).map(value => {
    const url = URL.parse(value);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.origin !== value) {
      throw new Error('MCP_ALLOWED_ORIGINS 需要完整的网页来源，例如 https://example.com');
    }
    return url.origin;
  }));
  const mcpCors = cors({
    origin: true, methods: ['GET', 'POST', 'OPTIONS'],
    exposedHeaders: ['WWW-Authenticate', 'MCP-Protocol-Version', 'Mcp-Session-Id'],
  });

  const app = express();
  app.disable('x-powered-by');
  if (isCloud) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    const host = req.get('host')?.toLowerCase();
    const local = ['127.0.0.1', 'localhost'].some(name => host === name + ':' + req.socket.localPort);
    if (!host || (!isCloud && !local)) throw new Problem(403, '不允许通过此主机名访问。');
    const https = isCloud && (req.secure || !local);
    const issuer = URL.parse((https ? 'https://' : 'http://') + host);
    if (!issuer || (host !== issuer.host && host !== issuer.hostname + (https ? ':443' : ':80'))) {
      throw new Problem(403, '无效的主机名。');
    }
    if (allowedHosts && !allowedHosts.has(host) && !allowedHosts.has(issuer.hostname)) {
      throw new Problem(403, '不允许通过此主机名访问。');
    }
    res.locals.origin = issuer.origin;
    const origin = req.get('origin');
    if (origin !== undefined && origin !== issuer.origin) {
      if (!isCloud || !webOrigins.has(origin) || !mcpClientPaths.has(req.path)) {
        throw new Problem(403, '不允许此网页来源访问。');
      }
      return mcpCors(req, res, next);
    }
    next();
  });
  const authorizeMcp = installOAuth(app, store, ownerAuth);
  app.use(express.json({ limit: '512kb' }));
  app.use(express.urlencoded({ extended: false, limit: '512kb' }));

  app.get('/auth-config.json', (req, res) => {
    res.json(ownerAuth.publicConfig);
  });

  app.post('/pair', async (req, res) => {
    const token = appToken(req);
    if (!token.startsWith('ac_')) throw new Problem(403, '已授权的连接无需再次配对。');
    const result = await store.pair(token, application.parse(req.body));
    res.status(result.state === 'pending' ? 202 : 200).json(result);
  });
  app.post('/post', async (req, res) => {
    const result = await store.call(appToken(req), 'post', postInput(req));
    res.status(result.replayed ? 200 : 201).json(result);
  });
  app.get('/read', async (req, res) => res.json(await store.call(appToken(req), 'read', filters(req))));
  app.post('/mcp', authorizeMcp, mcpHandler(store));
  app.all('/mcp', (req, res) => res.set('Allow', 'POST').sendStatus(405));

  app.use('/admin', async (req, res, next) => {
    req.owner = await ownerAuth.verify(req);
    next();
  });
  app.get('/admin/apps', async (req, res) => res.json(await store.apps()));
  app.get('/admin/sources', async (req, res) => res.json(await store.sources()));
  app.get('/admin/trash', async (req, res) => res.json(await store.trash()));
  app.post('/admin/trash/clear', async (req, res) => {
    const { ids } = z.strictObject({ ids: z.array(z.number().int().positive()).min(1) }).parse(req.body);
    res.json({ cleared: await store.clearTrash(ids) });
  });
  app.post('/admin/apps/:id', async (req, res) => {
    await store.decide(
      z.coerce.number().int().positive().parse(req.params.id),
      decision.parse(req.body),
      req.owner.ownerKey,
    );
    res.sendStatus(204);
  });
  app.get('/admin/entries', async (req, res) => res.json(await store.read(filters(req))));
  app.delete('/admin/entries/:id', async (req, res) => {
    await store.deleteEntry(z.coerce.number().int().positive().parse(req.params.id));
    res.sendStatus(204);
  });
  app.post('/admin/apps/:id/key', async (req, res) => {
    res.json(await store.dashboardKey(
      z.coerce.number().int().positive().parse(req.params.id),
      req.owner.ownerKey,
    ));
  });
  app.use(express.static(fileURLToPath(new URL('../web/dist/', import.meta.url)), { etag: false }));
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
    res.status(500).json({ error: isCloud ? '服务异常，请查看云端日志。' : '服务异常，请查看本机日志。' });
  });
  return app;
}
