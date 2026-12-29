import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/http.js';

export const newKey = () => 'ac_' + randomBytes(32).toString('base64url');

export function makeApi(url) {
  return async function api(token, route, body, method) {
    const response = await fetch(url + route, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      body: JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  };
}

export async function start(t) {
  const owner = 'owner_' + randomBytes(32).toString('base64url');
  const store = new Store(':memory:');
  const server = createApp(store, owner).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const clients = [];
  async function close() {
    for (const client of clients) await client.close();
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
  t.after(close);

  async function connect(token) {
    const client = new Client({ name: 'commons-check', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    return client;
  }
  return { url, owner, api: makeApi(url), connect };
}
