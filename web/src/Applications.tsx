import { useEffect, useRef, useState } from 'react';
import { McpConnection } from './McpConnection';
import { ApplicationProfile } from './ApplicationProfile';
import { permission, type Access } from './connection';
import { messageOf, type Application, type Client } from './request';
import { appName, count, Empty, stamp, states, Table, type HistoryProps, type PanelProps } from './ui';

type Props = PanelProps & HistoryProps & {
  apps: Application[];
  id: number | null;
  refresh(): Promise<void>;
};

export function Applications({ apps, id, refresh, ...props }: Props) {
  const [query, setQuery] = useState('');
  const [state, setState] = useState('');
  const [grant, setGrant] = useState<Application | 'new' | null>(null);
  const current = apps.find(app => app.id === id && app.state !== 'pending');

  useEffect(() => {
    setGrant(null);
    if (id && !current) location.replace('#apps');
  }, [id, current]);

  if (current && current.state !== 'pending') {
    return <ApplicationProfile {...props} app={current} key={current.id} refresh={refresh} />;
  }

  const term = query.toLowerCase().trim();
  const visible = apps.filter(app => (!state || app.state === state) &&
    [app.name, app.alias, app.note].some(value => value?.toLowerCase().includes(term)));

  return <section id="connections">
    <div className="heading">
      <h1>接入管理</h1>
      <div className="row">
        <button onClick={refresh}>刷新</button>
        <button id="create" onClick={() => setGrant('new')}>手动接入</button>
      </div>
    </div>
    <McpConnection notify={props.notify} />
    <div className="row tools">
      <input type="search" placeholder="搜索应用名称或备注" aria-label="搜索应用" value={query} onChange={e => setQuery(e.target.value)} />
      <select aria-label="接入状态" value={state} onChange={e => setState(e.target.value)}>
        <option value="">全部状态</option>
        {Object.entries(states).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </div>
    <div id="apps">
      {!apps.length ? <Empty title="还没有应用"><p>在浏览器批准连接后，点「刷新」查看应用。</p></Empty> :
        !visible.length ? <Empty title="未找到应用"><p>尝试其他名称或状态。</p></Empty> :
        <Table headings={['应用名称', '状态', '权限', '投递数', '最近活动', '操作']} rows={visible} cells={app => {
          const pending = app.state === 'pending';
          const link = '#apps/' + app.id;
          return [
            <div>
              {pending ? <button className="link" onClick={() => setGrant(app)}>{appName(app)}</button>
                : <a href={link}>{appName(app)}</a>}
              <small>{pending ? '核对码 ' + app.code : '来源 #' + app.id + (app.note ? ' · ' + app.note : '')}</small>
            </div>,
            <span className={'state ' + app.state}>{states[app.state]}</span>,
            app.access ? { post: '仅发布', read: '只读', both: '读写' }[app.access] : '未授权',
            count(app.posts), app.last_seen ? stamp(app.last_seen) : '尚未读写',
            pending ? <button onClick={() => setGrant(app)}>审批</button> : <a href={link}>管理</a>,
          ];
        }} />}
    </div>
    {grant && <GrantDialog app={grant === 'new' ? null : grant} client={props.client}
      close={() => setGrant(null)} refresh={refresh} />}
  </section>;
}

function GrantDialog({ app, client, close, refresh }: {
  app: Application | null; client: Client; close(): void; refresh(): Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [register] = useState(client.registration);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, []);

  async function run(action: () => Promise<number | void>) {
    setBusy(true);
    setError('');
    try {
      const target = await action();
      await refresh();
      if (!dialog.current?.open) return;
      close();
      if (target) location.hash = 'apps/' + target;
    } catch (error) {
      setError(messageOf(error));
    } finally { setBusy(false); }
  }

  async function approve(form: FormData) {
    const access = form.get('access') as Access;
    const name = String(form.get('appName') ?? '').trim();
    if (app) {
      await client.decide(app.id, { action: 'approve', access });
      return app.id;
    }
    if (!name) throw new Error('请填写应用名称。');
    return register(name, access);
  }

  return <dialog ref={dialog} id="panel" aria-labelledby="panelTitle" onCancel={e => {
    e.preventDefault();
    if (!busy) close();
  }}>
    <div className="heading">
      <h2 id="panelTitle">{app?.name ?? '手动接入'}</h2>
      <button className="link" disabled={busy} onClick={close}>关闭</button>
    </div>
    {!app && <p>适用于 HTTP 脚本，以及使用 Bearer 令牌或自定义请求头的 MCP 客户端。</p>}
    {app && <>
      <p>#{app.id} · 待批准 · {stamp(app.created_at)} 申请</p>
      <strong>核对码　{app.code}</strong>
      <p>请与申请端核对号码。同名应用可能来自不同设备。</p>
    </>}
    <form id="grant" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void run(() => approve(data));
    }}>
      {!app && <label>应用名称<input name="appName" maxLength={60} placeholder="例如，周末航行日志" required disabled={busy} /></label>}
      <label>允许此应用
        <select name="access" disabled={busy}>
          {Object.entries(permission).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      <button className="primary" disabled={busy}>{app ? '批准接入' : '授权接入'}</button>
    </form>
    {app && <div id="actions">
      <button className="danger" disabled={busy} onClick={() => {
        if (confirm('拒绝该申请并作废此凭据？')) void run(() => client.decide(app.id, { action: 'revoke' }));
      }}>拒绝</button>
    </div>}
    <p id="panelError" role="alert">{error}</p>
  </dialog>;
}
