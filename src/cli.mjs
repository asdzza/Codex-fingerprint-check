import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, resolveDataDir } from './config.mjs';
import { listCodexSessions, collectCodexProbeSamples } from './codex-client.mjs';
import { createBackendRegistry } from './backends/registry.mjs';
import { compareFingerprints } from './comparator.mjs';
import { FingerprintStore } from './store.mjs';
import { executeProbeCheck } from './probe-runner.mjs';
import { PassiveCodexWatcher } from './watcher.mjs';
import { startDashboardServer } from './dashboard.mjs';
import { startClientApp, openBrowser } from './launcher.mjs';
import { parseLenientNumbers } from './prompts.mjs';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function color(c, s) {
  return process.stdout.isTTY ? `${c}${s}${C.reset}` : String(s);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const shortMap = {
        m: 'model',
        e: 'effort',
        k: 'samples',
        t: 'thread',
        p: 'port',
        b: 'backends',
        l: 'lang',
        h: 'help',
      };
      const key = shortMap[arg[1]] || arg[1];
      const next = argv[i + 1];
      if (key !== 'help' && next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`
${color(C.bold, 'codex-fp')} — 非侵入式 Codex 模型指纹比对与静默路由检测工具

${color(C.cyan, '核心特性:')}
  • 零干扰运行：不安装 Codex Hook，不修改 ~/.codex/config.toml，不阻塞/中断正在运行的 Codex 任务
  • 内存临时分叉：通过独立 codex app-server 子进程发起 ephemeral + read-only 探针，测后即毁
  • 多外部指纹仓库：支持 Dubias (Ikaleio/dubias · lmfpd)、ModelTrace (xqy2006/ModelTrace)、本地自建基线、自定义 HTTP 仓库

${color(C.cyan, '命令用法:')}
  codex-fp doctor [--json]                     只读自检 Codex 运行环境、活跃会话与各指纹仓库状态（不发起推理）
  codex-fp sessions [--limit 20] [--json]      只读列出 Codex 持久化会话及各自声明的模型与推理强度
  codex-fp probe [options]                     发起一次非侵入式模型指纹核验
    --mode fork|fresh|exec                     探测模式：fork=内存分叉活跃会话（默认若指定 --thread/--latest），fresh=独立临时会话
    --thread <id> | --latest                   指定要内存分叉核验的 Codex 会话 ID（或自动取最近活跃会话）
    -m, --model <model>                        fresh 模式下指定声明模型（如 gpt-6.3-astra）
    -e, --effort <level>                       指定推理强度（low|medium|high|xhigh）
    -k, --samples <1..3>                       探针样本数（默认 2，3 样本精度最高）
    -l, --lang <en,zh>                         探针语言列表（默认 en,zh）
    -b, --backends <auto|modeltrace,dubias,local,remote>
    --remote-url <https://...>                 临时指定自定义远程 HTTP 指纹仓库地址
    --operating-point <relaxed|default|strict> 选择性拒绝阈值档位（默认 default）
    --confirm-retries <N>                      发现疑似路由替换后的自动复测次数（默认 1）
    --json                                     输出完整 JSON 结果
  codex-fp analyze <file> [-m <declared>]      离线比对文本/JSONL 中的随机整数样本（不调用 Codex）
  codex-fp enroll --label <name> [options]     采集样本并写入本地基线库（适用于新模型如 gpt-6.3-astra）
    --file <path>                              从已有样本文件录入；省略则自动用 Codex fresh 模式采集
    -m, --model <model> -k <3>                 指定采集模型与样本数
  codex-fp backends [status|sync]              查看外部指纹仓库状态，或从 GitHub/远程拉取最新指纹库
  codex-fp watch [options]                     后台被动监控活跃 Codex 会话，定期非侵入式分叉核验
    --interval <sec>                           轮询间隔秒数（默认 60）
    --min-gap <sec>                            同一会话最小探测冷却秒数（默认 300）
    --thread <id>                              仅监控指定会话 ID
  codex-fp app [--port 4789] [--no-open]       启动可视化客户端并打开默认浏览器，端口占用时自动选择
    --port 0                                   自动选择空闲端口，app 始终只监听本机回环地址
    --no-open                                  仅启动客户端并显示访问地址，不打开浏览器
  codex-fp dashboard [--port 4789]             启动本地实时 Web 面板（http://127.0.0.1:4789）
  codex-fp history [--limit 20] [--json]       查看历史指纹比对记录与路由告警

全局选项
  --codex-path <path>                        指定 Codex 可执行文件，支持空格路径
  --codex-home <absolute-dir>                指定 Codex 配置目录，优先于环境变量和配置文件
`);
}

function formatVerdictBadge(verdict, severity) {
  if (severity === 'ok') return color(C.green + C.bold, `[${verdict}]`);
  if (severity === 'critical' || severity === 'alert') return color(C.red + C.bold, `[${verdict}]`);
  if (severity === 'warn') return color(C.yellow + C.bold, `[${verdict}]`);
  return color(C.cyan + C.bold, `[${verdict}]`);
}

function printRecordSummary(rec) {
  console.log('');
  console.log(`${formatVerdictBadge(rec.verdict, rec.severity)}  声明模型: ${color(C.bold, rec.declaredModel || '-')}  |  指纹预测: ${color(C.bold, rec.predictedModel || '-')}`);
  console.log(`模式: ${rec.effectiveMode}  |  路由缓存域: ${rec.declared?.cacheScope || '-'}  |  推理强度: ${rec.declared?.reasoningEffort || '-'}`);
  if (rec.declared?.threadId) {
    console.log(`目标会话: ${rec.declared.threadId}${rec.declared.threadName ? ` (${rec.declared.threadName})` : ''}`);
  }
  console.log(`结论: ${rec.summary}`);
  if (rec.recommendation) {
    console.log(color(C.yellow, `建议: ${rec.recommendation}`));
  }
  const t = rec.telemetry || {};
  console.log(color(C.dim, `遥测: 样本=${t.sampleCount ?? 0}, 平均耗时=${t.avgDurationMs ?? '-'}ms, TTFT=${t.avgTtftMs ?? '-'}ms, 缓存命中率=${t.cacheHitRate != null ? `${Math.round(t.cacheHitRate * 100)}%` : '-'}`));

  for (const b of rec.perBackend || []) {
    console.log(`\n  ▸ ${color(C.bold, b.backendName)}  ->  ${b.status}  (p(unknown)=${((b.unknownProbability || 0) * 100).toFixed(1)}%)`);
    console.log(`    ${b.note}`);
    for (const c of (b.candidates || []).slice(0, 4)) {
      const metric = c.probability != null
        ? `${(c.probability * 100).toFixed(2)}%`
        : (c.score != null ? `score=${Number(c.score).toFixed(3)}` : '-');
      console.log(`      - ${c.model.padEnd(28)} ${metric}`);
    }
  }
  if (rec.confirmations?.length) {
    console.log('\n  ▸ 自动复测结果:');
    for (const cf of rec.confirmations) {
      console.log(`      #${cf.attempt}: ${cf.verdict} -> ${cf.predictedModel || '-'} (${((cf.confidence || 0) * 100).toFixed(1)}%)`);
    }
    console.log(`      最终确认路由漂移: ${rec.confirmedMismatch ? color(C.red + C.bold, 'YES (CONFIRMED)') : color(C.yellow, 'NO (NOT CONFIRMED)')}`);
  }
  console.log('');
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const { command, args, flags } = parseArgs(argv);
  if (flags.help || command === 'help' || command === '-h') {
    printHelp();
    return 0;
  }

  const dataDir = resolveDataDir(flags['data-dir'] || null, env);
  const config = await loadConfig(dataDir);
  if (flags['codex-path']) config.codexPath = flags['codex-path'];
  if (flags['codex-home'] !== undefined && (typeof flags['codex-home'] !== 'string' || !path.isAbsolute(flags['codex-home']))) {
    throw new Error('--codex-home 必须是绝对目录路径。');
  }
  const codexHome = flags['codex-home'] || env.CODEX_HOME || config.codexHome;
  if (codexHome) env = { ...env, CODEX_HOME: codexHome };
  const registry = createBackendRegistry(config, { remoteUrl: flags['remote-url'] || null });
  const store = new FingerprintStore(dataDir);

  if (command === 'doctor') {
    const [backends, codexRes] = await Promise.all([
      registry.statuses(env),
      listCodexSessions({ limit: 5, codexPath: config.codexPath, env })
        .then((res) => ({ ok: true, ...res }))
        .catch((err) => ({ ok: false, error: err.message })),
    ]);

    const report = {
      ok: Boolean(codexRes.ok && backends.some((b) => b.available)),
      nonIntrusiveGuarantee: 'No Codex hooks installed; read-only metadata discovery; ephemeral read-only probe transport',
      dataDir,
      codex: codexRes,
      backends,
    };
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    }

    console.log(color(C.bold, '\n=== Codex Fingerprint 自检报告 (只读，零推理) ===\n'));
    if (codexRes.ok) {
      console.log(`${color(C.green, '✓')} Codex App Server 可用: ${codexRes.userAgent || 'codex'}`);
      console.log(`  默认配置模型: ${color(C.bold, codexRes.defaultConfig?.model || '-')} (effort=${codexRes.defaultConfig?.reasoningEffort || '-'})`);
      console.log(`  检测到最近会话数: ${codexRes.sessions.length}`);
    } else {
      console.log(`${color(C.red, '✗')} Codex App Server 不可用: ${codexRes.error}`);
    }

    console.log('\n外部指纹仓库后端:');
    for (const b of backends) {
      const icon = b.available ? color(C.green, '✓') : color(C.yellow, '○');
      const detail = b.available
        ? `来源=${b.source || b.repo}, 模型数=${b.modelCount ?? '动态'}${b.builtAt ? `, 构建=${b.builtAt.slice(0, 10)}` : ''}`
        : b.reason;
      console.log(`  ${icon} ${b.name}: ${detail}`);
    }
    console.log(`\n数据目录 (与 ~/.codex 完全隔离): ${dataDir}\n`);
    return report.ok ? 0 : 1;
  }

  if (command === 'sessions') {
    const limit = Number(flags.limit || 20);
    const data = await listCodexSessions({ limit, codexPath: config.codexPath, env });
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return 0;
    }
    console.log(color(C.bold, `\n最近 Codex 会话 (默认模型: ${data.defaultConfig?.model || '-'}):\n`));
    for (const s of data.sessions) {
      const ts = s.updatedAt ? new Date(s.updatedAt * 1000).toLocaleString() : '-';
      console.log(`  ${color(C.cyan, s.id)}  model=${color(C.bold, s.model || '-')}  effort=${s.reasoningEffort || '-'}  updated=${ts}`);
      console.log(`    cwd=${s.cwd || '-'}${s.name ? `  title="${s.name}"` : ''}`);
    }
    console.log('');
    return 0;
  }

  if (command === 'backends') {
    const sub = args[0] || 'status';
    if (sub === 'sync') {
      const targets = args.slice(1);
      const results = await registry.sync(targets.length ? targets : null, env);
      if (flags.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        for (const r of results) {
          const icon = r.ok ? color(C.green, '✓') : r.skipped ? color(C.yellow, '○') : color(C.red, '✗');
          console.log(`${icon} ${r.id}: ${r.ok ? `同步成功 (models=${r.modelCount ?? 'auto'})` : (r.reason || r.error)}`);
        }
      }
      return results.some((r) => r.ok) ? 0 : 1;
    }
    const statuses = await registry.statuses(env);
    if (flags.json) {
      console.log(JSON.stringify(statuses, null, 2));
    } else {
      for (const b of statuses) {
        console.log(`${b.available ? color(C.green, '✓') : color(C.yellow, '○')} ${b.id} (${b.name})`);
        console.log(`    repo: ${b.repo}`);
        console.log(`    status: ${b.available ? `ready (${b.source || 'remote'}, models=${b.modelCount ?? 'dynamic'})` : b.reason}`);
      }
    }
    return 0;
  }

  if (command === 'probe') {
    const mode = flags.mode || (flags.thread || flags.latest ? 'fork' : 'fresh');
    const languages = flags.lang ? String(flags.lang).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const record = await executeProbeCheck({
      config,
      registry,
      store,
      mode,
      threadId: typeof flags.thread === 'string' ? flags.thread : null,
      model: typeof flags.model === 'string' ? flags.model : null,
      reasoningEffort: typeof flags.effort === 'string' ? flags.effort : null,
      cwd: typeof flags.cwd === 'string' ? flags.cwd : null,
      samples: flags.samples ? Number(flags.samples) : config.defaultSamples,
      languages,
      backends: flags.backends || 'auto',
      operatingPoint: flags['operating-point'] || config.operatingPoint,
      confirmRetries: flags['confirm-retries'] != null ? Number(flags['confirm-retries']) : config.confirmRetries,
      useCacheTransport: flags['no-cache-transport'] ? false : true,
      save: !flags['no-save'],
      env,
      onProgress: flags.json ? null : (ev) => {
        if (ev.stage === 'sample_start') {
          process.stderr.write(`  [探针 ${ev.index}/${ev.total}] mode=${ev.mode}, lang=${ev.language}, target=${ev.expectedCount} ints...\n`);
        } else if (ev.stage === 'sample_done') {
          process.stderr.write(`  [完成 ${ev.index}/${ev.total}] 解析 ${ev.validCount} 个整数 (${ev.durationMs}ms, cacheHit=${ev.cacheHit})\n`);
        } else if (ev.stage === 'confirm_retry') {
          process.stderr.write(color(C.yellow, `  [疑似路由漂移 -> 启动第 ${ev.retry}/${ev.totalRetries} 次独立复测]\n`));
        }
      },
    });

    if (flags.json) {
      console.log(JSON.stringify(record, null, 2));
    } else {
      printRecordSummary(record);
    }
    return record.verdict === 'MISMATCH_ROUTED' ? 2 : 0;
  }

  if (command === 'analyze') {
    const filePath = args[0];
    if (!filePath) {
      console.error('用法: codex-fp analyze <样本文件.txt|.json|.jsonl> [-m <声明模型>]');
      return 1;
    }
    const raw = await readFile(filePath, 'utf8');
    let outputs = [];
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && typeof parsed[0] === 'number') {
        outputs = [{ text: trimmed, expected_count: parsed.length }];
      } else if (Array.isArray(parsed)) {
        outputs = parsed.map((item) => (typeof item === 'string'
          ? { text: item, expected_count: parseLenientNumbers(item).length || 300 }
          : { text: String(item.text || JSON.stringify(item.numbers || [])), expected_count: Number(item.expected_count || 300) }));
      }
    } else if (trimmed.includes('\n') && trimmed.split('\n')[0].trim().startsWith('{')) {
      for (const line of trimmed.split('\n')) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        outputs.push({ text: String(obj.text || JSON.stringify(obj.numbers || [])), expected_count: Number(obj.expected_count || 300) });
      }
    } else {
      outputs = [{ text: trimmed, expected_count: parseLenientNumbers(trimmed).length || 300 }];
    }

    const { results } = await registry.analyzeAll(outputs, {
      selected: flags.backends || 'auto',
      operatingPoint: flags['operating-point'] || config.operatingPoint,
      declaredModel: typeof flags.model === 'string' ? flags.model : null,
    }, env);
    const comparison = compareFingerprints({
      declaredModel: typeof flags.model === 'string' ? flags.model : null,
      backendResults: results,
      samples: [],
    });

    if (flags.json) {
      console.log(JSON.stringify(comparison, null, 2));
    } else {
      printRecordSummary({
        effectiveMode: 'offline',
        declared: { cacheScope: 'offline' },
        ...comparison,
        perBackend: comparison.perBackend.map((b) => ({ ...b, candidates: b.analysis?.candidates || [] })),
      });
    }
    return comparison.verdict === 'MISMATCH_ROUTED' ? 2 : 0;
  }

  if (command === 'enroll') {
    const label = flags.label || args[0];
    if (!label) {
      console.error('用法: codex-fp enroll --label <模型标签> [-m <模型>] [-k 3] [--file <样本文件>]');
      return 1;
    }
    let outputs = [];
    let metadata = {};
    if (flags.file) {
      const raw = await readFile(flags.file, 'utf8');
      outputs = [{ text: raw, expected_count: parseLenientNumbers(raw).length || 300 }];
      metadata = { source: flags.file };
    } else {
      const mode = flags.mode || (flags.thread ? 'fork' : 'fresh');
      const probe = await collectCodexProbeSamples({
        mode,
        threadId: typeof flags.thread === 'string' ? flags.thread : null,
        model: typeof flags.model === 'string' ? flags.model : label,
        reasoningEffort: typeof flags.effort === 'string' ? flags.effort : null,
        samples: Number(flags.samples || 3),
        sampleCounts: config.sampleCounts,
        languages: config.defaultLanguages,
        codexPath: config.codexPath,
        env,
        onProgress: (ev) => {
          if (ev.stage === 'sample_start') process.stderr.write(`  [基线采集 ${ev.index}/${ev.total}] ...\n`);
        },
      });
      if (!probe.samples.length) {
        console.error('基线采集失败：未获得有效数字样本');
        return 1;
      }
      outputs = probe.samples.map((s) => ({ text: s.text, numbers: s.numbers, expected_count: s.expected_count }));
      metadata = { declared: probe.declared };
    }

    const entry = await registry.local.enroll({
      label,
      model: typeof flags.model === 'string' ? flags.model : label,
      outputs,
      metadata,
    });
    console.log(color(C.green, `✓ 已录入本地基线 "${entry.id}" (累计样本数: ${entry.sampleCount}, 总数字数: ${entry.counts.totalNumbers})`));
    return 0;
  }

  if (command === 'history') {
    const limit = Number(flags.limit || 20);
    const items = await store.readHistory({
      limit,
      threadId: typeof flags.thread === 'string' ? flags.thread : null,
    });
    if (flags.json) {
      console.log(JSON.stringify(items, null, 2));
      return 0;
    }
    if (!items.length) {
      console.log('暂无历史核验记录。');
      return 0;
    }
    for (const item of items) {
      console.log(`${item.timestamp}  ${formatVerdictBadge(item.verdict, item.severity)}  declared=${item.declaredModel || '-'}  pred=${item.predictedModel || '-'}  mode=${item.effectiveMode}`);
    }
    return 0;
  }

  if (command === 'watch') {
    const watcher = new PassiveCodexWatcher({
      config,
      registry,
      store,
      intervalMs: Number(flags.interval || config.watchIntervalSeconds || 60) * 1000,
      minGapMs: Number(flags['min-gap'] || config.watchMinGapSeconds || 300) * 1000,
      samples: Number(flags.samples || config.defaultSamples || 2),
      backends: flags.backends || 'auto',
      operatingPoint: flags['operating-point'] || config.operatingPoint,
      confirmRetries: flags['confirm-retries'] != null ? Number(flags['confirm-retries']) : config.confirmRetries,
      targetThreadId: typeof flags.thread === 'string' ? flags.thread : null,
      env,
    });

    watcher.on('started', (info) => {
      console.log(color(C.green, `✓ 被动无干扰监控已启动 (轮询间隔=${info.intervalMs / 1000}s, 冷却=${info.minGapMs / 1000}s)`));
      console.log(color(C.dim, '  不安装 Codex Hook，不阻断主会话。按 Ctrl+C 退出。\n'));
    });
    watcher.on('probe_start', (ev) => {
      console.log(`[${new Date().toLocaleTimeString()}] 开始非侵入式内存 Fork 核验: ${ev.threadId.slice(0, 12)}… (declared=${ev.model})`);
    });
    watcher.on('probe_done', (rec) => {
      console.log(`[${new Date().toLocaleTimeString()}] ${formatVerdictBadge(rec.verdict, rec.severity)} declared=${rec.declaredModel} -> pred=${rec.predictedModel || '-'} (${((rec.confidence || 0) * 100).toFixed(1)}%)`);
      if (rec.verdict === 'MISMATCH_ROUTED') {
        console.log(color(C.red + C.bold, `  ⚠ 告警: ${rec.summary}`));
      }
    });
    watcher.on('probe_error', (ev) => {
      console.error(color(C.yellow, `[探针异常] ${ev.threadId}: ${ev.error}`));
    });
    watcher.on('error', (err) => {
      console.error(color(C.red, `[监控错误] ${err.message}`));
    });

    watcher.start();
    await new Promise((resolve) => {
      const stop = () => { watcher.stop(); resolve(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }

  if (command === 'app') {
    if (flags.host && !['127.0.0.1', 'localhost', '::1'].includes(flags.host)) {
      throw new Error('app 仅支持本机回环地址，请移除 --host 参数。');
    }
    if (flags.port !== undefined && (typeof flags.port !== 'string' || !/^\d+$/.test(flags.port))) {
      throw new Error('--port 必须是 0–65535 的整数。');
    }
    const port = flags.port === undefined ? config.dashboardPort : Number(flags.port);
    const srv = await startClientApp({ config, registry, store, port, env });
    console.log(color(C.green + C.bold, `\n✓ Codex Fingerprint 客户端已启动 ${srv.url}`));
    console.log(color(C.dim, '  仅监听本机回环地址，按 Ctrl+C 关闭。\n'));
    const closed = new Promise((resolve, reject) => {
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
        try { await srv.close(); resolve(); }
        catch (err) { reject(err); }
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    if (!flags['no-open']) {
      const result = await openBrowser(srv.url, { env });
      if (!result.opened) console.log(result.reason);
    }
    await closed;
    return 0;
  }

  if (command === 'dashboard') {
    const port = flags.port ? Number(flags.port) : config.dashboardPort;
    const host = flags.host || config.dashboardHost || '127.0.0.1';
    const srv = await startDashboardServer({ config, registry, store, host, port, env });
    console.log(color(C.green + C.bold, `\n✓ Codex Fingerprint 实时面板已启动: ${srv.url}`));
    console.log(color(C.dim, '  仅监听本机回环地址，不修改 ~/.codex，按 Ctrl+C 关闭。\n'));
    await new Promise((resolve) => {
      const shutdown = async () => { await srv.close(); resolve(); };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    return 0;
  }

  console.error(`未知命令: ${command}\n运行 \`codex-fp --help\` 查看帮助。`);
  return 1;
}
