import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf, type Client, type Page, type Preview } from './request';
import { appName, count, Empty, Loading, stamp, Table, useLoad, type PanelProps } from './ui';

type Props = PanelProps & {
  id: number | null;
  filters: URLSearchParams;
  onFilter(filters: URLSearchParams): void;
  refreshApps(): Promise<void>;
};

export function Entries({ id, filters, onFilter, client, notify, refreshApps }: Props) {
  const [page, setPage] = useState<Page<Preview>>();
  const [error, setError] = useState('');
  const [moreBusy, setMoreBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const request = useRef<AbortController | null>(null);

  // 列表与详情共用同一次浏览。返回时保留已加载的页，直达详情时不读列表。
  useEffect(() => {
    if (id || page) return;
    const controller = new AbortController();
    setError('');
    client.previews(filters, controller.signal).then(data => {
      if (!controller.signal.aborted) setPage(data);
    }, error => {
      if (!controller.signal.aborted) setError(messageOf(error));
    });
    return () => controller.abort();
  }, [id, client, filters, page]);

  useEffect(() => () => request.current?.abort(), []);

  function search(next: URLSearchParams) {
    request.current?.abort();
    setMoreBusy(false);
    setConfirmId(null);
    setPage(undefined);
    onFilter(next);
  }

  function applyDeleted(deletedId: number) {
    setConfirmId(current => (current === deletedId ? null : current));
    setPage(current => {
      if (!current) return undefined;
      const items = current.items.filter(item => item.id !== deletedId);
      if (!items.length && current.next_before) return undefined;
      return { ...current, items };
    });
    setRevision(n => n + 1);
    void refreshApps();
    notify('已删除记录 #' + deletedId);
  }

  async function removeFromList(targetId: number) {
    setDeletingId(targetId);
    try {
      await client.deleteEntry(targetId);
      if (!client.signal.aborted) applyDeleted(targetId);
    } catch (error) {
      if (!client.signal.aborted) notify(messageOf(error));
    } finally {
      if (!client.signal.aborted) setDeletingId(current => (current === targetId ? null : current));
    }
  }

  async function more() {
    if (!page?.next_before) return;
    const next = new URLSearchParams(filters);
    next.set('before', String(page.next_before));
    const controller = new AbortController();
    request.current = controller;
    setMoreBusy(true);
    try {
      const result = await client.previews(next, controller.signal);
      if (!controller.signal.aborted) setPage({ ...result, items: page.items.concat(result.items) });
    } catch (error) {
      if (!controller.signal.aborted) notify(messageOf(error));
    } finally {
      if (!controller.signal.aborted) setMoreBusy(false);
    }
  }

  return <>
    <section id="timeline" aria-labelledby="historyTitle" hidden={!!id}>
      <div className="heading">
        <h1 id="historyTitle">经历管理</h1>
        <button id="refresh" className="link" onClick={() => {
          search(new URLSearchParams(filters));
          setRevision(n => n + 1);
          void refreshApps();
        }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-1.7 6M20 4v7h-7"/></svg>
          刷新
        </button>
      </div>
      <Search client={client} filters={filters} search={search} revision={revision} notify={notify} />
      <div id="entries">
        {!page ? <Loading error={error} reload={() => search(new URLSearchParams(filters))} /> :
          page.items.length ? <Table headings={['标题与预览', '来源应用', '正文字符', '发布时间', '操作']} rows={page.items} cells={entry => {
            const preview = entry.preview.trim().replace(/^#+\s+/, '');
            const title = entry.title || preview.split('\n')[0];
            const snippet = entry.title ? preview : preview.slice(title.length).trim();
            const busy = deletingId !== null;
            return [
              <div>
                <a href={'#entries/' + entry.id}>{title || '记录 #' + entry.id}</a>
                {snippet && <small>{snippet.split('\n')[0].replace(/^#+\s+/, '')}</small>}
              </div>,
              <div title={entry.author}>{entry.author}<small>来源 #{entry.author_id}</small></div>,
              count(entry.length), stamp(entry.created_at),
              confirmId === entry.id ? <div className="row">
                <button className="danger" disabled={busy} onClick={() => void removeFromList(entry.id)}>确认删除</button>
                <button className="link" autoFocus disabled={busy} onClick={() => setConfirmId(null)}>取消</button>
              </div> : <button className="link danger" disabled={busy} onClick={() => setConfirmId(entry.id)}>删除</button>,
            ];
          }} /> : filters.size ? <Empty title="没有匹配的经历"><p>更换关键词，或放宽筛选条件。</p></Empty> :
          <Empty title="暂无投递记录">
            <p>接入应用并发布第一条经历后，在这里查阅正文。</p>
            <a href="#apps">前往接入管理</a>
          </Empty>}
      </div>
      {page?.next_before && <button id="more" disabled={moreBusy} onClick={more}>加载更多记录</button>}
    </section>
    {id && <RecordView key={id} id={id} client={client} notify={notify} onDeleted={deletedId => {
      applyDeleted(deletedId);
      location.hash = 'entries';
    }} />}
  </>;
}

function Search({ client, filters, search, revision, notify }: PanelProps & {
  filters: URLSearchParams; search(next: URLSearchParams): void; revision: number;
}) {
  const [draft, setDraft] = useState(() => Object.fromEntries(filters));
  // null 表示从未展开，首次展开后保留来源选项和草稿。
  const [expanded, setExpanded] = useState<boolean | null>(null);

  function field(name: string, fallback = '') {
    return {
      name,
      value: draft[name] ?? fallback,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
        setDraft({ ...draft, [name]: e.target.value }),
    };
  }

  const summary = [...filters].map(([key, value]) => {
    if (key === 'author_id') return '来源 #' + value;
    if (key === 'by') return '经历日期';
    if (key === 'from') return '从 ' + value;
    if (key === 'to') return '到 ' + value;
    return '“' + value + '”';
  }).join(' · ');

  return <>
    <form id="search" onSubmit={event => {
      event.preventDefault();
      const next = new URLSearchParams();
      for (const [key, input] of Object.entries(draft)) {
        const value = input.trim();
        if (value && !(key === 'by' && value === 'published')) next.set(key, value);
      }
      const from = next.get('from');
      const to = next.get('to');
      if (from && to && from > to) return notify('结束日不能早于开始日。');
      search(next);
    }}>
      <div className="row">
        <input aria-label="搜索标题或正文" type="search" placeholder="搜索标题或正文"
          {...field('query')} maxLength={200} />
        <button type="button" id="filter" aria-expanded={!!expanded} aria-controls="criteria"
          onClick={() => setExpanded(!expanded)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8h5m4 0h9M3 16h10m4 0h4"/><circle cx="10" cy="8" r="2"/><circle cx="15" cy="16" r="2"/></svg>
          筛选
        </button>
        <button className="primary">查找</button>
      </div>
      <div id="criteria" hidden={!expanded}>
        {expanded !== null && <SourceSelect key={revision} client={client} source={draft.author_id ?? ''}
          change={value => setDraft({ ...draft, author_id: value })} />}
        <label>日期依据<select {...field('by', 'published')}>
          <option value="published">发布日（UTC）</option><option value="occurred">经历日期</option>
        </select></label>
        <label>开始日<input type="date" {...field('from')} /></label>
        <label>结束日<input type="date" {...field('to')} /></label>
      </div>
    </form>
    {summary && <div className="row" id="applied">
      <span id="summary">{summary}</span>
      <button className="link" onClick={() => {
        setDraft({});
        if (expanded) setExpanded(false);
        search(new URLSearchParams());
      }}>清除筛选</button>
    </div>}
  </>;
}

function SourceSelect({ client, source, change }: { client: Client; source: string; change(id: string): void }) {
  const { data, error, reload } = useLoad(client.sources);
  return <div>
    <label>来源
      <select name="author_id" value={source} onChange={e => change(e.target.value)}>
        <option value="">全部来源</option>
        {source && !data?.some(a => String(a.id) === source) && <option value={source}>来源 #{source}</option>}
        {data?.map(app => <option value={app.id} key={app.id}>{appName(app)} · #{app.id}</option>)}
      </select>
    </label>
    {error && <button type="button" onClick={reload}>无法读取来源，点击重试</button>}
  </div>;
}

function RecordView({ id, client, notify, onDeleted }: PanelProps & { id: number; onDeleted(id: number): void }) {
  const [raw, setRaw] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const load = useCallback(async (signal: AbortSignal) => {
    const [entry, { render }] = await Promise.all([client.entry(id, signal), import('./markdown')]);
    return { ...entry, html: render(entry.content) };
  }, [client, id]);
  const { data: entry, error, reload } = useLoad(load);

  async function remove() {
    setDeleting(true);
    try {
      await client.deleteEntry(id);
      if (!client.signal.aborted) onDeleted(id);
    } catch (error) {
      if (!client.signal.aborted) notify(messageOf(error));
    } finally {
      if (!client.signal.aborted) setDeleting(false);
    }
  }

  return <section id="record">
    <button className="link" onClick={() => { location.hash = 'entries'; }}>返回经历列表</button>
    {!entry ? <Loading error={error} reload={reload} /> : <>
      <h1 id="recordTitle">{entry.title || '经历记录 #' + id}</h1>
      <p id="recordMeta">{[entry.author, '来源 #' + entry.author_id, '记录 #' + id, stamp(entry.created_at),
        count(entry.length) + ' 字符', entry.period && '经历日期 ' + entry.period.from + ' 至 ' + entry.period.to].filter(Boolean).join('　')}</p>
      <div className="row">
        <button aria-pressed={!raw} onClick={() => setRaw(false)}>阅读</button>
        <button aria-pressed={raw} onClick={() => setRaw(true)}>原文</button>
        <button className="link" onClick={async () => {
          try { await navigator.clipboard.writeText(entry.content); notify('已复制原文'); }
          catch { notify('无法写入剪贴板，请切换到原文手动复制。'); }
        }}>复制原文</button>
        {confirming ? <>
          <button className="danger" disabled={deleting} onClick={() => void remove()}>确认删除</button>
          <button className="link" autoFocus disabled={deleting} onClick={() => setConfirming(false)}>取消</button>
        </> : <button className="link danger" disabled={deleting} onClick={() => setConfirming(true)}>删除记录</button>}
      </div>
      {raw ? <article id="body"><pre>{entry.content}</pre></article> :
        <article id="body" dangerouslySetInnerHTML={{ __html: entry.html }} />}
    </>}
  </section>;
}
