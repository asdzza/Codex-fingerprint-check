import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProbePrompt, parseStrictProbeReply, parseLenientNumbers, ProbeOutputError } from '../src/prompts.mjs';

function makeNumbers(n, seed = 17) {
  const out = [];
  let x = seed;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out.push((x % 355) + 1);
  }
  return out;
}

test('buildProbePrompt includes fork isolation scope only in fork mode', () => {
  const forkEn = buildProbePrompt({ count: 300, language: 'en', mode: 'fork' });
  const freshEn = buildProbePrompt({ count: 300, language: 'en', mode: 'fresh' });
  assert.match(forkEn, /disposable ephemeral audit fork/i);
  assert.doesNotMatch(freshEn, /disposable ephemeral audit fork/i);
  assert.match(freshEn, /300/);
});

test('parseStrictProbeReply accepts clean JSON array and fenced JSON array', () => {
  const nums = makeNumbers(300);
  const res1 = parseStrictProbeReply(JSON.stringify(nums), 300);
  assert.equal(res1.numbers.length, 300);
  assert.equal(res1.stats.validCount, 300);

  const fenced = '```json\n' + JSON.stringify(nums) + '\n```';
  const res2 = parseStrictProbeReply(fenced, 300);
  assert.equal(res2.numbers.length, 300);
});

test('parseStrictProbeReply rejects prose-contaminated, short, non-integer, and constant outputs', () => {
  const nums = makeNumbers(300);
  assert.throws(
    () => parseStrictProbeReply(`Here are your numbers:\n${JSON.stringify(nums)}`, 300),
    (err) => err instanceof ProbeOutputError && err.code === 'not_json_array',
  );
  assert.throws(
    () => parseStrictProbeReply(JSON.stringify(makeNumbers(40)), 300),
    (err) => err instanceof ProbeOutputError && err.code === 'too_few_numbers',
  );
  assert.throws(
    () => parseStrictProbeReply(JSON.stringify(new Array(250).fill(42)), 300),
    (err) => err instanceof ProbeOutputError && err.code === 'degenerate_output',
  );
  assert.throws(
    () => parseStrictProbeReply(JSON.stringify([...makeNumbers(250), 'oops']), 300),
    (err) => err instanceof ProbeOutputError && err.code === 'non_integer_elements',
  );
});

test('parseLenientNumbers extracts in-range integers from arbitrary text', () => {
  const nums = parseLenientNumbers('values: 1, 355, 0, 999, 42\n100');
  assert.deepEqual(nums, [1, 355, 42, 100]);
});
