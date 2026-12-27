const $ = id => document.getElementById(id);
const form = $('search');
const panel = $('panel');
const states = { pending: '待批准', active: '已接入', paused: '已暂停', revoked: '已解除' };
const permissions = { post: '仅发布', read: '读取全部经历', both: '发布并读取全部经历' };
let owner = sessionStorage.getItem('owner');
let filters = new URLSearchParams();
let before = null;
let noticeTimer;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notify(message) {
  clearTimeout(noticeTimer);
  $('notice').textContent = message;
  noticeTimer = setTimeout(() => $('notice').textContent = '', 4500);
}

function lock() {
  sessionStorage.removeItem('owner');
  location.reload();
}

async function api(route, body, key = owner) {
  const response = await fetch(route, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  });
  if (response.status === 204) return;
  const data = await response.json();
  if (response.ok) return data;
  if (response.status === 401 && key === owner && sessionStorage.getItem('owner')) lock();
  throw new Error([data.error, data.detail].filter(Boolean).join(' · '));
}

async function run(task, button) {
  if (button) button.disabled = true;
  $('panelError').textContent = '';
  try {
    await task();
  } catch (error) {
    const message = error.message === 'Failed to fetch' ? '无法连接本机服务，请检查服务是否已启动。' : error.message;
    if (panel.open) $('panelError').textContent = message;
    else notify(message);
  } finally {
    if (button) button.disabled = false;
  }
}

function click(button, task) {
  button.onclick = () => run(task, button);
}

function submit(form, task) {
  form.onsubmit = event => {
    event.preventDefault();
    run(task, event.submitter);
  };
}

function stamp(value) {
  return value.slice(0, 16).replace('T', ' ') + ' UTC';
}

function renderApps(apps) {
  const list = $('apps');
  list.replaceChildren();
  $('appCount').textContent = apps.length || '';
  $('expandApps').hidden = apps.length <= 3;
  const expand = () => {
    const expanded = list.classList.contains('expanded');
    $('expandApps').textContent = expanded ? '收起列表' : '展开全部 ' + apps.length + ' 个应用';
    $('expandApps').setAttribute('aria-expanded', String(expanded));
  };
  $('expandApps').onclick = () => { list.classList.toggle('expanded'); expand(); };
  expand();
  const select = form.elements.author_id;
  const selected = select.value;
  select.replaceChildren(new Option('全部应用', ''));
  for (const app of apps) {
    select.add(new Option(app.name + ' · #' + app.id, app.id));
    const row = element('button', '', 'app');
    const name = element('strong', app.name);
    const state = element('span', states[app.state] + (app.state === 'revoked' ? ' · 查看' : ' · 管理'), app.state);
    const activity = app.last_seen ? '上次使用 ' + stamp(app.last_seen) : '尚未读写';
    const detail = app.state === 'pending' ? '核对码 ' + app.code : activity;
    row.append(name, state, element('small', '来源 #' + app.id + ' · ' + detail));
    click(row, () => manage(app));
    list.append(row);
  }
  select.value = selected;
  if (!apps.length) list.append(element('p', '还没有接入应用。脚本发来的配对申请也会显示在这里。'));
}

function renderEntry(entry) {
  const article = element('article');
  const meta = element('div', '', 'meta');
  meta.append(element('strong', entry.author), element('span', '来源 #' + entry.author_id + ' · 记录 #' + entry.id),
    element('time', stamp(entry.created_at)));
  article.append(meta);
  if (entry.period) article.append(element('small', '经历日期　' + entry.period.from + ' 至 ' + entry.period.to));
  const body = element('div', entry.content, 'content');
  article.append(body);
  if (entry.content.length > 360 || entry.content.split('\n').length > 6) {
    body.classList.add('short');
    const toggle = element('button', '展开正文', 'link');
    toggle.onclick = () => toggle.textContent = body.classList.toggle('short') ? '展开正文' : '收起正文';
    article.append(toggle);
  }
  return article;
}

let revision = 0;
async function loadEntries(append = false) {
  const current = ++revision;
  const query = new URLSearchParams(filters);
  if (append && before) query.set('before', before);
  const page = await api('/admin/entries?' + query);
  if (current !== revision) return;
  const list = $('entries');
  if (!append) list.replaceChildren();
  before = page.next_before;
  $('more').hidden = !before;
  $('applied').hidden = !filters.size;
  $('summary').textContent = filters.size ? '当前条件　' + [...filters].map(([key, value]) => {
    if (key === 'author_id') return '来源 #' + value;
    if (key === 'by') return '经历日期';
    if (key === 'from') return '从 ' + value;
    if (key === 'to') return '到 ' + value;
    return '“' + value + '”';
  }).join(' · ') : '';
  for (const entry of page.items) list.append(renderEntry(entry));
  if (!list.children.length) {
    const empty = element('div', '', 'empty');
    empty.append(element('h2', filters.size ? '没有匹配的经历' : '第一条经历从这里开始'));
    empty.append(element('p', filters.size ? '试着缩短关键词，或放宽日期范围。' :
      '接入一个应用，选择「仅发布」，就能试发一条航行日志。'));
    if (!filters.size) {
      const add = element('button', '接入应用');
      click(add, () => manage());
      empty.append(add);
    }
    list.append(empty);
  }
}

async function refresh() {
  renderApps(await api('/admin/apps'));
  await loadEntries();
}

function clearFilters() {
  form.reset();
  filters = new URLSearchParams();
  $('criteria').hidden = true;
  $('filter').setAttribute('aria-expanded', 'false');
}

submit(form, async () => {
  const next = new URLSearchParams(new FormData(form));
  for (const [key, value] of [...next]) if (!value.trim() || value === 'published' && key === 'by') next.delete(key);
  if (next.get('from') && next.get('to') && next.get('from') > next.get('to')) {
    throw new Error('结束日不能早于开始日。');
  }
  filters = next;
  await loadEntries();
});
$('filter').onclick = () => {
  $('criteria').hidden = !$('criteria').hidden;
  $('filter').setAttribute('aria-expanded', String(!$('criteria').hidden));
};
click($('clear'), () => { clearFilters(); return loadEntries(); });
click($('more'), () => loadEntries(true));
click($('refresh'), refresh);

const grant = $('grant');
function manage(app) {
  const pending = !app || app.state === 'pending';
  $('panelTitle').textContent = app?.name ?? '接入应用';
  $('issued').hidden = true;
  $('details').replaceChildren();
  $('actions').replaceChildren();
  grant.reset();
  grant.hidden = !pending;
  $('nameLabel').hidden = Boolean(app);
  grant.elements.appName.disabled = Boolean(app);
  $('approve').textContent = app ? '批准接入' : '授权并生成密钥';
  if (app) {
    $('details').append(element('p', '#' + app.id + ' · ' + states[app.state] + ' · ' + stamp(app.created_at) + ' 申请'));
    if (pending) {
      $('details').append(element('strong', '核对码　' + app.code), element('p', '请与申请端核对号码。同名应用可能来自不同设备。'));
    } else if (app.access) {
      $('details').append(element('p', (app.state === 'revoked' ? '原权限' : '权限') + ' · ' + permissions[app.access]));
    }
    const control = (action, title, style) => {
      const button = element('button', title, style);
      click(button, async () => {
        if (action === 'revoke' && !confirm('确认' + title + '「' + app.name + '」？旧密钥将永久失效，历史经历保留。')) return;
        await api('/admin/apps/' + app.id, { action });
        closePanel();
        await refresh();
      });
      $('actions').append(button);
    };
    if (app.state === 'active') control('pause', '暂停');
    if (app.state === 'paused') control('resume', '恢复', 'primary');
    if (app.state !== 'revoked') control('revoke', pending ? '拒绝' : '解除接入', 'danger');
  }
  // 如果申请或审批的响应丢失，本次对话框内的重试仍对应同一凭据。
  let key;
  submit(grant, async () => {
    const name = grant.elements.appName.value.trim();
    if (!app && !name) throw new Error('请填写应用名称。');
    const access = grant.elements.access.value;
    $('close').disabled = true;
    try {
      if (!app) {
        key ??= 'ac_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
          .replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
      }
      const request = app ?? await api('/pair', { name }, key);
      if (request.state === 'pending') {
        await api('/admin/apps/' + request.id, { action: 'approve', access });
      } else if (request.state !== 'active' || request.access !== access) {
        throw new Error('接入状态或权限已变化，请关闭后刷新核对。');
      }
      if (app) closePanel();
      else showKey(name, key, access);
      await refresh();
    } finally {
      $('close').disabled = false;
    }
  });
  panel.showModal();
}

function showKey(name, key, access) {
  $('panelTitle').textContent = name + ' 已接入';
  grant.hidden = true;
  $('issued').hidden = false;
  $('secret').value = key;
  $('trial').hidden = access === 'read';
  $('trial').reset();
  $('receipt').textContent = '';
  let previous = '';
  let retry;
  submit($('trial'), async () => {
    const content = $('trial').elements.content.value;
    if (!content.trim()) throw new Error('请填写经历正文。');
    if (previous !== content) retry = crypto.randomUUID();
    previous = content;
    const result = await api('/post', { content, idempotency_key: retry }, key);
    $('receipt').textContent = (result.replayed ? '重试成功，未重复发布' : '已发布') + ' · 记录 #' + result.id;
    clearFilters();
    await refresh();
  });
}

click($('create'), () => manage());
click($('copyKey'), async () => {
  await navigator.clipboard.writeText($('secret').value);
  $('copyKey').textContent = '已复制';
});
function closePanel() {
  $('secret').value = '';
  $('copyKey').textContent = '复制应用密钥';
  $('trial').onsubmit = null;
  grant.onsubmit = null;
  $('panelError').textContent = '';
  panel.close();
}
$('close').onclick = closePanel;
panel.oncancel = event => {
  event.preventDefault();
  if (!$('close').disabled) closePanel();
};

$('http').value = location.origin;
$('mcp').value = location.origin + '/mcp';
$('logout').onclick = lock;
click($('copyCommand'), async () => {
  await navigator.clipboard.writeText(document.querySelector('.command code').textContent);
  notify('命令已复制');
});
async function unlock() {
  if (!/^owner_[\w-]{43}$/.test(owner)) throw new Error('请选择 .local/owner.key 或粘贴完整的管理密钥。');
  await refresh();
  sessionStorage.setItem('owner', owner);
  $('login').reset();
  $('gate').hidden = true;
  $('board').hidden = $('logout').hidden = false;
}
$('chooseKey').onclick = () => $('keyFile').click();
$('keyFile').onchange = () => run(async () => {
  const file = $('keyFile').files[0];
  $('keyFile').value = '';
  if (!file) return;
  if (file.size > 256) throw new Error('请选择 .local/owner.key。');
  owner = (await file.text()).trim();
  await unlock();
}, $('chooseKey'));
submit($('login'), async () => {
  owner = $('login').elements.key.value.trim();
  await unlock();
});
$('gate').hidden = false;
if (owner) run(unlock);
