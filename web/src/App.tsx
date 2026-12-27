import { useEffect, useRef, useState } from 'react';
import type { Auth, Owner } from './auth';
import { Consent } from './Consent';
import { Board } from './Board';
import { createClient, messageOf, type Application, type Client } from './request';

type Session = { client: Client; apps: Application[]; email: string | null };

export function App({ auth }: { auth: Auth }) {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<Client | null>(null);
  const cloud = auth.mode === 'firebase';
  const consent = /^\/consent\/([\w-]+)$/.exec(location.pathname)?.[1];

  function reset() {
    active.current?.close();
    active.current = null;
    setSession(null);
    setBusy(false);
    if (!cloud) sessionStorage.removeItem('owner');
    document.title = 'Agent Commons · 个人经历';
  }

  function logout(reason = '') {
    reset();
    setError(reason);
    if (cloud) auth.signOut().catch(e => setError('退出 Google 登录失败。' + messageOf(e)));
  }

  async function verify(owner: Owner, key?: string) {
    active.current?.close();
    setSession(null);
    setError('');
    setBusy(true);
    const client = createClient(() => owner.getIdToken(), auth.oneTimeKeys, logout);
    active.current = client;
    try {
      // 第一次管理请求同时验证所有者并提供导航所需的待审批数量。
      const apps = await client.apps();
      if (client.signal.aborted) return;
      if (key) sessionStorage.setItem('owner', key);
      setSession({ client, apps, email: owner.email });
    } catch (e) {
      if (!client.signal.aborted) {
        client.close();
        setError(messageOf(e));
      }
    } finally {
      if (client === active.current) setBusy(false);
    }
  }

  function unlock(key: string) {
    if (!/^owner_[\w-]{43}$/.test(key)) {
      setError('请选择 .local/owner.key 或粘贴完整的管理密钥。');
      return;
    }
    void verify({ email: null, getIdToken: async () => key }, key);
  }

  useEffect(() => {
    if (auth.mode === 'firebase') return auth.watch(user => user ? void verify(user) : reset());
    const key = sessionStorage.getItem('owner');
    if (key) unlock(key);
  }, [auth]);

  return <>
    <header><div className="wrap bar">
      <img src="/mark.svg" alt="" width="34" height="34" />
      <strong>Agent Commons</strong>
      <span className="host" id="hostBadge">{cloud ? '云端' : '本机'}</span>
      {session?.email && <span className="owner-email" id="ownerBadge">{session.email}</span>}
      {session && <button className="link" id="logout" onClick={() => logout()}>{cloud ? '退出登录' : '锁定看板'}</button>}
    </div></header>
    {session && consent ? <Consent uid={consent} client={session.client} apps={session.apps} /> :
      session ? <Board client={session.client} initialApps={session.apps} /> :
      <main id="gate" aria-busy={busy}>
        <h1>{consent ? '登录以审核 MCP 连接' : '打开个人看板'}</h1>
        {consent && <p>登录后可查看请求方，再决定是否允许接入。</p>}
        {cloud ? <CloudLogin auth={auth} busy={busy} onError={setError} /> :
          <LocalLogin consent={!!consent} unlock={unlock} busy={busy} onError={setError} />}
        {error && <p className="error" role="alert">{error}</p>}
      </main>}
  </>;
}

type LoginProps = { busy: boolean; onError(message: string): void };

function LocalLogin({ busy, unlock, consent, onError }: LoginProps & { consent: boolean; unlock(key: string): void }) {
  const file = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const command = 'Get-Content -Raw .local/owner.key | Set-Clipboard';
  return <div id="localGate">
    <p>选择项目目录里的 <code>.local/owner.key</code> 登录。管理密钥只供你本人使用。</p>
    <input id="keyFile" ref={file} type="file" hidden disabled={busy} onChange={async e => {
      const selected = e.target.files?.[0];
      e.target.value = '';
      if (!selected) return;
      if (selected.size > 256) return onError('请选择 .local/owner.key。');
      try { unlock((await selected.text()).trim()); } catch (error) { onError(messageOf(error)); }
    }} />
    <button className="primary" id="chooseKey" disabled={busy} onClick={() => file.current?.click()}>选择本机密钥文件</button>
    <form id="login" onSubmit={e => {
      e.preventDefault();
      unlock(String(new FormData(e.currentTarget).get('key')).trim());
    }}>
      <label htmlFor="ownerKey">或粘贴管理密钥</label>
      <div className="row">
        <input id="ownerKey" type="password" name="key" placeholder="管理密钥" autoComplete="off" required />
        <button disabled={busy}>{consent ? '查看授权请求' : '打开看板'}</button>
      </div>
      <details>
        <summary>在 PowerShell 里复制密钥</summary>
        <div className="command">
          <code>{command}</code>
          <button type="button" className="link" onClick={async () => {
            try { await navigator.clipboard.writeText(command); setCopied(true); }
            catch { onError('浏览器无法写入剪贴板，请手动复制命令。'); }
          }}>{copied ? '已复制' : '复制命令'}</button>
        </div>
      </details>
    </form>
    <p className="hint">此标签页会记住登录状态，离开时可锁定看板。</p>
  </div>;
}

function CloudLogin({ auth, busy, onError }: LoginProps & { auth: Extract<Auth, { mode: 'firebase' }> }) {
  const [pending, setPending] = useState(false);
  const [external, setExternal] = useState(window.self !== window.top);
  async function login() {
    setPending(true);
    onError('');
    try { await auth.signIn(); }
    catch (error) {
      setExternal(true);
      const cancelled = error && typeof error === 'object' && 'code' in error && error.code === 'auth/popup-closed-by-user';
      onError(cancelled ? '已取消登录窗口，请重试。' : 'Google 登录失败。' + messageOf(error));
    } finally { setPending(false); }
  }
  return <div id="cloudGate">
    <p>使用唯一所有者的 Google 账号登录云端私人看板。其他账号无法访问数据或管理接入。</p>
    <button className="primary" id="googleSignIn" onClick={login} disabled={busy || pending}>使用 Google 账号登录</button>
    {external && <p><a href={location.href} target="_blank" rel="noopener noreferrer">在新浏览器标签页中打开并登录</a></p>}
    <p className="hint">仅验证已配置的所有者身份，应用凭据采用哈希存储，不会在服务端留存明文。</p>
  </div>;
}
