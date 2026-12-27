import { createRoot } from 'react-dom/client';
import { App } from './App';
import { loadAuth } from './auth';
import { messageOf } from './request';
import './main.css';

const root = createRoot(document.getElementById('root')!);
root.render(<main id="gate" role="status">正在连接看板…</main>);
try {
  const auth = await loadAuth();
  root.render(<App auth={auth} />);
} catch (error) {
  root.render(<main id="gate">
    <h1>无法打开看板</h1>
    <p role="alert">{messageOf(error)}</p>
    <button onClick={() => location.reload()}>重新连接</button>
  </main>);
}
