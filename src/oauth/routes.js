import { fileURLToPath } from 'node:url';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import {
  buildOAuthProtectedResourceMetadata, getOAuthProtectedResourceMetadataUrl, OAuthError, OAuthErrorCode,
} from '@modelcontextprotocol/server';
import { json } from 'express';
import { errors } from 'oidc-provider';
import { z } from 'zod';
import { isAppToken } from '../auth.js';
import { application, access, Problem } from '../contracts.js';
import { createProvider, grantCredential } from './provider.js';

const metadataPaths = ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'];
const discoveryPaths = ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration'];
export const mcpClientPaths = new Set([
  '/mcp', ...metadataPaths, ...discoveryPaths, '/oauth/register', '/oauth/token', '/oauth/revoke', '/oauth/jwks',
]);

const consent = z.union([
  z.strictObject({ deny: z.literal(true) }),
  z.strictObject({ id: z.int().positive(), access }),
  application.extend({ access }),
]);

function verifier(store, providerFor, resource) {
  return {
    async verifyAccessToken(token) {
      let credential = token;
      let auth;
      if (!isAppToken(token)) {
        const provider = await providerFor(resource.origin);
        auth = await provider.AccessToken.find(token);
        if (!auth?.grantId || auth.aud !== resource.href || !await provider.Grant.find(auth.grantId)) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired MCP token');
        }
        credential = grantCredential(auth.grantId);
      }
      try {
        const app = await store.authorize(credential);
        return {
          token, clientId: auth?.clientId ?? String(app.id), resource,
          scopes: auth ? (auth.scope ?? '').split(' ') : ['mcp'],
          expiresAt: auth?.exp ?? Number.MAX_SAFE_INTEGER,
          extra: { credential, appId: app.id, access: app.access },
        };
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        if (error.status === 403) throw new OAuthError(OAuthErrorCode.InsufficientScope, 'Application is not active');
        if (error.status === 401) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown or revoked application');
        throw error;
      }
    },
  };
}

async function interactionFor(provider, req, res) {
  try {
    const session = await provider.interactionDetails(req, res);
    if (session.uid === req.params.uid && !session.result) return session;
  } catch (error) {
    if (!(error instanceof errors.SessionNotFound)) throw error;
  }
  throw new Problem(409, '授权请求已失效，请从客户端重新连接。');
}

async function finish(provider, session, store, choice) {
  try {
    await session.adapter.consume(session.uid);
  } catch (error) {
    if (!(error instanceof errors.InvalidGrant)) throw error;
    throw new Problem(409, '此授权请求已处理，请返回客户端。');
  }
  if (choice.deny) return { error: 'access_denied', error_description: 'The owner declined access' };

  const accountId = 'owner';
  const grant = new provider.Grant({ accountId, clientId: session.params.client_id });
  grant.addResourceScope(provider.issuer + '/mcp', 'mcp');
  grant.addOIDCScope(session.params.scope);
  const grantId = await grant.save();
  try {
    await store.linkOAuth(grantCredential(grantId), choice);
  } catch (error) {
    await grant.destroy();
    throw error;
  }
  return { login: { accountId, remember: false }, consent: { grantId } };
}

export function installOAuth(app, store, ownerAuth) {
  // 复用当前实例。换域名时依然按 issuer 隔离，数据库保存跨请求和重启所需的状态。
  let current;
  function providerFor(origin) {
    if (current?.origin !== origin) {
      const pending = createProvider(origin, store);
      current = { origin, pending };
      pending.catch(() => { if (current?.pending === pending) current = undefined; });
    }
    return current.pending;
  }

  app.get(metadataPaths, (req, res) => {
    const issuer = res.locals.origin;
    res.json(buildOAuthProtectedResourceMetadata({
      oauthMetadata: { issuer }, resourceServerUrl: new URL('/mcp', issuer),
      resourceName: 'Agent Commons', scopesSupported: ['mcp'],
    }));
  });

  // 让授权服务器直接处理原始请求体，尤其是令牌端点的表单与动态注册的 JSON。
  app.all([/^\/oauth\//, ...discoveryPaths], async (req, res) => {
    const origin = res.locals.origin;
    const provider = await providerFor(origin);
    delete req.headers['x-forwarded-host'];
    req.headers['x-forwarded-proto'] = new URL(origin).protocol.slice(0, -1);
    if (req.path === '/oauth/authorize' && req.method === 'GET' && !req.query.scope) {
      const request = new URL(req.url, origin);
      request.searchParams.set('scope', 'mcp');
      req.url = request.pathname + request.search;
    }
    await provider.callback()(req, res);
  });

  app.get('/consent/:uid', (req, res) => {
    res.sendFile(fileURLToPath(new URL('../../web/dist/index.html', import.meta.url)));
  });

  app.get('/consent/:uid/details', async (req, res) => {
    await ownerAuth.verify(req);
    const provider = await providerFor(res.locals.origin);
    const { params } = await interactionFor(provider, req, res);
    const client = await provider.Client.find(params.client_id);
    if (!client) throw new Problem(409, '客户端登记已失效，请重新连接。');
    res.json({ name: client.clientName || 'MCP 客户端', clientId: params.client_id, redirectUri: params.redirect_uri });
  });

  app.post('/consent/:uid', json({ limit: '4kb' }), async (req, res) => {
    await ownerAuth.verify(req);
    const provider = await providerFor(res.locals.origin);
    const session = await interactionFor(provider, req, res);
    const result = await finish(provider, session, store, consent.parse(req.body));
    const redirect = await provider.interactionResult(req, res, result, { mergeWithLastSubmission: false });
    res.json({ redirect });
  });

  return (req, res, next) => {
    const resource = new URL('/mcp', res.locals.origin);
    return requireBearerAuth({
      verifier: verifier(store, providerFor, resource),
      requiredScopes: ['mcp'], expectedResource: resource,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    })(req, res, next);
  };
}
