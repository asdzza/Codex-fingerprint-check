import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/**
 * Optional read-through localhost transport for direct ChatGPT-logged-in Codex
 * sessions when no HTTP/HTTPS proxy or custom CA is configured.
 *
 * It only rewrites the `session-id` request header to reuse the source thread's
 * prompt-cache routing session on an ephemeral fork while keeping the disposable
 * `thread-id` isolated. Bodies (including compressed HTTP and WebSocket frames)
 * are piped verbatim and never inspected, logged, or persisted.
 */
export async function startSessionCacheTransport({
  sessionId,
  sourceThreadId,
  upstream = 'https://chatgpt.com/backend-api/codex/',
  requestImpl = https.request,
}) {
  if (!UUID_RE.test(sessionId || '') || !UUID_RE.test(sourceThreadId || '')) {
    throw new Error('Invalid UUID for session cache transport');
  }
  const destination = new URL(upstream);
  if (destination.protocol !== 'https:' || destination.username || destination.password) {
    throw new Error('Invalid upstream URL for session cache transport');
  }

  const secret = randomBytes(24).toString('hex');
  const routePrefix = `/${secret}/`;
  const allowedThreads = new Set();
  const sockets = new Set();
  const outgoing = new Set();
  let closed = false;

  const track = (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    return sock;
  };

  const resolveRequest = (req, upgrade) => {
    if (closed || !req.url?.startsWith(routePrefix)) return null;
    const relative = req.url.slice(routePrefix.length);
    if (!(upgrade ? relative === 'responses' : /^(?:models(?:\?[^#]*)?|responses)$/.test(relative))) {
      return null;
    }
    if (relative.startsWith('models')) {
      if (upgrade || req.method !== 'GET') return null;
    } else {
      if (req.method !== (upgrade ? 'GET' : 'POST')) return null;
      const tid = req.headers['thread-id'];
      if (!allowedThreads.has(tid) || !req.headers.authorization || !UUID_RE.test(req.headers['session-id'] || '')) {
        return null;
      }
    }
    const url = new URL(relative, destination);
    const headers = { ...req.headers, host: url.host };
    if (!relative.startsWith('models')) {
      headers['session-id'] = sessionId;
    }
    return { url, headers };
  };

  const send = (req, params, listener) => {
    const remote = requestImpl(params.url, { method: req.method, headers: params.headers }, listener);
    outgoing.add(remote);
    remote.once('close', () => outgoing.delete(remote));
    return remote;
  };

  const server = http.createServer((req, res) => {
    const params = resolveRequest(req, false);
    if (!params) {
      req.resume();
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    let remote;
    try {
      remote = send(req, params, (upstreamRes) => {
        remote.setTimeout(0);
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        upstreamRes.on('error', () => res.destroy());
        upstreamRes.pipe(res);
      });
    } catch {
      res.writeHead(502).end();
      return;
    }
    remote.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on('error', () => remote.destroy());
    res.on('close', () => remote.destroy());
    req.pipe(remote);
  });

  server.on('connection', track);
  server.on('upgrade', (req, socket, head) => {
    const params = resolveRequest(req, true);
    if (!params) {
      socket.destroy();
      return;
    }
    let remote;
    try {
      remote = send(req, params);
    } catch {
      socket.destroy();
      return;
    }
    remote.once('upgrade', (response, upstreamSocket, upstreamHead) => {
      remote.setTimeout(0);
      track(upstreamSocket);
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      socket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.on('error', () => socket.destroy());
      socket.on('close', () => upstreamSocket.destroy());
      upstreamSocket.on('close', () => socket.destroy());
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });
    remote.once('response', (response) => {
      response.resume();
      socket.destroy();
    });
    remote.on('error', () => socket.destroy());
    socket.once('close', () => remote.destroy());
    remote.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    mode: 'source_session',
    url: `http://127.0.0.1:${server.address().port}/${secret}`,
    authorize(threadId) {
      if (closed || !UUID_RE.test(threadId || '') || threadId === sourceThreadId) {
        throw new Error('Only disposable ephemeral fork threads may use the cache transport');
      }
      allowedThreads.add(threadId);
    },
    async close() {
      if (closed) return;
      closed = true;
      allowedThreads.clear();
      for (const remote of outgoing) remote.destroy();
      for (const sock of sockets) sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function prepareCacheTransport(client, sourceMeta, env = process.env) {
  if (sourceMeta.provider !== 'openai' || !UUID_RE.test(sourceMeta.cacheSessionId || '')) {
    return null;
  }
  const hasProxyOrCustomCa = [
    'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy',
    'CODEX_CA_CERTIFICATE', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CODEX_NETWORK_PROXY_ACTIVE',
  ].some((k) => Boolean(env[k]));
  if (hasProxyOrCustomCa) return null;

  try {
    const [{ account }, { config }] = await Promise.all([
      client.request('account/read', { refreshToken: false }),
      client.request('config/read', { cwd: sourceMeta.cwd, includeLayers: false }),
    ]);
    if (
      account?.type !== 'chatgpt'
      || config?.openai_base_url
      || !/^https:\/\/chatgpt\.com\/backend-api\/?$/.test(config?.chatgpt_base_url || '')
    ) {
      return null;
    }
    return await startSessionCacheTransport({
      sessionId: sourceMeta.cacheSessionId,
      sourceThreadId: sourceMeta.threadId,
    });
  } catch {
    return null;
  }
}
