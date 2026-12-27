import { useLayoutEffect, useRef, useState } from 'react';
import { McpConnection } from './McpConnection';
import { bearerValue, manualHttp, manualMcp, manualToml, permission, type Access, type Connection } from './connection';
import { messageOf, type Connected } from './request';
import { appName, stamp, states, type HistoryProps, type PanelProps } from './ui';

type ProfileProps = PanelProps & HistoryProps & { app: Connected; refresh(): Promise<void> };
type Draft = { access: Access; alias: string; note: string };

export function ApplicationProfile({ client, notify, app, refresh, onHistory }: ProfileProps) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [copying, setCopying] = useState(false);
  const saved = { access: app.access, alias: app.alias ?? '', note: app.note ?? '' };
  const fields = draft ?? saved;
  const changed = fields.alias.trim() !== saved.alias || fields.access !== saved.access;
  const disabled = busy || copying;
  const paused = app.state === 'paused';

  async function update(action: 'edit' | 'pause' | 'resume' | 'rotate' | 'revoke') {
    if (action === 'rotate' && !confirm('轮换「' + appName(app) + '」的密钥？所有连接将立即失效。OAuth 客户端需要重新授权，手动接入请更新令牌。')) return;
    if (action === 'revoke' && !confirm('永久解除「' + appName(app) + '」？应用将从接入管理移除，原连接失效，历史经历保留。')) return;
    setBusy(true);
    try {
      if (action === 'edit') {
        await client.decide(app.id, { action, ...fields });
        setDraft(null);
        notify('名称、备注和权限已保存');
      } else if (action === 'rotate') {
        await client.decide(app.id, { action });
        notify('密钥已轮换，请重新授权或更新手动令牌。');
      } else {
        await client.decide(app.id, { action });
        if (action === 'revoke') notify('已移入回收站，历史经历已保留');
      }
      await refresh();
    } catch (error) {
      notify(messageOf(error));
    } finally { setBusy(false); }
  }

  return <section id="profile">
    <a href="#apps">返回接入管理</a>
    <div className="heading">
      <h1 id="profileName">{appName(app)}</h1>
      <span className={'state ' + app.state}>{states[app.state]}</span>
    </div>
    <div id="facts">
      <p>来源 #{app.id}　注册名称　{app.name}</p>
      <p>申请时间　{stamp(app.created_at)}</p>
      <p>最近活动　{app.last_seen ? stamp(app.last_seen) : '尚未读写'}</p>
      <button className="link" onClick={() => onHistory(app.id)}>查看投递记录（{app.posts}）</button>
    </div>
    <Setup client={client} notify={notify} app={app} changed={changed}
      disabled={disabled || paused} setCopying={setCopying} key={busy ? 'saving' : changed ? 'draft' : 'saved'} />
    <form id="settings" onSubmit={e => { e.preventDefault(); void update('edit'); }}>
      <label>显示名称
        <input name="alias" maxLength={60} aria-describedby="aliasHint" placeholder={app.name} value={fields.alias}
          disabled={disabled} onChange={e => setDraft({ ...fields, alias: e.target.value })} />
      </label>
      <label>访问权限
        <select name="access" value={fields.access} disabled={disabled}
          onChange={e => setDraft({ ...fields, access: e.target.value as Access })}>
          {Object.entries(permission).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      <small id="aliasHint">保存后，接入说明和所有历史经历的来源都会显示此名称。留空使用注册名。备注仅自己可见。</small>
      <label>备注
        <textarea name="note" rows={2} maxLength={500} value={fields.note} disabled={disabled}
          onChange={e => setDraft({ ...fields, note: e.target.value })} />
      </label>
      <button className="primary" disabled={disabled}>保存更改</button>
    </form>
    <div id="controls" className="row">
      <button disabled={disabled} onClick={() => update(paused ? 'resume' : 'pause')}>{paused ? '恢复接入' : '暂停接入'}</button>
      <button disabled={disabled} onClick={() => update('rotate')}>轮换密钥</button>
      <button className="danger" disabled={disabled} onClick={() => update('revoke')}>解除接入</button>
    </div>
  </section>;
}

const labels = {
  token: '连接令牌', header: 'Authorization 请求头值', generic: '通用 MCP 配置（含令牌）',
  mcp: 'MCP 示例（TOML） · 适用于 Codex', http: 'HTTP 调用代码 · PowerShell',
};
type Format = keyof typeof labels;
const formats: Record<Format, (value: Connection) => string> = {
  token: ({ token }) => token,
  header: ({ token }) => bearerValue(token),
  generic: manualMcp, mcp: manualToml, http: manualHttp,
};

function Setup({ client, app, changed, disabled, setCopying, notify }: PanelProps & {
  app: Connected; changed: boolean; disabled: boolean; setCopying(busy: boolean): void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState<{ format: Format; text: string } | null>(null);
  const [status, setStatus] = useState('');

  useLayoutEffect(() => {
    const box = textArea.current;
    if (!box || !preview) return;
    box.style.height = 'auto';
    box.style.height = box.scrollHeight + 4 + 'px';
    if (preview.format === 'token' || preview.format === 'header') box.select();
  }, [preview]);

  async function show(format: Format) {
    if (changed) return notify('显示名称或权限尚未保存，请先保存更改。');
    setCopying(true);
    setPreview(null);
    setStatus('');
    try {
      const credential = await client.credential(app);
      // 迟到的签发响应不能展示到另一个应用，也不能改写剪贴板。
      if (!details.current?.open || client.signal.aborted || location.hash !== '#apps/' + app.id) return;
      const text = formats[format]({ ...credential, origin: location.origin });
      if (format === 'token' || format === 'header') {
        try {
          await navigator.clipboard.writeText(text);
          notify('已复制' + labels[format]);
          return;
        } catch {
          if (!details.current) return;
          if (!confirm('浏览器无法复制。要显示连接令牌供手动复制吗？请确认屏幕仅自己可见。')) return;
          details.current.open = true;
          setStatus('请手动复制选中的内容');
        }
      }
      if (details.current?.open) setPreview({ format, text });
    } catch (error) {
      if (details.current) notify(messageOf(error));
    } finally { setCopying(false); }
  }

  async function copyPreview() {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.text);
      setStatus('已复制');
    } catch {
      textArea.current?.select();
      setStatus('请手动复制选中的内容');
    }
  }

  return <section id="setup" aria-labelledby="setupHeading">
    <h2 id="setupHeading">接入配置</h2>
    <span id="setupHint">{app.state === 'paused' ? '请先恢复接入' :
      appName(app) + ' · #' + app.id + ' · ' + permission[app.access]}</span>
    <McpConnection notify={notify} app={app} disabled={disabled} changed={changed} />
    <details id="setupPreview" ref={details} onToggle={e => {
      if (!e.currentTarget.open) setPreview(null);
    }}>
      <summary>手动配置 Bearer、请求头或 HTTP</summary>
      <div className="row">
        <button id="copyToken" disabled={disabled} onClick={() => show('token')}>复制连接令牌</button>
        <span>有 Bearer 令牌框时，填入纯令牌。</span>
      </div>
      <div className="row">
        <button disabled={disabled} onClick={() => show('header')}>复制请求头值</button>
        <span>自定义请求头名称填 <code>Authorization</code>，复制的值已含 Bearer 前缀。</span>
      </div>
      <p id="setupNote">{client.oneTimeKeys
        ? '刷新后再次获取令牌或查看示例会签发新令牌。轮换密钥或解除接入会让原连接失效。'
        : '本机令牌可重复使用。轮换密钥或解除接入后，旧令牌失效。'}</p>
      <p>以下配置包含完整令牌。</p>
      <div className="row">
        <button disabled={disabled} aria-controls="configPreview" onClick={() => show('generic')}>查看通用 MCP 配置</button>
        <button disabled={disabled} aria-controls="configPreview" onClick={() => show('mcp')}>查看 MCP 示例（TOML）</button>
        <button disabled={disabled} aria-controls="configPreview" onClick={() => show('http')}>查看 HTTP 调用代码</button>
      </div>
      <div id="configPreview" hidden={!preview}>
        <div className="row">
          <label htmlFor="configText" id="configTitle">{preview && labels[preview.format]}</label>
          <span id="configStatus" role="status">{status}</span>
          <button className="primary" onClick={copyPreview} disabled={disabled}>复制</button>
        </div>
        <textarea ref={textArea} id="configText" readOnly spellCheck={false} value={preview?.text ?? ''} />
      </div>
    </details>
  </section>;
}
