import { useState } from 'react';
import { agentGuide } from './connection';
import type { Connected } from './request';
import { appName, type PanelProps } from './ui';

type Props = Pick<PanelProps, 'notify'> & { app?: Connected; disabled?: boolean; changed?: boolean };

export function McpConnection({ notify, app, disabled, changed }: Props) {
  const [manual, setManual] = useState('');
  const origin = location.origin;
  const address = origin + '/mcp';

  async function copy(guide: boolean) {
    if (guide && changed) return notify('显示名称或权限尚未保存，请先保存更改。');
    const value = guide ? agentGuide(app
      ? { origin, id: app.id, displayName: appName(app), access: app.access }
      : { origin }) : address;
    setManual('');
    try {
      await navigator.clipboard.writeText(value);
      notify(guide ? '已复制接入说明' : '已复制 MCP 地址');
    } catch {
      setManual(value);
    }
  }

  return <div className="mcp-connection">
    <div className="row">
      <code>{address}</code>
      <button className="primary" disabled={disabled} onClick={() => copy(false)}>复制 MCP 地址</button>
      <button id="copyGuide" disabled={disabled} onClick={() => copy(true)}>复制给智能体</button>
    </div>
    <p>在客户端添加远程 MCP。如需选择认证方式，选 OAuth。在浏览器中{app ? '选择已有应用 #' + app.id + ' 并授权' : '确认应用和权限'}。无需填写令牌。</p>
    {manual && <label>请手动复制
      <textarea id="copyText" readOnly autoFocus onFocus={e => e.target.select()} rows={manual === address ? 2 : 7} value={manual} />
    </label>}
  </div>;
}
