import { useState } from 'react';
import { messageOf, type Archive } from './request';
import { appName, Empty, Loading, stamp, Table, useLoad, type HistoryProps, type PanelProps } from './ui';

export function Trash({ client, notify, onHistory }: PanelProps & HistoryProps) {
  const { data, error, reload } = useLoad(client.trash);
  const [selection, setSelection] = useState<number | 'all' | null>(null);
  const [busy, setBusy] = useState(false);

  async function clear() {
    if (!selection || !data) return;
    setBusy(true);
    try {
      const ids = selection === 'all' ? data.map(app => app.id) : [selection];
      const { cleared } = await client.clearTrash(ids);
      setSelection(null);
      reload();
      notify(cleared ? '已清除 ' + cleared + ' 条回收站记录' : '记录已清除');
    } catch (e) {
      notify(messageOf(e));
    } finally { setBusy(false); }
  }

  function action(app?: Archive) {
    const target = app?.id ?? 'all';
    if (selection === target) return <div className="row">
      <button className="danger" disabled={busy} onClick={clear}>{app ? '确认清除' : '确认清空'}</button>
      <button className="link" autoFocus disabled={busy} onClick={() => setSelection(null)}>取消</button>
    </div>;
    return <button className={app ? 'link danger' : 'danger'} disabled={busy || !data?.length}
      onClick={() => setSelection(target)}>{app ? '清除' : '清空回收站'}</button>;
  }

  return <section id="trash">
    <div className="heading">
      <h1>回收站</h1>
      <div className="row">
        <button disabled={busy} onClick={() => { setSelection(null); reload(); }}>刷新</button>
        {action()}
      </div>
    </div>
    <p>清除已解除的应用和已拒绝的申请记录后，历史经历和来源仍会保留。</p>
    <div id="archives">
      {!data ? <Loading error={error} reload={reload} /> :
        data.length === 0 ? <Empty title="回收站为空"><p>暂无已移除的接入记录。</p></Empty> :
        <Table headings={['应用名称', '状态', '移除时间', '历史经历', '操作']} rows={data} cells={app => [
          <div>{appName(app)}<small>来源 #{app.id}{app.alias && ' · ' + app.name}</small></div>,
          app.rejected ? '已拒绝' : '已解除',
          app.revoked_at ? stamp(app.revoked_at) : '未记录',
          app.posts ? <button className="link" onClick={() => onHistory(app.id)}>查看投递记录（{app.posts}）</button> : '无投递记录',
          action(app),
        ]} />}
    </div>
  </section>;
}
