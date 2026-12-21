import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { CodexAppServerClient, collectCodexProbeSamples } from '../src/codex-client.mjs';

function makeSample(n, seed = 31) {
  const arr = [];
  let x = seed;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    arr.push((x % 355) + 1);
  }
  return arr;
}

function createFakeCodexServer(handler) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = new EventEmitter();
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.killed = false;
  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      setImmediate(() => child.emit('exit', 0));
    }
  };
  stdin.on('end', () => child.kill());

  const sendToClient = (obj) => {
    if (!child.killed) stdout.write(JSON.stringify(obj) + '\n');
  };

  let buf = '';
  const received = [];
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      handler(msg, sendToClient, received);
    }
  });

  return { child, received, sendToClient };
}

test('fork mode enforces ephemeral read-only fork, rejects server tool requests, and returns parsed samples', async () => {
  const seenForkParams = [];
  const rejectedServerCalls = [];
  const sourceId = '11111111-1111-4111-8111-111111111111';
  const forkId = '22222222-2222-4222-8222-222222222222';
  const turnId = 'turn-last-completed';

  const connect = async () => {
    const { child } = createFakeCodexServer((msg, send) => {
      if (msg.error && msg.id === 9001) {
        rejectedServerCalls.push(msg);
        return;
      }
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'codex-mock/0.179.0' } });
      } else if (msg.method === 'thread/read') {
        send({
          id: msg.id,
          result: {
            thread: {
              id: sourceId,
              name: 'Active Work Session',
              model: 'gpt-6.2-astra',
              modelProvider: 'openai',
              reasoningEffort: 'high',
              cwd: '/tmp',
              ephemeral: false,
            },
          },
        });
      } else if (msg.method === 'thread/turns/list') {
        send({
          id: msg.id,
          result: {
            data: [
              { id: 'turn-running-interrupted', status: 'interrupted', completedAt: null },
              { id: 'turn-running', status: 'inProgress', completedAt: null },
              { id: turnId, status: 'completed', completedAt: 1797732801 },
            ],
          },
        });
      } else if (msg.method === 'thread/fork') {
        seenForkParams.push(msg.params);
        send({
          id: msg.id,
          result: {
            thread: { id: forkId, ephemeral: true, path: null, forkedFromId: sourceId, cwd: '/tmp' },
            model: 'gpt-6.2-astra',
            modelProvider: 'openai',
            reasoningEffort: 'high',
          },
        });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 'probe-turn-1' } } });
        send({ method: 'turn/started', params: { threadId: forkId, turn: { id: 'probe-turn-1' } } });
        // Simulate server attempting a tool approval request -> client MUST reject with -32601
        send({ id: 9001, method: 'item/commandExecution/requestApproval', params: { threadId: forkId } });
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: forkId,
            turnId: 'probe-turn-1',
            tokenUsage: { last: { inputTokens: 1200, cachedInputTokens: 900, outputTokens: 350 } },
          },
        });
        send({
          method: 'item/completed',
          params: {
            threadId: forkId,
            item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(makeSample(300)) },
          },
        });
        send({ method: 'turn/completed', params: { threadId: forkId, turn: { id: 'probe-turn-1', status: 'completed' } } });
      } else if (msg.method === 'turn/interrupt') {
        send({ id: msg.id, result: {} });
      }
    });
    const client = new CodexAppServerClient(child);
    await client.request('initialize', { clientInfo: { name: 'test', version: '0' } });
    return client;
  };

  const res = await collectCodexProbeSamples({
    mode: 'fork',
    threadId: sourceId,
    samples: 1,
    useCacheTransport: false,
    connect,
  });

  assert.equal(res.effectiveMode, 'fork');
  assert.equal(res.samples.length, 1);
  assert.equal(res.samples[0].numbers.length, 300);
  assert.equal(res.samples[0].cacheHit, true);
  assert.equal(seenForkParams.length, 1);
  assert.equal(seenForkParams[0].ephemeral, true);
  assert.equal(seenForkParams[0].sandbox, 'read-only');
  assert.equal(seenForkParams[0].lastTurnId, turnId);
  assert.equal(rejectedServerCalls.length, 1);
  assert.equal(rejectedServerCalls[0].error.code, -32601);
});

test('probe immediately aborts if model attempts tool execution item', async () => {
  const forkId = '33333333-3333-4333-8333-333333333333';
  const connect = async () => {
    const { child } = createFakeCodexServer((msg, send) => {
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: { model: 'gpt-6.2-astra' } } });
      else if (msg.method === 'thread/start') {
        send({ id: msg.id, result: { thread: { id: forkId, ephemeral: true, path: null }, model: 'gpt-6.2-astra', modelProvider: 'openai' } });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't1' } } });
        send({ method: 'turn/started', params: { threadId: forkId, turn: { id: 't1' } } });
        send({ method: 'item/started', params: { threadId: forkId, item: { type: 'commandExecution' } } });
      } else if (msg.method === 'turn/interrupt') {
        send({ id: msg.id, result: {} });
      }
    });
    const client = new CodexAppServerClient(child);
    await client.request('initialize', {});
    return client;
  };

  const res = await collectCodexProbeSamples({ mode: 'fresh', samples: 1, connect });
  assert.equal(res.samples.length, 0);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'tool_attempted');
});

test('transport kills child if an unrequested turn starts', async () => {
  const { child, sendToClient } = createFakeCodexServer((msg, send) => {
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  });
  const client = new CodexAppServerClient(child);
  await client.request('initialize', {});
  sendToClient({ method: 'turn/started', params: { threadId: 'unexpected-thread' } });
  await client.exited;
  assert.equal(client.failure?.code, 'UNREQUESTED_TURN');
  assert.equal(child.killed, true);
});
