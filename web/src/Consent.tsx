import { useCallback, useState } from 'react';
import { permission, type Access } from './connection';
import { messageOf, type Application, type Client, type Connected, type ConsentChoice } from './request';
import { appName, Loading, useLoad } from './ui';

export function Consent({ uid, client, apps }: { uid: string; client: Client; apps: Application[] }) {
  const load = useCallback((signal: AbortSignal) => client.consentDetails(uid, signal), [client, uid]);
  const { data, error, reload } = useLoad(load);
  const [id, setId] = useState('');
  const [name, setName] = useState<string>();
  const [access, setAccess] = useState<Access>('post');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const active = apps.filter((app): app is Connected => app.state === 'active');
  const selected = active.find(app => String(app.id) === id);

  async function finish(choice: ConsentChoice) {
    if (busy) return;
    setBusy(true);
    setFailure('');
    try {
      const { redirect } = await client.consent(uid, choice);
      if (client.signal.aborted) return;
      const resume = new URL(redirect, location.origin);
      if (resume.origin !== location.origin || !resume.pathname.startsWith('/oauth/authorize/')) {
        throw new Error('无法返回授权页，请重新连接。');
      }
      location.replace(resume);
    } catch (e) {
      setFailure(messageOf(e));
      setBusy(false);
    }
  }

  if (!data) return <main id="consent"><Loading error={error} reload={reload} /></main>;
  const display = name ?? data.name.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 60);
  return <main id="consent">
    <h1>授权 MCP 连接</h1>
    <p><strong><bdi>{data.name}</bdi></strong> 请求接入你的 Agent Commons。</p>
    <div className="destination">
      {data.clientId.startsWith('https://') && <p>客户端标识　<bdi>{data.clientId}</bdi></p>}
      <p>授权后返回　<bdi>{data.redirectUri}</bdi></p>
    </div>
    <form onSubmit={e => {
      e.preventDefault();
      void finish(selected ? { id: selected.id, access: selected.access } : { name: display.trim(), access });
    }}>
      {!!active.length && <label>应用身份
        <select value={id} onChange={e => setId(e.target.value)} disabled={busy}>
          <option value="">新建应用</option>
          {active.map(app => <option key={app.id} value={app.id}>{appName(app)} · #{app.id}</option>)}
        </select>
      </label>}
      {selected ? <div>
        <strong>{permission[selected.access]}</strong>
        <p>沿用「{appName(selected)}」的权限和历史来源，其他连接继续有效。</p>
      </div> : <>
        <label>应用名称<input value={display} onChange={e => setName(e.target.value)}
          maxLength={60} disabled={busy} required /></label>
        <label>访问权限<select value={access} onChange={e => setAccess(e.target.value as Access)} disabled={busy}>
          {Object.entries(permission).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select></label>
      </>}
      {failure && <p role="alert" className="error">{failure}</p>}
      <div className="row">
        <button className="primary" disabled={busy || (!selected && !display.trim())}>允许接入</button>
        <button type="button" onClick={() => finish({ deny: true })} disabled={busy}>拒绝</button>
      </div>
    </form>
  </main>;
}
