import {
  pages, verdicts, icon, esc, bankList, bankPreview, latest, historyTable, sessionTable,
  alertsList, options, sectionTitle, probeForm, offlineForm, report, guide, empty,
} from './ui.js';
import { enrollForm, readiness, setupHint, setupPage } from './setup.js';

const $ = selector => document.querySelector(selector);
const modal = $('#modal');
const state = {
  banks: [], defaults: {}, records: [], sessions: [], config: {}, alerts: [],
  running: new Map(), errors: {}, historyLimit: 100, sessionsLimit: 20, sessionsLoading: true,
};
const filters = { history: { text: '', verdict: '' }, sessions: { text: '' }, alerts: { status: 'open' } };
let activeReport, offlineResult, offlinePending = false;
let route, ready = false;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  clearTimeout(toast.timeout);
  toast.timeout = setTimeout(() => { el.textContent = ''; }, 5000);
}

async function request(path, body) {
  const res = await fetch('/api/' + path, body == null ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function navigation() {
  const count = state.alerts.filter(a => !a.acknowledged).length;
  $('#nav').innerHTML = Object.entries(pages).map(([key, [symbol, name]]) => {
    const label = { overview: '工作台', offline: '工具' }[key];
    return `${label ? `<div class="nav-label">${label}</div>` : ''}
      <a class="nav-item" href="#${key}" ${key === route ? 'aria-current="page"' : ''} title="${name}">${icon(symbol)}<span>${name}</span>
      ${key === 'alerts' && count ? `<b class="count">${count}</b>` : ''}</a>`;
  }).join('');
  $('#title').textContent = pages[route][1];
  document.title = pages[route][1] + ' · Codex Fingerprint';
}

function tableContent(key) {
  const { records, sessions, running, errors } = state;
  const f = filters[key];
  const preview = route === 'overview';
  const matches = (...parts) => preview || parts.join(' ').toLowerCase().includes(f.text.toLowerCase().trim());
  if (key === 'alerts') {
    return alertsList(state.alerts.filter(a => Boolean(a.acknowledged) === (f.status === 'done')), records);
  }
  if (key === 'sessions') {
    if (state.sessionsLoading) return empty('terminal', '正在读取 Codex 会话…');
    const list = preview ? sessions.slice(0, 4) : sessions.filter(s => matches(s.id, s.name, s.model, s.cwd));
    const more = !preview && sessions.length >= state.sessionsLimit;
    return (list.length || !sessions.length ? sessionTable(list, running, errors.sessions) : empty('search', '未找到符合条件的会话'))
      + (more ? '<button class="more" data-action="more">加载更多会话</button>' : '');
  }
  const entries = records.map((record, index) => ({ record, index }));
  const rows = preview ? entries.slice(0, 5) : entries.filter(({ record: r }) =>
    (!f.verdict || f.verdict === r.verdict) && matches(r.declaredModel, r.predictedModel, r.declared?.threadName, r.declared?.threadId));
  return historyTable(rows, preview)
    + (!preview && records.length >= state.historyLimit ? '<button class="more" data-action="more">加载更多记录</button>' : '');
}

function listPage(key) {
  const f = filters[key];
  const config = state.config;
  const search = `<label class="search">${icon('search')}<input id="search" type="search" value="${esc(f.text)}" placeholder="搜索模型或会话" aria-label="搜索模型或会话"></label>`;
  const controls = {
    sessions: `${search}<span class="sub truncate">默认模型　${esc(config.model || '—')} ${esc(config.reasoningEffort)}</span>`,
    history: `${search}<select id="verdict" aria-label="筛选核验结果">${options([['','全部结果'],...Object.entries(verdicts).map(([code,v]) => [code,v[0]])], f.verdict)}</select>`,
    alerts: `<select id="status" aria-label="筛选告警">${options([['open','待确认'], ['done','已确认']], f.status)}</select>`,
  };
  return `<section class="card"><div class="toolbar">${controls[key]}</div><div id="rows">${tableContent(key)}</div></section>`;
}

function render(force = false) {
  navigation();
  const names = { status: '指纹仓库', sessions: 'Codex 会话', history: '核验记录', alerts: '路由告警' };
  const needsSetup = ['missing', 'disconnected', 'login'].includes(readiness(state));
  const showHint = (route === 'overview' && (!state.records.length || readiness(state) !== 'ready'))
    || (route === 'sessions' && needsSetup);
  $('#errors').innerHTML = Object.entries(state.errors).filter(([key]) => key !== 'sessions').map(([key, error]) =>
    `<div class="notice amber">${icon('warning')}<div>${names[key]}读取失败　${esc(error)}</div></div>`).join('')
    + (showHint ? setupHint(state) : '');
  if (!ready) return;
  $('header [data-action="probe"]').disabled = false;
  const page = $('#page');
  if (route === 'overview') {
    page.innerHTML = `<div class="overview">${latest(state.records[0], state.errors.history)}${bankPreview(state.banks)}</div>
      ${['history', 'sessions'].map(key => `<section class="card">${sectionTitle(key === 'history' ? '最近核验记录' : '最近会话', key)}${tableContent(key)}</section>`).join('')}`;
  } else if (route === 'banks') {
    page.innerHTML = bankList(state.banks, state.syncResults, state.syncing);
  } else if (route === 'setup') {
    page.innerHTML = setupPage(state);
  } else if (route === 'offline') {
    // Preserve unsaved input across live updates and refreshes.
    if (!force && $('#offline')) return;
    page.innerHTML = `<div class="offline-grid">${offlineForm(state.banks, state.defaults)}<section class="card" id="offline-result"></section></div>`;
    if (state.draft) {
      const form = $('#offline');
      for (const [key, value] of Object.entries(state.draft)) form.elements[key].value = value;
      if (!form.elements.backends.value) form.elements.backends.value = 'auto';
    }
    renderOfflineResult();
  } else if (!force && $('#rows')) {
    if (route === 'sessions') $('.toolbar .sub').textContent = '默认模型　' + [state.config.model || '—', state.config.reasoningEffort].filter(Boolean).join(' ');
    $('#rows').innerHTML = tableContent(route);
  } else {
    page.innerHTML = listPage(route);
  }
}

function navigate() {
  const key = location.hash.slice(1);
  route = Object.hasOwn(pages, key) ? key : 'overview';
  if (modal.open) modal.close();
  document.body.classList.remove('menu-open');
  render(true);
  window.scrollTo(0, 0);
}

function showDialog(title, content, drawer = false) {
  document.body.classList.remove('menu-open');
  modal.className = drawer ? 'drawer' : '';
  modal.innerHTML = `<div class="modal-head"><h2 id="modal-title">${title}</h2>
    <button class="icon-btn" aria-label="关闭" data-action="close">${icon('close')}</button></div>${content}`;
  modal.showModal();
  modal.scrollTop = 0;
}

function openReport(record) {
  if (!record) return;
  activeReport = record;
  showDialog('核验报告', `${report(record)}<div class="actions">
    <button class="btn" data-action="export">${icon('download')} 导出 JSON</button>
    <button class="btn primary" data-action="repeat">${icon('refresh')} 重新核验</button></div>`, true);
}

function exportReport(record) {
  const blob = new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'codex-fp-' + Date.now() + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function openProbe(threadId, model = '') {
  if (state.sessionsLoading && threadId !== null) {
    showDialog('发起核验', empty('terminal', '正在读取 Codex 会话…',
      '<button id="waiting" class="link" data-action="fresh">直接使用独立会话</button>'));
    discovery.then(() => {
      if (modal.open && $('#waiting')) openProbe(threadId, model);
    });
    return;
  }
  if (state.errors.sessions || state.authStatus === 'signed_out') {
    showDialog('连接本机 Codex', `<div class="guide">${setupHint(state)}
      <p>完成配置后即可采样。已有模型输出时，可以<a href="#offline" class="link">离线比对</a>。</p></div>`);
    return;
  }
  showDialog('发起核验', probeForm(state.sessions, state.config, state.banks, state.defaults, threadId));
  $('#probe').elements.model.value = model;
  updateProbe();
}

function updateProbe() {
  const form = $('#probe');
  if (!form || !modal.open) return;
  const { mode, threadId, model, confirmRetries, samples } = form.elements;
  const fork = mode.value === 'fork';
  $('#fork').hidden = !fork;
  $('#fresh').hidden = fork;
  const session = state.sessions.find(s => s.id === threadId.value);
  $('#source').textContent = session ? [session.cwd, session.reasoningEffort, session.id].filter(Boolean).join(' · ') : '';
  const duplicate = state.running.has(fork ? threadId.value : 'fresh:' + (model.value.trim() || 'default'));
  const unavailable = !state.banks.some(b => b.available);
  form.querySelector('[type=submit]').disabled = unavailable || duplicate || (fork && !session);
  const max = Number(samples.value) * (Number(confirmRetries.value) + 1);
  $('#quota').textContent = duplicate ? '此目标正在核验中，完成后可再次提交。'
    : `本次采样调用 Codex ${samples.value} 次${+confirmRetries.value ? '，含异常复测最多 ' + max + ' 次' : ''}，会消耗推理额度。`;
}

async function runProbe(form) {
  const f = Object.fromEntries(new FormData(form));
  const fork = f.mode === 'fork';
  const key = fork ? f.threadId : 'fresh:' + (f.model.trim() || 'default');
  if (form.querySelector('[type=submit]').disabled || state.running.has(key)) return;
  const body = {
    mode: f.mode, samples: +f.samples, confirmRetries: +f.confirmRetries,
    backends: f.backends, operatingPoint: f.operatingPoint,
    ...(fork ? { threadId: f.threadId } : { model: f.model.trim() || null, reasoningEffort: f.reasoningEffort || null }),
  };
  modal.close();
  state.running.set(key, '准备采样');
  renderProgress();
  const startPage = route;
  try {
    const { record } = await request('probe', body);
    if (!modal.open && startPage === route) openReport(record);
    else toast('核验完成 · ' + (verdicts[record.verdict]?.[0] || record.verdict));
  } catch (err) {
    toast('核验请求失败 · ' + err.message);
  } finally {
    state.running.delete(key);
    renderProgress();
    refresh(['history', 'alerts', 'status']);
  }
}

function renderOfflineResult() {
  if (!$('#offline')) return;
  for (const element of $('#offline').elements) element.disabled = offlinePending;
  $('#offline-result').innerHTML = sectionTitle('比对结果', null, offlineResult ? `<button class="link" data-action="export-offline">${icon('download')} 导出 JSON</button>` : '')
    + (offlineResult ? report(offlineResult) : empty('compare', offlinePending ? '正在比对样本…' : '提交样本后，在这里查看候选分布'));
}

async function analyze(form) {
  const f = Object.fromEntries(new FormData(form));
  $('#offline-error').hidden = true;
  offlinePending = true;
  offlineResult = null;
  renderOfflineResult();
  try {
    const data = await request('analyze', { ...f, text: f.text.trim(), declaredModel: f.declaredModel.trim() || null });
    offlineResult = {
      ...data.comparison, effectiveMode: 'offline', timestamp: new Date().toISOString(),
      sampleCount: data.sampleCount, numberCount: data.numberCount,
    };
  } catch (err) {
    if (!$('#offline-error')) return toast(err.message);
    $('#offline-error').hidden = false;
    $('#offline-error').textContent = '比对失败，请检查样本格式和数值范围。' + err.message;
  } finally {
    offlinePending = false;
    renderOfflineResult();
    if (offlineResult && matchMedia('(max-width: 1090px)').matches) $('#offline-result')?.scrollIntoView();
  }
}

async function enroll(form) {
  const file = form.elements.sample.files[0];
  const submit = form.querySelector('[type=submit]');
  const error = form.querySelector('[role=alert]');
  if (submit.disabled) return;
  submit.disabled = true;
  error.hidden = true;
  try {
    if (!file || file.size > 2 * 1024 * 1024) throw new Error('请选择小于 2 MB 的样本文件。');
    const label = form.elements.label.value.trim();
    const result = await request('baselines', { label, text: await file.text() });
    if (modal.contains(form)) modal.close();
    await refresh(['status']);
    toast(`已录入 ${result.id} · 累计 ${result.sampleCount} 组样本`);
  } catch (err) {
    error.hidden = false;
    error.textContent = '导入失败 · ' + err.message;
  } finally {
    submit.disabled = false;
  }
}

async function syncBanks() {
  if (state.syncing) return;
  state.syncing = true;
  state.syncResults = null;
  render();
  try {
    const { results, statuses } = await request('backends/sync', {});
    state.syncResults = results;
    state.banks = statuses;
    const failed = results.filter(r => !r.ok && !r.skipped).length;
    toast(failed ? `${failed} 个仓库同步失败，请查看各库详情。` : '指纹仓库同步完成');
  } catch (err) {
    toast('同步失败 · ' + err.message);
  } finally {
    state.syncing = false;
    render();
  }
}

function renderProgress() {
  $('#progress').innerHTML = Array.from(state.running, ([key, text]) => {
    const name = state.sessions.find(s => s.id === key)?.name || key.replace(/^fresh:default$/, '独立会话');
    return `<div class="notice"><span class="spin">${icon('refresh')}</span><strong class="truncate">${esc(name)}</strong> ${esc(text)}</div>`;
  }).join('');
  updateProbe();
}

function progressText(event) {
  const { stage, index, total, attempt, retry, totalRetries } = event;
  switch (stage) {
    case 'attempt_start': return attempt > 1 ? `第 ${attempt - 1} 次复测` : '准备采样';
    case 'sample_start': return `采样中 · ${index} / ${total}`;
    case 'sample_done': return index === total ? '正在比对指纹' : `已采样 ${index} / ${total}`;
    case 'sample_error': return `第 ${index} 组采样出错`;
    case 'confirm_retry': return `异常复测 · ${retry} / ${totalRetries}`;
    default: return '正在核验';
  }
}

const loaders = {
  status: () => 'status',
  history: () => 'history?limit=' + state.historyLimit,
  sessions: () => 'sessions?limit=' + state.sessionsLimit,
  alerts: () => 'alerts',
};
const versions = {};
async function refresh(keys = Object.keys(loaders)) {
  await Promise.all(keys.map(async key => {
    const version = versions[key] = (versions[key] || 0) + 1;
    try {
      const data = await request(loaders[key]());
      if (version !== versions[key]) return;
      delete state.errors[key];
      if (key === 'history') state.records = data.items;
      if (key === 'alerts') state.alerts = data.alerts;
      if (key === 'sessions') {
        state.sessions = data.sessions;
        state.config = data.defaultConfig || {};
        state.authStatus = data.authStatus || 'unknown';
        state.userAgent = data.userAgent;
        state.codexHome = data.codexHome;
      }
      if (key === 'status') {
        state.banks = data.backends;
        state.environment = data.environment;
        state.dataDir = data.dataDir;
        state.defaults = data.defaults || {};
        state.running = new Map(data.inFlightProbes.map(k => [k, state.running.get(k) || '正在核验']));
      }
    } catch (err) {
      if (version === versions[key]) {
        state.errors[key] = err.message;
        if (key === 'sessions') {
          state.sessions = [];
          state.config = {};
          state.userAgent = state.codexHome = null;
          state.authStatus = 'unknown';
        }
      }
    } finally {
      if (key === 'sessions') state.sessionsLoading = false;
    }
  }));
  if (keys.includes('status')) ready = true;
  renderProgress();
  render();
}

function connect() {
  const es = new EventSource('/api/events');
  const live = $('#live');
  es.addEventListener('ready', () => {
    live.textContent = '实时连接';
    live.className = 'status green';
    if (ready) refresh();
  });
  es.onerror = () => {
    live.textContent = '正在重连';
    live.className = 'status amber';
  };
  es.addEventListener('record', () => refresh(['history']));
  es.addEventListener('baseline_added', () => refresh(['status']));
  es.addEventListener('store_updated', e => {
    const { resource } = JSON.parse(e.data);
    if (resource === 'history' || resource === 'alerts') refresh([resource]);
  });
  for (const event of ['alert', 'alert_ack']) es.addEventListener(event, () => refresh(['alerts']));
  es.addEventListener('backends_updated', e => {
    state.banks = JSON.parse(e.data);
    render();
  });
  for (const event of ['probe_started', 'probe_progress', 'probe_finished']) {
    es.addEventListener(event, e => {
      const data = JSON.parse(e.data);
      if (event === 'probe_finished') state.running.delete(data.key);
      else state.running.set(data.key, progressText(data));
      renderProgress();
      if (event !== 'probe_progress') render();
    });
  }
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('[data-action="theme"]').innerHTML = icon(theme === 'dark' ? 'sun' : 'moon');
}

const actions = {
  sidebar() {
    const small = matchMedia('(max-width: 850px)').matches;
    document.body.classList.toggle(small ? 'menu-open' : 'compact');
  },
  theme() {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    setTheme(theme);
    try {
      if (inDesktop) document.cookie = 'fp-theme=' + theme + '; Path=/; SameSite=Strict; Max-Age=31536000';
      else localStorage.setItem('codex-fp-theme', theme);
    } catch {}
  },
  async refresh(el) {
    if (state.checking) return;
    state.checking = true;
    el.disabled = true;
    el.classList.add('spin');
    await refresh();
    state.checking = false;
    if (route === 'setup') render();
    el.classList.remove('spin');
    el.disabled = false;
    toast(Object.keys(state.errors).length ? '已刷新，部分数据读取失败' : '数据已刷新');
  },
  async more(el) {
    el.disabled = true;
    if (route === 'history') state.historyLimit += 100;
    if (route === 'sessions') state.sessionsLimit += 20;
    await refresh([route]);
  },
  guide: () => showDialog('使用指南', guide(), true),
  close: () => modal.close(),
  report: el => openReport(state.records[el.dataset.index]),
  export: () => exportReport(activeReport),
  'export-offline': () => exportReport(offlineResult),
  probe: el => openProbe(el.dataset.id),
  fresh: () => openProbe(null),
  repeat() {
    const id = activeReport.declared?.threadId;
    const fork = id && state.sessions.some(s => s.id === id);
    openProbe(fork ? id : null, fork ? '' : activeReport.declaredModel);
  },
  sync: syncBanks,
  enroll: () => showDialog('导入本地基线', enrollForm()),
  async copy(el) {
    try {
      await navigator.clipboard.writeText(el.previousElementSibling.textContent);
      toast('已复制');
    } catch {
      window.getSelection()?.selectAllChildren(el.previousElementSibling);
      toast('已选中文本，请手动复制');
    }
  },
  async ack(el) {
    el.disabled = true;
    try {
      await request('alerts/' + encodeURIComponent(el.dataset.id) + '/ack', {});
      await refresh(['alerts']);
      toast('已确认告警');
    } catch (err) {
      el.disabled = false;
      toast('确认失败 · ' + err.message);
    }
  },
  upload: () => $('#upload').click(),
};

document.addEventListener('click', e => {
  const trigger = e.target.closest('[data-action]');
  if (trigger && !trigger.disabled) actions[trigger.dataset.action]?.(trigger);
  if (e.target.closest('a[href^="#"]')) {
    document.body.classList.remove('menu-open');
    if (modal.open) modal.close();
  }
  if (e.target === modal) {
    const rect = modal.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) modal.close();
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') document.body.classList.remove('menu-open');
});
document.addEventListener('input', e => {
  if (e.target.closest('#probe')) updateProbe();
  if (e.target.closest('#offline')) {
    state.draft = Object.fromEntries(new FormData($('#offline')));
    $('#offline-error').hidden = true;
    if (offlineResult) {
      offlineResult = null;
      renderOfflineResult();
    }
  }
  if (e.target.closest('.toolbar')) {
    filters[route][e.target.id === 'search' ? 'text' : e.target.id] = e.target.value;
    $('#rows').innerHTML = tableContent(route);
  }
});
document.addEventListener('change', async e => {
  if (e.target.id !== 'upload') return;
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) return toast('文件过大，请选择小于 2 MB 的样本。');
  const area = $('#sample');
  try {
    area.value = await file.text();
    area.dispatchEvent(new Event('input', { bubbles: true }));
  } catch { toast('文件读取失败，请确认文件可读。'); }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'probe') runProbe(e.target);
  if (e.target.id === 'offline' && !offlinePending) analyze(e.target);
  if (e.target.id === 'enroll') enroll(e.target);
});
document.addEventListener('reset', e => {
  if (e.target.id !== 'offline') return;
  offlineResult = null;
  state.draft = null;
  $('#offline-error').hidden = true;
  renderOfflineResult();
});

// The desktop service chooses a new port each launch. Its isolated cookie jar
// persists the theme across ports, while web clients keep per-origin settings.
const inDesktop = navigator.userAgent.includes('Electron/');
$('#address').textContent = inDesktop ? '桌面应用' : location.host;
let theme = 'light';
try {
  const saved = inDesktop ? document.cookie.match(/(?:^|; )fp-theme=(dark|light)/)?.[1] : localStorage.getItem('codex-fp-theme');
  if (saved === 'dark' || saved === 'light') theme = saved;
} catch {}
setTheme(theme);
$('#page').innerHTML = empty('refresh', '正在读取本地数据…');
addEventListener('hashchange', navigate);
navigate();
connect();
// Codex discovery can be slower than reading the local records.
refresh(['status', 'history', 'alerts']);
const discovery = refresh(['sessions']);
