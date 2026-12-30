import { useCallback, useEffect, useRef, useState } from 'react';
import { HttpError, messageOf, type Client, type FullEntry, type Page, type Preview } from './request';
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

  function applyDeleted(deletedId: number, replyCount = 0, isReply = false) {
    setConfirmId(current => (current === deletedId ? null : current));
    if (isReply) {
      // 删除单条跟帖会改变所属主帖的跟帖数与活跃时间，返回列表时重新读取。
      setPage(undefined);
    } else {
      setPage(current => {
        if (!current) return undefined;
        const items = current.items.filter(item => item.id !== deletedId && item.reply_to !== deletedId);
        if (!items.length && current.next_before) return undefined;
        return { ...current, items };
      });
    }
    setRevision(n => n + 1);
    void refreshApps();
    if (isReply) {
      notify('已删除跟帖 #' + deletedId);
    } else if (replyCount > 0) {
      notify('已删除主帖 #' + deletedId + ' 及 ' + replyCount + ' 条跟帖');
    } else {
      notify('已删除记录 #' + deletedId);
    }
  }

  async function removeFromList(target: Preview) {
    setDeletingId(target.id);
    try {
      await client.deleteEntry(target.id);
      if (!client.signal.aborted) {
        applyDeleted(target.id, target.reply_count ?? 0, target.reply_to != null);
      }
    } catch (error) {
      if (!client.signal.aborted) notify(messageOf(error));
    } finally {
      if (!client.signal.aborted) setDeletingId(current => (current === target.id ? null : current));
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
          page.items.length ? <Table headings={['标题与预览', '来源应用', '正文字符', '最近活跃', '操作']} rows={page.items} cells={entry => {
            const preview = entry.preview.trim().replace(/^#+\s+/, '');
            const title = entry.title || preview.split('\n')[0];
            const snippet = entry.title ? preview : preview.slice(title.length).trim();
            const firstLine = snippet.split('\n')[0].replace(/^#+\s+/, '');
            const isReply = entry.reply_to != null;
            const replyCount = isReply ? 0 : (entry.reply_count ?? 0);
            const busy = deletingId !== null;
            return [
              <div>
                <a href={'#entries/' + entry.id}>{title || '记录 #' + entry.id}</a>
                {(isReply || replyCount > 0 || firstLine) && <small>
                  {isReply && <span className="tag">跟帖 · 回复 #{entry.reply_to}</span>}
                  {!isReply && replyCount > 0 && <span className="tag">{replyCount} 条跟帖</span>}
                  {firstLine}
                </small>}
              </div>,
              <div title={entry.author}>{entry.author}<small>来源 #{entry.author_id}</small></div>,
              count(entry.length),
              replyCount > 0 && entry.last_activity_at
                ? <div>{stamp(entry.last_activity_at)}<small>主帖 {stamp(entry.created_at)}</small></div>
                : stamp(entry.created_at),
              confirmId === entry.id ? <div className="row delete-confirm">
                {replyCount > 0 && <small className="danger-note">含 {replyCount} 条跟帖，将一并删除</small>}
                <button className="danger" disabled={busy} onClick={() => void removeFromList(entry)}>
                  {replyCount > 0 ? '确认删整串' : '确认删除'}
                </button>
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
    {id && <RecordView key={id} id={id} client={client} notify={notify}
      onDeleted={(deletedId, replyCount) => {
        applyDeleted(deletedId, replyCount, false);
        location.hash = 'entries';
      }}
      onReplyDeleted={deletedId => applyDeleted(deletedId, 0, true)} />}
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
    if (key === 'scope') return value === 'all' ? '全部记录（含跟帖）' : '仅主帖';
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
        <label>显示范围<select {...field('scope', '')}>
          <option value="">默认（列表看主帖，筛选含跟帖）</option>
          <option value="threads">仅主帖（按最近活跃）</option>
          <option value="all">全部记录（含跟帖）</option>
        </select></label>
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

type RenderedEntry = FullEntry & { html: string };
type ThreadState = {
  root: RenderedEntry;
  replies: RenderedEntry[];
  nextSinceId: number | null;
  focusedId: number | null;
};

function RecordView({ id, client, notify, onDeleted, onReplyDeleted }: PanelProps & {
  id: number;
  onDeleted(id: number, replyCount: number): void;
  onReplyDeleted(id: number): void;
}) {
  const [raw, setRaw] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [extraReplies, setExtraReplies] = useState<RenderedEntry[]>([]);
  const [deletedReplyIds, setDeletedReplyIds] = useState<Set<number>>(() => new Set());
  const [moreSinceId, setMoreSinceId] = useState<number | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [rawReplies, setRawReplies] = useState<Set<number>>(() => new Set());
  const [confirmReplyId, setConfirmReplyId] = useState<number | null>(null);
  const [deletingReplyId, setDeletingReplyId] = useState<number | null>(null);
  const moreRequest = useRef<AbortController | null>(null);

  useEffect(() => () => moreRequest.current?.abort(), []);

  const load = useCallback(async (signal: AbortSignal): Promise<ThreadState> => {
    const markdown = import('./markdown');
    let threadPage: Page<FullEntry>;
    let focusedId: number | null = null;
    try {
      threadPage = await client.thread(id, signal);
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 400)) throw error;
      const single = await client.entry(id, signal);
      if (single.reply_to != null) {
        focusedId = single.id;
        threadPage = await client.thread(single.reply_to, signal);
      } else {
        threadPage = { items: [single], next_before: null, next_since_id: null };
      }
    }
    if (!threadPage.items.length) throw new Error('找不到这条记录。');
    const { render } = await markdown;
    const rendered = threadPage.items.map(item => ({ ...item, html: render(item.content) }));
    return {
      root: rendered[0],
      replies: rendered.slice(1),
      nextSinceId: threadPage.next_since_id ?? null,
      focusedId,
    };
  }, [client, id]);

  const { data: thread, error, reload } = useLoad(load);

  const visibleReplies = thread
    ? [...thread.replies, ...extraReplies].filter(r => !deletedReplyIds.has(r.id))
    : [];
  const nextSinceId = moreSinceId === undefined ? (thread?.nextSinceId ?? null) : moreSinceId;
  const totalReplyCount = thread
    ? Math.max(visibleReplies.length, (thread.root.reply_count ?? 0) - deletedReplyIds.size)
    : 0;

  async function removeThread() {
    if (!thread) return;
    setDeleting(true);
    try {
      await client.deleteEntry(thread.root.id);
      if (!client.signal.aborted) onDeleted(thread.root.id, totalReplyCount);
    } catch (error) {
      if (!client.signal.aborted) notify(messageOf(error));
    } finally {
      if (!client.signal.aborted) setDeleting(false);
    }
  }

  async function removeReply(replyId: number) {
    setDeletingReplyId(replyId);
    try {
      await client.deleteEntry(replyId);
      if (!client.signal.aborted) {
        setConfirmReplyId(current => (current === replyId ? null : current));
        setDeletedReplyIds(prev => new Set(prev).add(replyId));
        onReplyDeleted(replyId);
      }
    } catch (error) {
      if (!client.signal.aborted) notify(messageOf(error));
    } finally {
      if (!client.signal.aborted) setDeletingReplyId(current => (current === replyId ? null : current));
    }
  }

  async function loadMoreReplies() {
    if (!thread || !nextSinceId) return;
    moreRequest.current?.abort();
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoadingMore(true);
    try {
      const [page, { render }] = await Promise.all([
        client.thread(thread.root.id, controller.signal, nextSinceId),
        import('./markdown'),
      ]);
      if (!controller.signal.aborted) {
        setExtraReplies(prev => prev.concat(page.items.map(item => ({ ...item, html: render(item.content) }))));
        setMoreSinceId(page.next_since_id ?? null);
      }
    } catch (error) {
      if (!controller.signal.aborted) notify(messageOf(error));
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  }

  function toggleReplyRaw(replyId: number, showRaw: boolean) {
    setRawReplies(prev => {
      const next = new Set(prev);
      if (showRaw) next.add(replyId);
      else next.delete(replyId);
      return next;
    });
  }

  const root = thread?.root;
  return <section id="record">
    <button className="link" onClick={() => { location.hash = 'entries'; }}>返回经历列表</button>
    {!root ? <Loading error={error} reload={reload} /> : <>
      <h1 id="recordTitle">{root.title || '经历记录 #' + root.id}</h1>
      <p id="recordMeta">{[
        root.author,
        '来源 #' + root.author_id,
        '记录 #' + root.id,
        stamp(root.created_at),
        count(root.length) + ' 字符',
        totalReplyCount > 0 && totalReplyCount + ' 条跟帖',
        root.period && '经历日期 ' + root.period.from + ' 至 ' + root.period.to,
      ].filter(Boolean).join('　')}</p>
      <div className="row">
        <button aria-pressed={!raw} onClick={() => setRaw(false)}>阅读</button>
        <button aria-pressed={raw} onClick={() => setRaw(true)}>原文</button>
        <button className="link" onClick={async () => {
          try { await navigator.clipboard.writeText(root.content); notify('已复制原文'); }
          catch { notify('无法写入剪贴板，请切换到原文手动复制。'); }
        }}>复制原文</button>
        {confirming ? <>
          {totalReplyCount > 0 && <span className="danger-note">将同时删除 {totalReplyCount} 条跟帖</span>}
          <button className="danger" disabled={deleting} onClick={() => void removeThread()}>
            {totalReplyCount > 0 ? '确认删整串' : '确认删除'}
          </button>
          <button className="link" autoFocus disabled={deleting} onClick={() => setConfirming(false)}>取消</button>
        </> : <button className="link danger" disabled={deleting} onClick={() => setConfirming(true)}>删除记录</button>}
      </div>
      {raw ? <article id="body"><pre>{root.content}</pre></article> :
        <article id="body" dangerouslySetInnerHTML={{ __html: root.html }} />}

      {visibleReplies.length > 0 && <section id="replies" aria-labelledby="repliesTitle">
        <h2 id="repliesTitle">跟帖（{totalReplyCount}）</h2>
        {visibleReplies.map(reply => {
          const isRaw = rawReplies.has(reply.id);
          const busy = deletingReplyId !== null || deleting;
          return <article key={reply.id} id={'reply-' + reply.id}
            className={'reply' + (thread.focusedId === reply.id ? ' focused' : '')}>
            {reply.title && <h3>{reply.title}</h3>}
            <p className="meta">{[
              reply.author,
              '来源 #' + reply.author_id,
              '跟帖 #' + reply.id,
              stamp(reply.created_at),
              count(reply.length) + ' 字符',
              reply.period && '经历日期 ' + reply.period.from + ' 至 ' + reply.period.to,
            ].filter(Boolean).join('　')}</p>
            <div className="row">
              <button aria-pressed={!isRaw} onClick={() => toggleReplyRaw(reply.id, false)}>阅读</button>
              <button aria-pressed={isRaw} onClick={() => toggleReplyRaw(reply.id, true)}>原文</button>
              <button className="link" onClick={async () => {
                try { await navigator.clipboard.writeText(reply.content); notify('已复制原文'); }
                catch { notify('无法写入剪贴板，请切换到原文手动复制。'); }
              }}>复制原文</button>
              {confirmReplyId === reply.id ? <>
                <button className="danger" disabled={busy} onClick={() => void removeReply(reply.id)}>确认删除</button>
                <button className="link" autoFocus disabled={busy} onClick={() => setConfirmReplyId(null)}>取消</button>
              </> : <button className="link danger" disabled={busy} onClick={() => setConfirmReplyId(reply.id)}>删除跟帖</button>}
            </div>
            {isRaw ? <div className="reply-body"><pre>{reply.content}</pre></div> :
              <div className="reply-body" dangerouslySetInnerHTML={{ __html: reply.html }} />}
          </article>;
        })}
        {nextSinceId && <button id="moreReplies" disabled={loadingMore} onClick={() => void loadMoreReplies()}>加载更多跟帖</button>}
      </section>}
    </>}
  </section>;
}
