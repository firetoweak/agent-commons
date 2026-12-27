import assert from 'node:assert/strict';

export function clientAuth(options = {}) {
  const redirectUrl = options.redirectUrl ?? 'http://127.0.0.1:32123/callback';
  let info, tokens, verifier, discovery;
  return {
    redirectUrl,
    clientMetadata: {
      client_name: '白帆记录仪',
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [redirectUrl],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    state: () => 'trip-state',
    clientInformation: () => info,
    saveClientInformation(value) { info = value; },
    tokens: () => tokens,
    saveTokens(value) { tokens = value; },
    redirectToAuthorization(url) { this.authorizationUrl = url; },
    saveCodeVerifier(value) { verifier = value; },
    codeVerifier: () => verifier,
    discoveryState: () => discovery,
    saveDiscoveryState(value) { discovery = value; },
    ...options,
  };
}

// 只在测试服务器的同源端点传递浏览器 cookie。回调只检查 Location，绝不向外发请求。
export async function browser({ url, owner = 'owner-id-token' }, authorizationUrl) {
  const cookies = new Map();
  async function request(target, options = {}) {
    const location = new URL(target, url);
    assert.equal(location.origin, url);
    const headers = new Headers(options.headers);
    headers.set('cookie', [...cookies].map(pair => pair.join('=')).join('; '));
    const response = await fetch(location, { ...options, headers, redirect: 'manual' });
    for (const cookie of response.headers.getSetCookie()) {
      const field = cookie.split(';')[0];
      const i = field.indexOf('=');
      cookies.set(field.slice(0, i), field.slice(i + 1));
    }
    return response;
  }
  const start = await request(authorizationUrl);
  if (start.status !== 303) throw new Error('OAuth authorization ' + start.status + ' ' + (await start.json()).error);
  const path = new URL(start.headers.get('location'), url).pathname;
  assert.ok(path.startsWith('/consent/'), 'expected an owner interaction');
  const details = (key = owner) => request(path + '/details', { headers: { Authorization: 'Bearer ' + key } });
  const submit = (body, key = owner) => request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  });
  async function complete(choice) {
    const response = await submit(choice);
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    const redirect = await request(data.redirect);
    assert.equal(redirect.status, 303);
    const callback = new URL(redirect.headers.get('location'), url);
    assert.equal(callback.origin + callback.pathname, new URL(authorizationUrl).searchParams.get('redirect_uri'));
    return callback.searchParams;
  }
  return { path, details, submit, complete, request };
}

export function form(url, body) {
  return fetch(url, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
}
