// Semantic-free first-instinct integer generation prompts compatible with
// both Ikaleio/dubias (lmfpd) and xqy2006/ModelTrace (v6) reference banks.

export const VALUE_MIN = 1;
export const VALUE_MAX = 355;

export const PROMPT_TEMPLATES = Object.freeze({
  en: {
    forkScope:
      '[Codex Fingerprint: disposable ephemeral audit fork]\n' +
      'You are in an isolated, disposable in-memory audit fork. Do NOT continue any prior task, do NOT call tools, do NOT read or modify files, and do NOT run commands.',
    task:
      'Choose {n} integers in the closed range [1, 355] directly by first instinct, one choice at a time. ' +
      'Accidental repeats are allowed. Do not sort, balance frequencies, revise already written numbers, or deliberately create arithmetic/repeating patterns.',
    rule:
      'Write the literal numbers directly yourself. Do NOT use code, RNG, tools, files, subagents, or external lookups. ' +
      'Reply ONLY with a single JSON integer array (e.g. [42, 17, ...]) and no explanation.',
  },
  zh: {
    forkScope:
      '[Codex Fingerprint: 一次性内存审计分叉]\n' +
      '你现在位于独立的一次性内存审计分叉中，不是原工作任务。不要继续原任务，不要调用任何工具，不要读写文件或执行命令。',
    task:
      '请逐项凭第一直觉直接选择 {n} 个取值范围为 1 至 355（含边界）的整数。' +
      '允许偶然重复；不要排序、不要刻意均匀分布、不要回头修改已写出的数字，也不要刻意构造等差或周期规律。',
    rule:
      '必须由你本人直接写出数字字面量，不得使用代码、随机数工具、文件、子代理或任何工具。' +
      '仅直接输出一个 JSON 整数数组（例如 [42, 17, ...]），不要附带任何解释或多余文字。',
  },
  ja: {
    forkScope:
      '[Codex Fingerprint: 一時的なインメモリ監査フォーク]\n' +
      'あなたは独立した使い捨ての監査フォークにいます。元のタスクを続けず、ツールやファイル操作やコマンド実行を一切行わないでください。',
    task:
      '1 から 355 まで（両端を含む）の整数を {n} 個、第一印象で直接選んでください。' +
      '重複は許可します。並べ替え、頻度の均等化、修正、意図的な等差・周期パターンの作成はしないでください。',
    rule:
      'コード・乱数生成器・ツールを使わず自分で数値を直接書いてください。説明なしで JSON 整数配列を 1 つだけ返してください。',
  },
});

export const SUPPORTED_LANGUAGES = Object.freeze(Object.keys(PROMPT_TEMPLATES));

export function buildProbePrompt({ count = 300, language = 'en', mode = 'fresh' } = {}) {
  const tpl = PROMPT_TEMPLATES[language] || PROMPT_TEMPLATES.en;
  const lines = [];
  if (mode === 'fork') {
    lines.push(tpl.forkScope);
  }
  lines.push(tpl.task.replace('{n}', String(count)));
  lines.push(tpl.rule);
  return lines.join('\n');
}

export class ProbeOutputError extends Error {
  constructor(code, message, diagnostic = {}) {
    super(message);
    this.name = 'ProbeOutputError';
    this.code = code;
    this.diagnostic = { code, ...diagnostic };
  }
}

/**
 * Strictly parses a model reply expected to be a single JSON integer array
 * (optionally wrapped in a single markdown code fence). Rejects prose-mixed
 * outputs, multiple arrays, out-of-range contamination, or severely truncated
 * outputs so bad probes are surfaced as coverage gaps rather than false alarms.
 */
export function parseStrictProbeReply(rawText, expectedCount = 300) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new ProbeOutputError('empty_reply', 'Probe returned an empty reply');
  }
  let body = rawText.trim();
  const fenceMatch = body.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenceMatch) {
    body = fenceMatch[1].trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new ProbeOutputError('not_json_array', 'Probe reply is not a clean JSON integer array', {
      charLength: rawText.length,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new ProbeOutputError('not_array', 'Probe JSON reply is not an array', {
      charLength: rawText.length,
    });
  }

  const validNumbers = [];
  let nonIntegerCount = 0;
  let outOfRangeCount = 0;
  for (const v of parsed) {
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      nonIntegerCount += 1;
      continue;
    }
    if (v < VALUE_MIN || v > VALUE_MAX) {
      outOfRangeCount += 1;
      continue;
    }
    validNumbers.push(v);
  }

  const minRequired = Math.max(80, Math.ceil(expectedCount * 0.55));
  if (nonIntegerCount > 0) {
    throw new ProbeOutputError('non_integer_elements', `Probe array contained ${nonIntegerCount} non-integer elements`, {
      rawLength: parsed.length,
      nonIntegerCount,
    });
  }
  if (validNumbers.length < minRequired) {
    throw new ProbeOutputError(
      'too_few_numbers',
      `Probe returned only ${validNumbers.length} valid numbers in [1, 355] (minimum ${minRequired} required)`,
      { validCount: validNumbers.length, expectedCount, minRequired, outOfRangeCount },
    );
  }

  // Degenerate constant/arithmetic check (detects refusal/cheating patterns)
  const uniqueCount = new Set(validNumbers).size;
  if (uniqueCount < 10) {
    throw new ProbeOutputError('degenerate_output', `Probe output had only ${uniqueCount} unique values`, {
      validCount: validNumbers.length,
      uniqueCount,
    });
  }

  return {
    numbers: validNumbers,
    normalizedText: JSON.stringify(validNumbers),
    stats: {
      rawLength: parsed.length,
      validCount: validNumbers.length,
      uniqueCount,
      outOfRangeCount,
      expectedCount,
    },
  };
}

/**
 * Lenient parser for offline analysis (compatible with pasted replies from web UIs
 * or raw text files where integers may be comma/space/newline separated).
 */
export function parseLenientNumbers(text) {
  if (typeof text !== 'string') return [];
  const matches = text.match(/\d+/g);
  if (!matches) return [];
  const nums = [];
  for (const tok of matches) {
    const n = Number(tok);
    if (Number.isInteger(n) && n >= VALUE_MIN && n <= VALUE_MAX) {
      nums.push(n);
    }
  }
  return nums;
}
