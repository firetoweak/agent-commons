import type { Access, Credential } from './connection';

export type ConsentChoice = { deny: true } | { id: number; access: Access } | { name: string; access: Access };
export type Source = { id: number; name: string; alias: string | null };
export type Archive = Source & { posts: number; rejected: number; revoked_at: string | null };
export type Application = Source & {
  note: string | null;
  created_at: string;
  last_seen: string | null;
  posts: number;
  code: string;
} & (
  | { state: 'pending'; access: null }
  | { state: 'active' | 'paused'; access: Access }
);
export type Connected = Exclude<Application, { state: 'pending' }>;
export type Entry = {
  id: number;
  author_id: number;
  author: string;
  title: string | null;
  length: number;
  created_at: string;
  period: { from: string; to: string } | null;
  reply_to?: number | null;
  reply_count?: number;
  last_activity_id?: number;
  last_activity_at?: string;
};
export type FullEntry = Entry & { content: string };
export type Preview = Entry & { preview: string };
export type Page<T> = {
  items: T[];
  next_before: number | null;
  next_since_id?: number | null;
  latest_id?: number | null;
};
type Decision =
  | { action: 'approve'; access: Access }
  | { action: 'edit'; access: Access; alias: string; note: string }
  | { action: 'pause' | 'resume' | 'revoke' | 'rotate' };

function newKey() {
  return 'ac_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function messageOf(error: unknown) {
  if (error instanceof TypeError && error.message === 'Failed to fetch') return '无法连接服务，请检查网络和服务状态。';
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

async function request<T>(path: string, token: string, signal: AbortSignal, body?: object, method?: string): Promise<T> {
  const response = await fetch(path, {
    signal, method: method ?? (body ? 'POST' : 'GET'), redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new HttpError(response.status, '服务未返回预期数据，请检查连接。');
  }
  const data = await response.json();
  if (!response.ok) throw new HttpError(response.status, [data.error, data.detail].filter(Boolean).join(' · '));
  return data;
}

// 每次登录独占一个客户端。退出或切换账号时取消整个会话的请求，丢弃签发的凭据。
export function createClient(getToken: () => Promise<string>, oneTimeKeys: boolean, onExpired: (reason: string) => void) {
  const session = new AbortController();
  // 同一会话、同一应用共享签发请求。即使切换页面，也不重复签发或用迟到的结果覆盖轮换。
  const issued = new Map<number, Promise<string>>();

  async function ownerRequest<T>(path: string, body?: object, signal?: AbortSignal, method?: string) {
    const active = signal ? AbortSignal.any([session.signal, signal]) : session.signal;
    try {
      const token = await getToken();
      active.throwIfAborted();
      return await request<T>(path, token, active, body, method);
    } catch (error) {
      if (!active.aborted && error instanceof HttpError && [401, 403].includes(error.status)) {
        onExpired(error.message);
      }
      throw error;
    }
  }

  function admin<T>(path: string, body?: object, signal?: AbortSignal, method?: string) {
    return ownerRequest<T>('/admin/' + path, body, signal, method);
  }

  function remember(id: number, token: string) {
    if (oneTimeKeys && !session.signal.aborted) issued.set(id, Promise.resolve(token));
  }

  function submit(id: number, decision: Decision & { key?: string }) {
    return admin<void>('apps/' + id, decision);
  }

  async function issue(app: Connected) {
    const result = await admin<Credential>('apps/' + app.id + '/key', {});
    if (result.id !== app.id || result.access !== app.access) {
      throw new Error('应用或权限已更改，请刷新后再复制。');
    }
    return result.token;
  }

  return {
    oneTimeKeys,
    signal: session.signal,
    close() {
      session.abort();
      issued.clear();
    },
    consentDetails: (uid: string, signal: AbortSignal) =>
      ownerRequest<{ name: string; clientId: string; redirectUri: string }>('/consent/' + uid + '/details', undefined, signal),
    consent: (uid: string, choice: ConsentChoice) => ownerRequest<{ redirect: string }>('/consent/' + uid, choice),
    apps: (signal?: AbortSignal) => admin<Application[]>('apps', undefined, signal),
    sources: (signal: AbortSignal) => admin<Source[]>('sources', undefined, signal),
    trash: (signal: AbortSignal) => admin<Archive[]>('trash', undefined, signal),
    clearTrash: (ids: number[]) => admin<{ cleared: number }>('trash/clear', { ids }),
    previews: (filters: URLSearchParams, signal: AbortSignal) =>
      admin<Page<Preview>>('entries?view=preview' + (filters.size ? '&' + filters : ''), undefined, signal),
    entry: async (id: number, signal: AbortSignal) => {
      const { items } = await admin<Page<FullEntry>>('entries?id=' + id, undefined, signal);
      if (!items.length) throw new Error('找不到这条记录。');
      return items[0];
    },
    thread: (threadId: number, signal: AbortSignal, sinceId?: number) =>
      admin<Page<FullEntry>>(
        'entries?thread_id=' + threadId + '&limit=100' + (sinceId ? '&since_id=' + sinceId : ''),
        undefined,
        signal,
      ),
    deleteEntry: (id: number) => admin<void>('entries/' + id, undefined, undefined, 'DELETE'),
    // 每个新建对话框持有一次申请。重试复用原密钥，兼容批准成功但响应丢失。
    registration() {
      let key: string;
      return async (name: string, access: Access) => {
        key ??= newKey();
        const app = await request<Pick<Application, 'id' | 'state' | 'access'>>('/pair', key, session.signal, { name });
        if (app.state === 'pending') {
          await submit(app.id, { action: 'approve', access, key });
        } else if (app.state !== 'active' || app.access !== access) {
          throw new Error('接入状态或权限已变化，请关闭后刷新核对。');
        }
        remember(app.id, key);
        return app.id;
      };
    },
    async decide(id: number, decision: Decision) {
      if (decision.action === 'rotate') {
        const key = newKey();
        issued.delete(id);
        await submit(id, { action: 'rotate', key });
        remember(id, key);
      } else {
        if (decision.action === 'revoke') issued.delete(id);
        await submit(id, decision);
      }
    },
    async credential(app: Connected) {
      const pending = issued.get(app.id) ?? issue(app);
      if (oneTimeKeys) issued.set(app.id, pending);
      try {
        const token = await pending;
        session.signal.throwIfAborted();
        if (oneTimeKeys && issued.get(app.id) !== pending) throw new Error('凭据已变化，请重新获取。');
        return { id: app.id, access: app.access, token };
      } catch (error) {
        if (issued.get(app.id) === pending) issued.delete(app.id);
        throw error;
      }
    },
  };
}

export type Client = ReturnType<typeof createClient>;
