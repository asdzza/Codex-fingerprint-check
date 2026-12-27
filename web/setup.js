import { esc, icon, sectionTitle } from './ui.js';

const platforms = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const authLabels = {
  signed_in: '已登录',
  signed_out: '请登录',
  not_required: '当前提供方无需 OpenAI 登录',
  unknown: '未确认',
};

// An empty session list is valid: a fresh probe only needs the CLI and a bank.
export function readiness(state) {
  if (state.sessionsLoading) return 'loading';
  if (state.errors.sessions) return state.environment?.codexPath ? 'disconnected' : 'missing';
  if (state.authStatus === 'signed_out') return 'login';
  if (!state.banks.some(b => b.available)) return 'banks';
  return 'ready';
}

const messages = {
  loading: ['正在连接本机 Codex', '用本机 CLI 查询配置和会话，不发起推理。'],
  missing: ['未找到 Codex CLI', '安装 Codex，或指定已有程序的位置。'],
  disconnected: ['无法读取 Codex 会话', '请检查 CLI 版本、配置目录和当前系统用户。'],
  login: ['Codex 需要登录', '在启动应用的电脑上登录 Codex，然后重新检测。'],
  banks: ['准备第一个指纹库', '同步 ModelTrace，或使用可信样本建立本地基线。'],
  ready: ['可以开始核验', '选择已有会话或独立采样，提交前可查看用量。'],
};

export function setupHint(state) {
  const phase = readiness(state);
  if (phase === 'loading') return '';
  const [title, tip] = messages[phase];
  const next = phase === 'banks' ? 'banks' : 'setup';
  return `<div class="notice setup-hint ${phase === 'ready' ? 'green' : 'amber'}">
    ${icon(phase === 'ready' ? 'check' : 'info')}
    <div><strong>${title}</strong>　${tip}</div>
    <a class="link" href="#${next}">${phase === 'banks' ? '管理仓库' : '本机环境'} ${icon('arrow')}</a>
  </div>`;
}

function command(value) {
  return `<div class="command"><code>${esc(value)}</code><button class="icon-btn" type="button" data-action="copy" aria-label="复制命令" title="复制">${icon('copy')}</button></div>`;
}

function checkRow(symbol, name, status, tone, detail) {
  return `<article class="check-row"><span class="tile">${icon(symbol)}</span>
    <div><div class="row"><h3>${name}</h3><span class="badge ${tone}">${esc(status)}</span></div>${detail}</div></article>`;
}

export function setupPage(state) {
  const env = state.environment || {};
  const isWindows = env.platform === 'win32';
  const phase = readiness(state);
  const [heading, tip] = messages[phase];
  const count = state.banks.filter(b => b.available).length;
  const remote = state.banks.some(b => b.available && b.id === 'remote');
  const connected = !state.errors.sessions && !state.sessionsLoading;
  const program = env.codexPath;
  const signedOut = state.authStatus === 'signed_out';
  const auth = connected ? authLabels[state.authStatus] || authLabels.unknown : '未检测';
  const bankTitle = count ? `${count} 个可用` : '待配置';
  const folder = state.codexHome || env.codexHome;
  const sessionInfo = connected ? `已读取 ${state.sessions.length} 个近期会话` : '未获取会话';
  const locate = isWindows ? 'Get-Command codex | Select-Object -ExpandProperty Source' : 'command -v codex';
  const paths = Object.entries({
    '运行环境': [platforms[env.platform] || env.platform, env.arch, env.nodeVersion && (env.desktop ? '内置 Node.js ' : 'Node.js ') + env.nodeVersion].filter(Boolean).join(' · '),
    'Codex CLI': program || '未找到',
    'Codex 目录': folder,
    '指纹数据': state.dataDir,
    '应用配置': env.configPath,
  }).map(([label, value]) => `<dt>${label}</dt><dd>${esc(value || '—')}</dd>`).join('');

  return `<section class="card setup-heading">
    <div><h2>${heading}</h2><p>${tip}</p></div>
    <button class="btn" data-action="refresh" ${state.sessionsLoading || state.checking ? 'disabled' : ''}>${icon('refresh')} ${state.sessionsLoading || state.checking ? '检测中…' : '重新检测'}</button>
  </section>
  <div class="setup-grid">
    <section class="card">
      ${sectionTitle('连接检查')}
      ${checkRow('terminal', 'Codex CLI', connected ? '已连接' : state.sessionsLoading ? '检测中' : program ? '连接失败' : '未找到', connected ? 'green' : 'amber',
        connected
          ? `<p>${esc(state.userAgent || 'Codex App Server')}</p>`
          : state.sessionsLoading ? '<p>正在读取会话…</p>' :
            `<p>${program ? '请在同一终端检查 Codex 是否可用。' : env.explicitPath ? '请检查指定的可执行文件路径。' : '在终端安装 Codex CLI 后，关闭并重新打开应用。'}</p>
             ${program || env.explicitPath ? command(program ? 'codex --version' : locate) :
               '<a class="link" href="https://developers.openai.com/codex/cli/" target="_blank" rel="noopener noreferrer">查看 Codex 官方安装指南</a><p>可选择独立安装程序。仅离线比对时无需安装 Codex。</p>'}
             <details><summary>查看错误</summary><p>${esc(state.errors.sessions)}</p></details>`)}
      ${checkRow('mark', '登录与会话', auth, connected && !signedOut && state.authStatus !== 'unknown' ? 'green' : 'gray',
        signedOut ? `<p>在终端完成登录，再点「重新检测」。</p>${command('codex login')}` :
          `<p>${sessionInfo}${connected ? ' · ' + esc(state.config.provider || '默认提供方') : ''}</p>
            ${connected ? `<p>默认模型　${esc(state.config.model || '由 Codex 决定')}　${esc(state.config.reasoningEffort)}</p>
              ${!state.sessions.length ? '<p>没有已保存会话，可以使用独立会话。</p>' : ''}
              ${state.authStatus === 'unknown' ? `<p>当前 CLI 没有返回登录状态。可在终端检查。</p>${command('codex login status')}` : ''}`
              : '<p>应用复用本机登录状态，无需在页面输入密钥。</p>'}`)}
      ${checkRow('db', '指纹仓库', bankTitle, count ? 'green' : 'amber',
        `<p>${count ? '可在发起核验前选择参与比对的仓库。' : '首次使用可同步公共仓库。已有可信样本时也可直接导入本地基线。'}</p>
         <a class="link" href="#banks">管理指纹仓库 ${icon('arrow')}</a>`)}
      <div class="actions"><a class="link" href="#offline">离线比对</a>
        <button class="btn primary" data-action="probe" ${phase === 'ready' ? '' : 'disabled'}>${icon('scan')} 发起核验</button></div>
    </section>
    <div class="setup-aside">
      <section class="card">
        ${sectionTitle('本机路径')}
        <dl>${paths}</dl>
        <details><summary>使用其他程序或配置目录</summary>
          <p>在${isWindows ? ' PowerShell ' : '终端'}中查找 Codex 程序。</p>${command(locate)}
          <p>将下方字段合并到上方「应用配置」文件，修改路径后重启。可只设置其中一项。配置目录必须指向已有的 Codex 目录。</p>
          ${command(JSON.stringify({
            codexPath: program || (isWindows ? 'C:\\Tools\\codex.exe' : '/opt/codex/bin/codex'),
            codexHome: folder || (isWindows ? 'C:\\Users\\YOUR_NAME\\.codex' : '/home/YOUR_NAME/.codex'),
          }, null, 2))}
          <p>设置了 CODEX_HOME 时，它会优先于配置文件中的 codexHome。</p>
        </details>
      </section>
      <section class="card privacy">
        ${sectionTitle('数据使用')}
        <p>读取运行服务的电脑上的配置摘要和会话信息。账号由 Codex 管理，应用不会读取凭据文件。</p>
        <p>核验时由 Codex 调用模型，会话分叉可能包含已有上下文。导出报告可能包含会话名称和路径，分享前请检查。</p>
        <p class="${remote ? 'amber' : ''}">${remote ? '已启用远程 API。选中它或全部仓库时会发送样本和声明模型。' : '远程 API 未启用。同步仓库会联网下载指纹数据和评分器。'}</p>
      </section>
    </div>
  </div>`;
}

export function enrollForm() {
  return `<form id="enroll">
    <p>选择由可信模型生成的整数样本，导入后即可在本机比对。每组至少 80 个整数，范围为 1–355。</p>
    <label>模型标识<input name="label" maxlength="120" placeholder="例如 gpt-6.3-astra" autocomplete="off" required></label>
    <label>样本文件<input type="file" name="sample" accept=".txt,.json,.jsonl" required></label>
    <p class="sub">支持 TXT、JSON、JSONL。仅保存统计特征，同名样本将累加至已有基线。</p>
    <div class="red" role="alert" id="enroll-error" hidden></div>
    <div class="actions"><button class="btn" type="button" data-action="close">取消</button>
      <button class="btn primary" type="submit">${icon('upload')} 导入基线</button></div>
  </form>`;
}
