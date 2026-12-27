import Provider, { errors } from 'oidc-provider';
import { Problem } from '../contracts.js';
import { adapterFor } from './storage.js';

// 仅在服务端把授权关联到应用。此引用不是外部接口接受的 Bearer 令牌。
export const grantCredential = id => 'oauth:' + id;

function validateRedirects(_ctx, _prop, redirects) {
  for (const uri of redirects) {
    const { protocol, hostname, username, password } = new URL(uri);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);
    if (username || password || (protocol === 'http:' && !local)) {
      throw new errors.InvalidClientMetadata('redirect_uri must use HTTPS or a loopback address');
    }
  }
}

export async function createProvider(origin, store) {
  const { jwks, cookie } = await store.oauth.keys();
  const resource = origin + '/mcp';
  const provider = new Provider(origin, {
    adapter: adapterFor(store.oauth, origin),
    jwks,
    cookies: { keys: [cookie] },
    routes: {
      authorization: '/oauth/authorize', token: '/oauth/token', registration: '/oauth/register',
      revocation: '/oauth/revoke', jwks: '/oauth/jwks',
    },
    interactions: { url: (_ctx, interaction) => '/consent/' + interaction.uid },
    features: {
      devInteractions: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      clientIdMetadataDocument: { enabled: true, ack: 'draft-03' },
      registration: { enabled: true, issueRegistrationAccessToken: false },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(ctx, target) {
          if (target !== resource) throw new errors.InvalidTarget('expected the MCP resource');
          if (ctx.oidc.route === 'authorization' && !ctx.oidc.requestParamScopes.has('mcp')) {
            throw new errors.InvalidScope('MCP access requires the mcp scope');
          }
          return { scope: 'mcp', audience: resource, accessTokenFormat: 'opaque', accessTokenTTL: 3600 };
        },
      },
    },
    // 保留库的地址检查、手动重定向和超时，地址保护不可用时不拉取外部文档。
    fetch(url, options) {
      if (!options.dispatcher || new URL(url).protocol !== 'https:') throw new Error('unsafe metadata URL');
      return fetch(url, options);
    },
    extraClientMetadata: { properties: ['redirect_uris'], validator: validateRedirects },
    scopes: ['openid', 'offline_access', 'mcp'],
    responseTypes: ['code'],
    pkce: { required: () => true },
    expiresWithSession: () => false,
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: () => true,
    ttl: {
      Interaction: 600, AuthorizationCode: 120, Grant: 365 * 86400, RefreshToken: 90 * 86400,
      Session: 3600, AccessToken: 3600, IdToken: 3600,
    },
    // 每次接入都由本人选择身份。共享浏览器中的其他授权不能决定本次的来源。
    async loadExistingGrant(ctx) {
      const id = ctx.oidc.result?.consent?.grantId;
      if (id) return provider.Grant.find(id);
    },
    async findAccount(_ctx, id, source) {
      if (id !== 'owner') return;
      if (source?.grantId) {
        try {
          await store.authorize(grantCredential(source.grantId));
        } catch (error) {
          if (error instanceof Problem && [401, 403].includes(error.status)) return;
          throw error;
        }
      }
      return { accountId: id, async claims() { return { sub: id }; } };
    },
    renderError(ctx, output) {
      ctx.body = { error: output.error, error_description: output.error_description };
    },
  });
  provider.proxy = origin.startsWith('https://');
  return provider;
}
