import { useCallback, useEffect, useRef, useState } from 'react';
import { Applications } from './Applications';
import { Entries } from './Entries';
import { Trash } from './Trash';
import { Loading } from './ui';
import { messageOf, type Application, type Client } from './request';

const titles = { apps: '接入管理', entries: '经历管理', trash: '回收站' };

function readRoute() {
  const match = /^#(apps|entries|trash)(?:\/(\d+))?$/.exec(location.hash);
  return { page: (match?.[1] ?? 'entries') as keyof typeof titles, id: Number(match?.[2]) || null };
}

export function Board({ client, initialApps }: { client: Client; initialApps: Application[] }) {
  const [{ page, id }, setRoute] = useState(readRoute);
  const [apps, setApps] = useState(initialApps);
  const [appsError, setAppsError] = useState('');
  const [filters, setFilters] = useState(new URLSearchParams());
  const [notice, setNotice] = useState('');
  const timer = useRef<number>(undefined);
  const appRequest = useRef<AbortController | null>(null);
  const pending = apps.filter(app => app.state === 'pending').length;

  const notify = useCallback((message: string) => {
    clearTimeout(timer.current);
    setNotice(message);
    timer.current = window.setTimeout(() => setNotice(''), 4500);
  }, []);

  const refreshApps = useCallback(async () => {
    appRequest.current?.abort();
    const controller = new AbortController();
    appRequest.current = controller;
    try {
      const next = await client.apps(controller.signal);
      if (!controller.signal.aborted) {
        setApps(next);
        setAppsError('');
      }
    } catch (error) {
      if (!controller.signal.aborted && !client.signal.aborted) {
        setAppsError(messageOf(error));
        notify('接入状态未同步，请刷新后核对。');
      }
    }
  }, [client, notify]);

  useEffect(() => {
    document.title = titles[page] + ' · Agent Commons';
    function navigate() {
      const next = readRoute();
      if (next.page === 'apps' && page !== 'apps') void refreshApps();
      setRoute(next);
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, [page, refreshApps]);

  useEffect(() => () => {
    clearTimeout(timer.current);
    appRequest.current?.abort();
  }, []);

  function onHistory(author: number) {
    setFilters(new URLSearchParams({ author_id: String(author) }));
    location.hash = 'entries';
  }

  function nav(name: keyof typeof titles) {
    return {
      href: '#' + name,
      className: page === name ? 'selected' : undefined,
      'aria-current': page === name ? 'page' as const : undefined,
    };
  }

  const shared = { client, notify };
  return <main id="board">
    <nav aria-label="管理页面">
      <a {...nav('entries')} id="entryNav">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6l2 3h8v13H4zM4 10h16"/></svg>
        经历管理
      </a>
      <a {...nav('apps')} id="appNav">
        <svg viewBox="0 0 24 24" aria-hidden="true">{[3, 14].flatMap(x => [3, 14].map(y =>
          <rect key={x + '-' + y} x={x} y={y} width="7" height="7" rx="1"/>))}</svg>
        接入管理<span id="pending">{!appsError && pending > 0 && pending}</span>
      </a>
      <a {...nav('trash')} id="trashNav">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
        回收站
      </a>
    </nav>
    {page === 'entries' && <Entries {...shared} id={id} filters={filters} onFilter={setFilters} refreshApps={refreshApps} />}
    {page === 'apps' && (appsError
      ? <section><h1>接入管理</h1><Loading error={appsError} reload={refreshApps} /></section>
      : <Applications {...shared} id={id} apps={apps} refresh={refreshApps} onHistory={onHistory} />)}
    {page === 'trash' && <Trash {...shared} onHistory={onHistory} />}
    <div id="notice" role="status">{notice}</div>
  </main>;
}
