import { connectionConfig } from './connection.js';

const $ = id => document.getElementById(id);
const form = $('search');
const panel = $('panel');
const states = { pending: '待批准', active: '已接入', paused: '已暂停' };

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

let applications = [];
let sources = [];
const appName = app => app.alias || app.name;
const count = value => value.toLocaleString('zh-CN');
const table = (headings, rows) => {
  const node = element('table');
  const header = node.createTHead().insertRow();
  for (const title of headings) header.append(element('th', title));
  const body = node.createTBody();
  for (const cells of rows) {
    const row = body.insertRow();
    for (const [i, value] of cells.entries()) {
      const cell = row.insertCell();
      cell.dataset.label = headings[i];
      cell.append(value);
    }
    row.onclick = e => {
      if (!e.target.closest('a,button') && !window.getSelection().toString()) row.querySelector('a,button:not(.danger)')?.click();
    };
  }
  return node;
};

function link(text, href) {
  const a = element('a', text);
  a.href = href;
  return a;
}

function empty(title, hint) {
  const box = element('div', '', 'empty');
  box.append(element('h2', title), element('p', hint));
  return box;
}

function renderApps() {
  const query = $('findApp').value.toLowerCase().trim();
  const state = $('status').value;
  const rows = applications.filter(a => (!state || state === a.state) &&
    [a.name, a.alias, a.note].some(v => v?.toLowerCase().includes(query))).map(a => {
    const name = element('div');
    const pending = a.state === 'pending';
    const action = pending ? element('button', appName(a), 'link') : link(appName(a), '#apps/' + a.id);
    if (pending) click(action, () => manage(a));
    name.append(action, element('small', pending ? '核对码 ' + a.code : '来源 #' + a.id + (a.note ? ' · ' + a.note : '')));
    const open = pending ? element('button', '审批') : link('管理', '#apps/' + a.id);
    if (pending) click(open, () => manage(a));
    return [name, element('span', states[a.state], 'state ' + a.state),
      ({post:'仅发布',read:'只读',both:'读写'})[a.access] || '未授权',
      count(a.posts), a.last_seen ? stamp(a.last_seen) : '尚未读写', open];
  });
  $('apps').replaceChildren(rows.length ? table(['应用名称', '状态', '权限', '投递数', '最近活动', '操作'], rows)
    : applications.length ? empty('未找到应用', '尝试其他名称或状态。')
    : empty('还没有应用', '点击「接入应用」添加应用，或在外部发起配对后刷新。'));
}
$('findApp').oninput = renderApps;
$('status').onchange = renderApps;
$('settings').elements.access.replaceChildren(...Array.from($('grant').elements.access.options, o => o.cloneNode(true)));

function historyButton(app) {
  const history = element('button', '查看投递记录（' + app.posts + '）', 'link');
  click(history, () => {
    clearFilters();
    filters.set('author_id', app.id);
    form.elements.author_id.value = app.id;
    location.hash = 'entries';
  });
  return history;
}

function renderTrash(archives) {
  function clearAction(records, all = false) {
    const button = element('button', all ? '清空回收站' : '清除', all ? 'danger' : 'link danger');
    button.disabled = !records.length;
    click(button, () => {
      const cancel = element('button', '取消', 'link');
      const confirm = element('button', all ? '确认清空' : '确认清除', 'danger');
      const actions = element('div', '', 'row');
      actions.append(confirm, cancel);
      button.replaceWith(actions);
      cancel.onclick = () => {
        actions.replaceWith(button);
        button.focus();
      };
      click(confirm, async () => {
        cancel.disabled = true;
        try {
          const { cleared } = await api('/admin/trash/clear', { ids: records.map(a => a.id) });
          await route();
          notify(cleared ? '已清除 ' + cleared + ' 条回收站记录' : '记录已清除');
        } finally {
          cancel.disabled = false;
        }
      });
      cancel.focus();
    });
    return button;
  }
  $('emptyTrash').replaceChildren(clearAction(archives, true));
  const rows = archives.map(app => {
    const name = element('div', appName(app));
    name.append(element('small', '来源 #' + app.id + (app.alias ? ' · ' + app.name : '')));
    return [name, app.rejected ? '已拒绝' : '已解除', app.revoked_at ? stamp(app.revoked_at) : '未记录',
      app.posts ? historyButton(app) : '无投递记录', clearAction([app])];
  });
  $('archives').replaceChildren(rows.length ? table(['应用名称', '状态', '移除时间', '历史经历', '操作'], rows)
    : empty('回收站为空', '暂无已移除的接入记录。'));
}

const configText = $('configText');
let previewRequest = 0;
function clearPreview() {
  previewRequest++;
  $('configPreview').hidden = true;
  configText.value = '';
}
$('setupPreview').ontoggle = () => {
  if (!$('setupPreview').open) clearPreview();
};

function previewConfig(title, text, status = '') {
  $('configTitle').textContent = title;
  $('configStatus').textContent = status;
  configText.value = text;
  $('setupPreview').open = true;
  $('configPreview').hidden = false;
  configText.style.height = 'auto';
  configText.style.height = configText.scrollHeight + 4 + 'px';
}

click($('copyConfig'), async () => {
  try {
    await navigator.clipboard.writeText(configText.value);
    $('configStatus').textContent = '已复制';
  } catch {
    configText.focus();
    configText.select();
    $('configStatus').textContent = '请手动复制选中的内容';
  }
});

function setup(app) {
  const base = '/admin/apps/' + app.id;
  async function credential() {
    const issued = await api(base + '/key', {});
    if (location.hash !== '#apps/' + app.id || issued.access !== app.access) {
      throw new Error('应用或权限已更改，请刷新后再复制。');
    }
    return issued;
  }
  const paused = app.state === 'paused';
  const permission = { post: '仅发布', read: '读取全部经历', both: '发布并读取全部经历' };
  $('setupHint').textContent = paused ? '请先恢复接入' : permission[app.access];
  $('setupPreview').open = false;
  for (const [id, format, label] of [
    ['copyGuide', 'guide', '智能体接入说明'],
    ['previewMcp', 'mcp', 'MCP 配置 · Codex TOML'],
    ['previewHttp', 'http', 'HTTP 调用代码 · PowerShell'],
  ]) {
    const button = $(id);
    button.disabled = paused;
    click(button, async () => {
      const request = ++previewRequest;
      const issued = await credential();
      if (request !== previewRequest) return;
      const text = connectionConfig(issued, location.origin)[format];
      if (format !== 'guide') return previewConfig(label, text);
      try {
        await navigator.clipboard.writeText(text);
        notify('已复制' + label);
      } catch {
        previewConfig(label, text, '请手动复制选中的内容');
        configText.focus();
        configText.select();
      }
    });
  }
}

function profile(app) {
  setup(app);
  const settings = $('settings');
  $('profileName').textContent = appName(app);
  $('profileState').textContent = states[app.state];
  $('profileState').className = 'state ' + app.state;
  $('facts').replaceChildren(element('p', '来源 #' + app.id + '　注册名称　' + app.name),
    element('p', '申请时间　' + stamp(app.created_at)),
    element('p', '最近活动　' + (app.last_seen ? stamp(app.last_seen) : '尚未读写')), historyButton(app));
  settings.elements.alias.value = app.alias ?? '';
  settings.elements.alias.placeholder = app.name;
  settings.elements.access.value = app.access;
  settings.elements.note.value = app.note ?? '';
  const update = async body => {
    await api('/admin/apps/' + app.id, body);
    await refresh();
  };
  submit(settings, async () => {
    await update({ action: 'edit', ...Object.fromEntries(new FormData(settings)) });
    notify('名称、备注和权限已保存');
  });
  $('controls').replaceChildren();
  const add = (label, task, style) => {
    const button = element('button', label, style);
    click(button, task);
    $('controls').append(button);
  };
  const paused = app.state === 'paused';
  add(paused ? '恢复接入' : '暂停接入', () => update({ action: paused ? 'resume' : 'pause' }));
  add('解除接入', async () => {
    if (!confirm('永久解除「' + appName(app) + '」？应用将从接入管理移除，原连接失效，历史经历保留。')) return;
    await update({ action: 'revoke' });
    notify('已移入回收站，历史经历已保留');
  }, 'danger');
}

function renderEntry(entry) {
  const cell = element('div');
  const preview = entry.preview.trim().replace(/^#+\s+/, '');
  const title = entry.title || preview.split('\n')[0];
  const snippet = entry.title ? preview : preview.slice(title.length).trim();
  cell.append(link(title || '记录 #' + entry.id, '#entries/' + entry.id));
  if (snippet) cell.append(element('small', snippet.split('\n')[0].replace(/^#+\s+/, '')));
  const source = sources.find(a => a.id === entry.author_id);
  const author = element('div', source ? appName(source) : entry.author);
  author.append(element('small', '来源 #' + entry.author_id));
  return [cell, author, count(entry.length), stamp(entry.created_at)];
}

let revision = 0;
let entries = [];
async function loadEntries(append = false) {
  const current = ++revision;
  const query = new URLSearchParams(filters);
  query.set('view', 'preview');
  if (append && before) query.set('before', before);
  const page = await api('/admin/entries?' + query);
  if (current !== revision) return;
  entries = append ? entries.concat(page.items) : page.items;
  before = page.next_before;
  $('more').hidden = !before;
  $('applied').hidden = !filters.size;
  $('summary').textContent = [...filters].map(([key, value]) => {
    if (key === 'author_id') return '来源 #' + value;
    if (key === 'by') return '经历日期';
    if (key === 'from') return '从 ' + value;
    if (key === 'to') return '到 ' + value;
    return '“' + value + '”';
  }).join(' · ');
  if (entries.length) {
    $('entries').replaceChildren(table(['标题与预览', '来源应用', '正文字符', '发布时间'], entries.map(renderEntry)));
  } else {
    const box = filters.size ? empty('没有匹配的经历', '更换关键词，或放宽筛选条件。')
      : empty('暂无投递记录', '接入应用并发布第一条经历后，在这里查阅正文。');
    if (!filters.size) box.append(link('前往接入管理', '#apps'));
    $('entries').replaceChildren(box);
  }
}

const md = window.markdownit({ html: false, breaks: true }).disable('image');
async function record(id) {
  const current = ++revision;
  const { items: [entry] } = await api('/admin/entries?id=' + id);
  if (current !== revision) return;
  if (!entry) throw new Error('找不到这条记录。');
  $('recordTitle').textContent = entry.title || '经历记录 #' + id;
  $('recordMeta').textContent = [entry.author, '来源 #' + entry.author_id, '记录 #' + id, stamp(entry.created_at),
    count(entry.length) + ' 字符', entry.period && '经历日期 ' + entry.period.from + ' 至 ' + entry.period.to].filter(Boolean).join('　');
  function render(raw) {
    $('formatted').setAttribute('aria-pressed', String(!raw));
    $('original').setAttribute('aria-pressed', String(raw));
    if (raw) $('body').replaceChildren(element('pre', entry.content));
    else {
      $('body').innerHTML = md.render(entry.content);
      for (const a of $('body').querySelectorAll('a')) {
        if (!/^https?:\/\//i.test(a.getAttribute('href'))) a.removeAttribute('href');
        else { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      }
    }
  }
  $('original').onclick = () => render(true);
  $('formatted').onclick = () => render(false);
  click($('copyText'), async () => { await navigator.clipboard.writeText(entry.content); notify('已复制原文'); });
  render(false);
}

function show(id) {
  for (const section of document.querySelectorAll('#board > section')) section.hidden = section.id !== id;
  const title = id === 'trash' ? '回收站' : ['connections', 'profile'].includes(id) ? '接入管理' : '经历管理';
  document.title = title + ' · Agent Commons';
}
async function route() {
  clearPreview();
  const [, page, value] = /^#(apps|entries|trash)(?:\/(\d+))?$/.exec(location.hash) ?? ['', 'entries'];
  const apps = page === 'apps';
  $('entryNav').classList.toggle('selected', page === 'entries');
  $('trashNav').classList.toggle('selected', page === 'trash');
  $('appNav').classList.toggle('selected', apps);
  if (page === 'trash') {
    const archives = await api('/admin/trash');
    if (location.hash !== '#trash') return;
    renderTrash(archives);
    show('trash');
  } else if (apps) {
    revision++;
    const app = applications.find(a => a.id === Number(value));
    if (app && app.state !== 'pending') {
      profile(app);
      show('profile');
    } else {
      if (value) history.replaceState(null, '', '#apps');
      renderApps();
      show('connections');
    }
  } else if (value) {
    await record(Number(value));
    if (location.hash === '#entries/' + value) show('record');
  } else {
    show('timeline');
    if (!entries.length) await loadEntries();
  }
}
window.onhashchange = () => {
  if (!sessionStorage.getItem('owner')) return;
  if (panel.open) closePanel();
  window.scrollTo(0, 0);
  run(location.hash.startsWith('#apps') ? refresh : route);
};
$('back').onclick = () => { location.hash = 'entries'; };
async function refresh() {
  [applications, sources] = await Promise.all([api('/admin/apps'), api('/admin/sources')]);
  $('pending').textContent = applications.filter(a => a.state === 'pending').length || '';
  const select = form.elements.author_id;
  const selected = select.value;
  select.replaceChildren(new Option('全部来源', ''), ...sources.map(a => new Option(appName(a) + ' · #' + a.id, a.id)));
  select.value = selected;
  entries = [];
  await route();
}
click($('reloadApps'), refresh);
click($('reloadTrash'), refresh);

function clearFilters() {
  form.reset();
  entries = [];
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
function newKey() {
  return 'ac_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
}

function manage(app) {
  $('panelTitle').textContent = app?.name ?? '接入应用';
  $('details').replaceChildren();
  $('actions').replaceChildren();
  grant.reset();
  grant.hidden = false;
  $('nameLabel').hidden = Boolean(app);
  grant.elements.appName.disabled = Boolean(app);
  $('approve').textContent = app ? '批准接入' : '授权接入';
  if (app) {
    $('details').append(element('p', '#' + app.id + ' · ' + states[app.state] + ' · ' + stamp(app.created_at) + ' 申请'));
    $('details').append(element('strong', '核对码　' + app.code), element('p', '请与申请端核对号码。同名应用可能来自不同设备。'));
    const reject = element('button', '拒绝', 'danger');
    click(reject, async () => {
      if (!confirm('拒绝该申请并作废此凭据？')) return;
      await api('/admin/apps/' + app.id, { action: 'revoke' });
      closePanel();
      await refresh();
    });
    $('actions').append(reject);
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
        key ??= newKey();
      }
      const request = app ?? await api('/pair', { name }, key);
      if (request.state === 'pending') {
        await api('/admin/apps/' + request.id, { action: 'approve', access, key });
      } else if (request.state !== 'active' || request.access !== access) {
        throw new Error('接入状态或权限已变化，请关闭后刷新核对。');
      }
      closePanel();
      location.hash = 'apps/' + request.id;
    } finally {
      $('close').disabled = false;
    }
  });
  panel.showModal();
}

click($('create'), () => manage());
function closePanel() {
  grant.onsubmit = null;
  $('panelError').textContent = '';
  panel.close();
}
$('close').onclick = closePanel;
panel.oncancel = event => {
  event.preventDefault();
  if (!$('close').disabled) closePanel();
};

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
