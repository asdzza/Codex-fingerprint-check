// HTML renderers shared by live probes, stored records and offline results.
export const pages = {
  overview: ['grid', '核验总览'],
  sessions: ['terminal', 'Codex 会话'],
  history: ['history', '核验记录'],
  alerts: ['bell', '路由告警'],
  offline: ['compare', '离线比对'],
  banks: ['db', '指纹仓库'],
  setup: ['local', '本机环境'],
};

export const verdicts = {
  MATCH: ['指纹匹配', 'green', 'check', '指纹与声明模型一致。'],
  MISMATCH_ROUTED: ['疑似路由异常', 'red', 'warning', '指纹指向其他模型。请用 3 组样本复测，并检查上游路由。'],
  UNREGISTERED_MODEL: ['模型未收录', 'blue', 'info', '仓库中缺少声明模型。请同步仓库，或从可信通道录入本地基线。'],
  INCONCLUSIVE: ['证据不足', 'amber', 'question', '指纹库未接受候选结果。即使候选概率很高，也无法确认匹配。可用 3 组样本复测。'],
  CONFLICT: ['结论不一致', 'amber', 'warning', '多个指纹库给出了不同结论。请对照各库结果，同步仓库后复测。'],
  PROBE_FAILED: ['采样失败', 'red', 'fail', '未采集到有效样本。请检查 Codex 连接或改用独立会话。'],
  NO_BACKEND: ['无可用仓库', 'gray', 'info', '没有指纹库能完成本次比对。请在指纹仓库页检查就绪状态。'],
  ATTRIBUTED: ['已归因', 'blue', 'check', '没有指定声明模型，结果仅表示样本最可能来自哪个模型。'],
};

export function esc(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (ch) => entities[ch]);
}

export const icon = (id) => `<svg class="icon" aria-hidden="true"><use href="/icons.svg#${esc(id)}"/></svg>`;
const bankNames = { dubias: 'Dubias', modeltrace: 'ModelTrace', local: '本地基线', remote: '远程 API' };
export const bankName = (b) => esc(bankNames[b.id || b.backendId] || b.name || b.backendName || b.backendId || b.id);
const modeName = (mode) => ({ fork: 'Fork', fresh: '独立会话', exec: 'Exec', offline: '离线比对' })[mode] || mode || '—';
export const mode = (r) => esc(modeName(r.effectiveMode));
const model = (name) => `<span class="truncate" title="${esc(name)}">${esc(name || '—')}</span>`;
const number = (n) => Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
const duration = (ms) => Number.isFinite(ms) ? (ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : ms + ' ms') : '—';
export function percent(p) {
  if (!Number.isFinite(p) || p < 0 || p > 1) return '—';
  if (p > 0 && p < .001) return '<0.1%';
  if (p < 1 && p > .9995) return '>99.9%';
  return (p * 100).toFixed(1) + '%';
}

export function dateText(value, full = false) {
  if (value == null) return '—';
  const d = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(+d)) return '—';
  const pad = n => String(n).padStart(2, '0');
  const year = full || d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + '-' : '';
  return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}${full ? ':' + pad(d.getSeconds()) : ''}`;
}

export function badge(code, confirmed = false) {
  const [text, color, symbol] = verdicts[code] || [code || '未知', 'gray', 'info'];
  return `<span class="badge ${color}" title="${esc(code)}">${icon(symbol)}${esc(confirmed ? '复测仍异常' : text)}</span>`;
}

// The comparator returns zero as a sentinel on failure and a max across
// disagreeing backends on CONFLICT. Neither is a candidate probability.
export function probability(r) {
  return r.predictedModel && !['CONFLICT', 'PROBE_FAILED', 'NO_BACKEND'].includes(r.verdict)
    ? r.confidence : null;
}

function bar(value) {
  const pct = percent(value);
  return pct === '—' ? '' : `<span class="bar"><i style="width:${value * 100}%"></i></span>`;
}

export const empty = (symbol, text, action = '') =>
  `<div class="empty">${icon(symbol)}<span>${esc(text)}</span>${action}</div>`;

export const sectionTitle = (title, link, action = '') =>
  `<div class="section-title"><h2>${esc(title)}</h2>${link ? `<a href="#${link}">查看全部 ${icon('right')}</a>` : action}</div>`;

export function latest(r, error) {
  const art = '<div class="scan-art" aria-hidden="true"></div>';
  if (!r) {
    return `<section class="card latest">${art}
      <div class="eyebrow">${icon('scan')} 模型指纹核验</div>
      <h2>${error ? '核验记录加载失败' : '开始首次核验'}</h2>
      <p>${error ? '请刷新数据，或检查本地服务。' : '选择 Codex 会话，检查模型指纹是否与声明一致。'}</p>
      <div class="hero-bottom"><button class="btn primary" data-action="probe">${icon('plus')} 发起核验</button>
      <a class="link" href="#offline">离线比对 ${icon('arrow')}</a></div></section>`;
  }
  const p = probability(r);
  return `<section class="card latest">${art}
    <div class="eyebrow">${icon('scan')} 最近一次核验 <time>${dateText(r.timestamp, true)}</time></div>
    <div class="identity"><h2 class="truncate" title="${esc(r.declaredModel || r.predictedModel)}">${esc(r.declaredModel || r.predictedModel || '未声明模型')}</h2>${badge(r.verdict, r.confirmedMismatch)}</div>
    <div class="candidate">指纹候选 ${model(r.predictedModel)}${p != null ? `<span class="separator"></span>候选概率 <b>${esc(percent(p))}</b>` : ''}</div>
    <div class="hero-bottom"><button class="btn" data-action="report" data-index="0">查看报告 ${icon('arrow')}</button>
      <span class="sub">${number(r.telemetry?.sampleCount)} 组样本 <span>·</span> ${r.perBackend?.length || 0} 个指纹库</span>
    </div></section>`;
}

function bankLogo(b) {
  const symbols = { dubias: 'dubias', modeltrace: 'modeltrace', local: 'local', remote: 'cloud' };
  return `<span class="tile ${esc(b.id)}">${icon(symbols[b.id] || 'db')}</span>`;
}

function bankStatus(b) {
  const text = b.available ? '可用' : b.enabled === false ? '未启用' : b.id === 'local' ? '未录入' : '未就绪';
  return `<span class="status ${b.available ? 'green' : ''}">${text}</span>`;
}

export function bankPreview(banks) {
  return `<section class="card banks-preview">
    ${sectionTitle('指纹仓库', null, `<a href="#banks">管理 ${icon('right')}</a>`)}
    ${banks.map(b => `<a class="bank-row" href="#banks">${bankLogo(b)}<strong class="truncate">${bankName(b)}</strong>
      <span class="sub">${b.modelCount > 0 ? number(b.modelCount) + ' 个模型' : ''}</span>${bankStatus(b)}</a>`).join('') || empty('db', '暂无仓库信息')}
    </section>`;
}

export function bankList(banks, results, syncing) {
  const count = banks.filter(b => b.available).length;
  return `<section class="card bank-list">
    ${sectionTitle(`指纹仓库 · ${count} / ${banks.length} 可用`, null,
      `<button class="btn" data-action="sync" ${syncing || !banks.length ? 'disabled' : ''}>${icon('refresh')}${syncing ? '同步中…' : '同步仓库'}</button>`)}
    ${banks.map(b => {
      const result = results?.find(r => r.id === b.id);
      const desc = {
        dubias: '使用 lmfpd 指纹库。桌面版已内置 SDK，首次使用需要联网下载参考数据。',
        modeltrace: '使用本地缓存的 ModelTrace 指纹库与评分器。',
        local: '导入可信模型生成的整数样本，在本机建立基线。',
        remote: '在 config.json 中配置 remoteHttp，启用后会将选定的样本发送至远程接口。',
      }[b.id];
      const source = b.id === 'remote' ? '' : b.source || b.repo;
      return `<article>${bankLogo(b)}<div>
        <div class="row"><h3>${bankName(b)}</h3>${bankStatus(b)}${b.modelCount != null ? `<span class="sub">${number(b.modelCount)} 个模型</span>` : ''}</div>
        <p>${esc(desc)}</p>
        ${source ? `<code>${esc(source)}</code>` : ''}
        ${b.builtAt ? `<p class="sub">构建时间　${dateText(b.builtAt, true)}</p>` : ''}
        ${b.enabled && !b.available && b.reason && b.id !== 'local' ? `<p class="amber">${esc(b.reason)}</p>` : ''}
        ${b.id === 'local' && b.enabled ? `<button class="btn" data-action="enroll">${icon('upload')} 导入本地基线</button>` : ''}
        ${result ? `<p class="${result.skipped ? 'sub' : result.ok ? 'green' : 'red'}">${esc(result.skipped ? (b.id === 'remote' ? '按需调用，无需同步' : '未安装 SDK，已跳过') : !result.ok ? result.error || '同步失败' : '同步完成')}</p>` : ''}
        ${b.models?.length ? `<details><summary>已收录模型</summary><p>${esc(b.models.join(' · '))}</p></details>` : ''}
      </div></article>`;
    }).join('') || empty('db', '暂无仓库信息')}
  </section>`;
}

export function historyTable(entries, isPreview) {
  if (!entries.length) return empty('history', isPreview ? '完成核验后，报告会显示在这里' : '没有符合条件的核验记录');
  return `<div class="table-wrap"><table class="records"><thead><tr>
    <th>声明模型</th><th>指纹候选</th><th>核验结果</th><th title="单个指纹库的候选分值，未通过阈值时仍可能很高">候选概率</th><th>模式</th><th>核验时间</th><th></th>
    </tr></thead><tbody>${entries.map(({ record: r, index }) => `<tr data-action="report" data-index="${index}">
      <td><button class="table-link" aria-label="查看 ${esc(r.declaredModel)} ${dateText(r.timestamp, true)} 的报告">${icon('cube')}${model(r.declaredModel)}</button></td>
      <td data-label="指纹候选">${model(r.predictedModel)}</td>
      <td>${badge(r.verdict, r.confirmedMismatch)}</td>
      <td data-label="候选概率"><div class="prob">${bar(probability(r))}${esc(percent(probability(r)))}</div></td>
      <td>${mode(r)}</td><td title="${dateText(r.timestamp, true)}">${dateText(r.timestamp)}</td>
      <td>${icon('right')}</td></tr>`).join('')}</tbody></table></div>`;
}

export function sessionTable(sessions, running, error) {
  if (!sessions.length) return empty('terminal', error ? '无法连接 Codex，可检查安装与登录状态后重试。' : '暂无会话，可以发起独立核验。',
    error ? '<button class="link" data-action="refresh">重试</button>' : '<button class="link" data-action="fresh">独立核验</button>');
  return `<div class="table-wrap"><table class="sessions"><thead>
    <tr><th>会话 / 工作目录</th><th>声明模型</th><th>推理强度</th><th>最近活跃</th><th>操作</th></tr></thead>
    <tbody>${sessions.map(s => `<tr>
      <td><div class="session"><span class="tile">${icon('terminal')}</span><div class="truncate">
        <strong class="truncate" title="${esc(s.name || s.id)}">${esc(s.name || s.id)}</strong>
        <div class="sub truncate" title="${esc(s.id)} · ${esc(s.cwd)}">${esc(s.cwd || s.id)}</div>
      </div></div></td>
      <td>${model(s.model)}</td><td>${esc(s.reasoningEffort || '—')}</td>
      <td title="${dateText(s.updatedAt, true)}">${dateText(s.updatedAt)}</td>
      <td><button class="link" data-action="probe" data-id="${esc(s.id)}" ${running.has(s.id) ? 'disabled' : ''}>${icon('scan')}${running.has(s.id) ? '核验中' : '核验'}</button></td>
    </tr>`).join('')}</tbody></table></div>`;
}

export function alertsList(alerts, records) {
  return alerts.map(a => {
    const index = records.findIndex(r => r.id === a.recordId);
    return `<article><div class="row">${badge('MISMATCH_ROUTED', a.confirmed)} <strong>${esc(a.declaredModel)} → ${esc(a.predictedModel)} · ${esc(percent(a.confidence))}</strong>
      <time>${dateText(a.timestamp, true)}</time></div>
      <p>${esc(a.threadName || a.threadId || '独立会话')}</p>
      <div class="row">${index < 0 ? `<span>${esc(a.summary)}</span>` : `<button class="link" data-action="report" data-index="${index}">查看报告 ${icon('arrow')}</button>`}
      ${a.acknowledged ? `<span class="sub">已确认　${dateText(a.acknowledgedAt)}</span>` : `<button class="btn" data-action="ack" data-id="${esc(a.id)}">确认知晓</button>`}</div></article>`;
  }).join('') || empty('check', '当前没有此类告警');
}

function backendReport(b) {
  const candidates = b.candidates || b.analysis?.candidates || [];
  const list = candidates.length ? candidates : b.topCandidate ? [{ model: b.topCandidate, probability: b.topProbability }] : [];
  return `<div class="evidence">
    <div class="row">${bankLogo({ id: b.backendId })}<h3>${bankName(b)}</h3>${badge(b.status)}</div>
    ${list.slice(0, 5).map(c => `<div class="score">${model(c.model || c.displayName)}
      ${bar(c.probability) || '<span></span>'}
      <span>${!Number.isFinite(c.probability) && Number.isFinite(c.score) ? '评分 ' + c.score.toFixed(2) : esc(percent(c.probability))}</span>
    </div>`).join('')}
    <div class="score sub">未知模型${bar(b.unknownProbability) || '<span></span>'}<span>${esc(percent(b.unknownProbability))}</span></div>
    ${b.note ? `<p class="sub">${esc(b.note)}</p>` : ''}
  </div>`;
}

export function report(r) {
  const t = r.telemetry || {};
  const d = r.declared || {};
  const offline = r.effectiveMode === 'offline';
  const fallback = r.requestedMode && r.effectiveMode !== r.requestedMode;
  const metrics = offline ? [['输入样本', number(r.sampleCount)], ['有效整数', number(r.numberCount)]]
    : [['有效样本', number(t.sampleCount)], ['平均耗时', duration(t.avgDurationMs)], ['首字延迟', duration(t.avgTtftMs)], ['缓存命中率', percent(t.cacheHitRate)]];
  const verdictText = verdicts[r.verdict]?.[3] || r.summary;
  return `<div class="report">
    <div class="row">${badge(r.verdict, r.confirmedMismatch)}<span class="sub">${mode(r)} · ${dateText(r.timestamp, true)}</span></div>
    <div class="versus"><div><div class="sub">声明模型</div>${esc(r.declaredModel || '未指定')}</div>${icon('arrow')}
      <div><div class="sub">指纹候选</div>${esc(r.predictedModel || '—')}</div></div>
    <p>${esc(verdictText)}</p>
    ${fallback ? `<p class="amber">请求模式为 ${esc(modeName(r.requestedMode))}，实际使用${mode(r)}。</p>` : ''}
    ${r.confirmations?.length ? `<h3>异常复测</h3>${r.confirmations.map((c, i) =>
      `<p class="row">第 ${i + 1} 次 ${badge(c.verdict)} ${esc(c.predictedModel || '—')} ${esc(percent(probability(c)))}</p>`).join('')}` : ''}
    <div class="metrics">${metrics.map(([label, value]) =>
      `<div><div class="sub">${label}</div><strong>${esc(value)}</strong></div>`).join('')}</div>
    ${r.perBackend?.length ? `<h2>各库候选分布</h2>${r.perBackend.map(backendReport).join('')}` : ''}
    ${(r.skippedBackends || []).map(b => `<p class="amber">${bankName(b)} 未参与比对 · ${esc(b.error)}</p>`).join('')}
    ${(r.probeErrors || []).map(e => `<p class="red">采样出错 · ${esc(e.message || e)}</p>`).join('')}
    ${!offline ? `<details><summary>会话与采样明细</summary>
      <p>${esc([d.threadName, d.threadId, d.cwd, d.provider, d.reasoningEffort].filter(Boolean).join(' · ') || modeName(r.effectiveMode))}</p>
      ${(r.sampleStats || []).map((s,i) => `<p>第 ${i + 1} 组 · ${esc(s.language)} · 有效 ${number(s.validCount)} / ${number(s.expectedCount)} · 去重 ${number(s.uniqueCount)} · ${duration(s.durationMs)}</p>`).join('')}
      <p>输入 Token ${number(t.totalInputTokens)}　缓存 ${number(t.totalCachedInputTokens)}　输出 ${number(t.totalOutputTokens)}</p>
    </details>` : ''}
    <details><summary>原始判定与建议</summary><p>${esc(r.summary)}</p><p>${esc(r.recommendation)}</p></details>
  </div>`;
}

export function options(entries, selected) {
  return entries.map(([value, text]) => `<option value="${esc(value)}" ${String(value) === String(selected) ? 'selected' : ''}>${esc(text)}</option>`).join('');
}

function scoringFields(banks, defaults) {
  return `<div class="fields">
    <label>指纹仓库<select name="backends">${options([['auto', '全部可用仓库'], ...banks.filter(b => b.available).map(b => [b.id, bankNames[b.id] || b.name])])}</select></label>
    <label>判定阈值<select name="operatingPoint">${options([['relaxed', '宽松'], ['default', '平衡'], ['strict', '严格']], defaults.operatingPoint || 'default')}</select></label>
    </div>
    ${banks.some(b => b.available && b.id === 'remote') ? '<div class="remote-note amber">选择全部仓库或远程 API 时，样本和声明模型会发送到已配置的远程接口。</div>' : ''}
    ${banks.some(b => b.available) ? '' : '<p class="amber">暂无可用指纹库。<a class="link" href="#banks">同步仓库或导入本地基线</a></p>'}`;
}

export function probeForm(sessions, config, banks, defaults, threadId) {
  const fork = Boolean(sessions.length && threadId !== null);
  const k = defaults.defaultSamples || 2;
  return `<form id="probe">
    <div class="tabs">
      <label><input type="radio" name="mode" value="fork" ${fork ? 'checked' : ''} ${sessions.length ? '' : 'disabled'}>${icon('fork')}会话分叉</label>
      <label><input type="radio" name="mode" value="fresh" ${fork ? '' : 'checked'}>${icon('plus')}独立会话</label>
    </div>
    <div id="fork">
      <label>选择会话<select name="threadId">${options(sessions.map(s => [s.id, (s.name || s.id) + ' · ' + (s.model || '未声明模型')]), threadId)}</select></label>
      <p id="source" class="sub"></p>
      <p class="sub">从最近完成的轮次分叉，不改动原会话。没有已完成轮次时会使用独立会话。</p>
    </div>
    <div id="fresh" class="fields">
      <label>模型<input name="model" placeholder="${esc(config.model || '使用 Codex 默认模型')}"></label>
      <label>推理强度<select name="reasoningEffort">${options([['', config.reasoningEffort ? '默认 · ' + config.reasoningEffort : '使用默认配置'], ...['low','medium','high','xhigh'].map(e => [e,e])])}</select></label>
    </div>
    <div class="fields">
      <label>采样组数<select name="samples">${options([[1, '1 组 · 快速'], [2, '2 组 · 标准'], [3, '3 组 · 高精度']], k)}</select></label>
      <label>异常自动复测<select name="confirmRetries">${options([[0,'关闭'], [1,'1 次'], [2,'2 次']], defaults.confirmRetries)}</select></label>
    </div>
    ${scoringFields(banks, defaults)}
    <div class="notice" id="quota"></div>
    <div class="actions"><button type="button" class="btn" data-action="close">取消</button><button class="btn primary" type="submit">${icon('scan')} 开始核验</button></div>
  </form>`;
}

export function offlineForm(banks, defaults) {
  return `<section class="card">
    ${sectionTitle('比对已有样本')}
    <form id="offline">
      <p>粘贴或导入 1–355 范围内的整数样本，支持纯文本、JSON 数组和多组 JSONL。此操作不调用 Codex，结果不写入核验记录。</p>
      <label>声明模型（可选）<input name="declaredModel" placeholder="留空时仅分析模型归属" autocomplete="off"></label>
      <div>
        <div class="row"><label for="sample">样本文本</label>
          <button type="button" class="link" data-action="upload">${icon('upload')} 导入文件</button>
          <input type="file" id="upload" accept=".txt,.json,.jsonl" hidden>
        </div>
        <textarea id="sample" name="text" required spellcheck="false" placeholder="[42, 187, 93, 214, …]"></textarea>
      </div>
      ${scoringFields(banks, defaults)}
      <div class="red" role="alert" id="offline-error" hidden></div>
      <div class="actions"><button class="btn" type="reset">清空</button>
        <button class="btn primary" type="submit">${icon('compare')} 开始比对</button></div>
    </form>
  </section>`;
}

export function guide() {
  return `<div class="guide"><h2>如何核验模型</h2>
    <p>在「Codex 会话」选择目标，或点击「发起核验」使用独立会话。每组采样会消耗一次推理额度，异常复测会再次采样。</p>
    <p>如已有整数样本，使用「离线比对」即可。启用远程 API 后，可单独选择本地指纹库，让样本留在本机。</p>
    <h2>如何读报告</h2>
    <p>声明模型来自会话或你的输入。候选概率是指纹库给出的分值，不代表路由异常的概率。点击核验记录可查看各库结果和复测情况。</p>
    ${Object.entries(verdicts).map(([code, v]) => `<p>${badge(code)} ${esc(v[3])}</p>`).join('')}
    <h2>数据与连接</h2>
    <p>实时连接接收当前服务发出的核验事件。CLI 或独立 watch 进程生成的记录与告警也会自动更新。顶部刷新按钮可重新读取会话。历史和告警保存在本地数据目录。</p></div>`;
}
