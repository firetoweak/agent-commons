import { useEffect, useState, type ReactNode } from 'react';
import { messageOf, type Client, type Source } from './request';

export type PanelProps = { client: Client; notify(message: string): void };
export type HistoryProps = { onHistory(id: number): void };
export const appName = (app: Source) => app.alias || app.name;
export const states = { pending: '待批准', active: '已接入', paused: '已暂停' };
export const stamp = (value: string) => value.slice(0, 16).replace('T', ' ') + ' UTC';
export const count = (value: number) => value.toLocaleString('zh-CN');

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return <div className="empty"><h2>{title}</h2>{children}</div>;
}

export function Table<T extends { id: number }>({ headings, rows, cells }: {
  headings: string[];
  rows: T[];
  cells(row: T): ReactNode[];
}) {
  return <table>
    <thead><tr>{headings.map(text => <th scope="col" key={text}>{text}</th>)}</tr></thead>
    <tbody>{rows.map(row => <tr key={row.id} onClick={event => {
      if ((event.target as Element).closest('a,button') || window.getSelection()?.toString()) return;
      event.currentTarget.querySelector<HTMLElement>('a,button:not(.danger)')?.click();
    }}>
      {cells(row).map((cell, i) => <td key={headings[i]}>{cell}</td>)}
    </tr>)}</tbody>
  </table>;
}

export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setData(undefined);
    load(signal).then(value => {
      if (!signal.aborted) setData(value);
    }, reason => {
      if (!signal.aborted) setError(messageOf(reason));
    });
    return () => controller.abort();
  }, [load, version]);
  return { data, error, reload: () => setVersion(v => v + 1) };
}

export function Loading({ error, reload }: { error: string; reload(): void }) {
  return error ? <div role="alert" className="row error">
    {error}<button onClick={reload}>重试</button>
  </div> : <p role="status">正在加载…</p>;
}
