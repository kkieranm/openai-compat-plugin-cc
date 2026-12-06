// A pass-through proxy between the companion and a real model server. It
// counts chat-completion requests, hashes the first one's `messages` and `max_tokens`, and times
// first byte and total for it; discovery probes pass through uncounted. The
// cell's status (identical / diverged / retried) is decided from this record,
// not from what the companion says it sent.
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hashRequest } from './local-arm.mjs';

/** Proxies to `upstreamBaseUrl` (e.g. `http://127.0.0.1:1234/v1`); returns its own base URL and a live record. */
export async function startRecordingProxy(upstreamBaseUrl) {
  const upstream = new URL(upstreamBaseUrl);
  const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;
  const prefix = upstream.pathname.replace(/\/$/, '');
  const record = { requests: 0, firstSha: null, proxyFirstByteMs: null, proxyTotalMs: null };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const isChat = req.method === 'POST' && req.url.endsWith('/chat/completions');
      const first = isChat && record.requests === 0;
      if (isChat) {
        record.requests += 1;
        if (first) {
          try { record.firstSha = hashRequest(JSON.parse(body.toString('utf8'))); } catch { record.firstSha = 'unparseable'; }
        }
      }
      const started = performance.now();
      // The proxy serves at /v1; vendor probes (/health, /api/v0/models) are origin-relative.
      const path = req.url.startsWith('/v1/') ? prefix + req.url.slice(3) : req.url;
      const headers = { ...req.headers, host: upstream.host, 'content-length': body.length };
      const out = send({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method: req.method, path, headers }, (up) => {
        res.writeHead(up.statusCode, up.headers);
        let seen = false;
        up.on('data', (c) => {
          if (first && !seen) { seen = true; record.proxyFirstByteMs = Math.round(performance.now() - started); }
          res.write(c);
        });
        up.on('end', () => {
          if (first) record.proxyTotalMs = Math.round(performance.now() - started);
          res.end();
        });
        // An upstream stream that ends unfinished is the client's drop too.
        up.on('close', () => { if (!up.complete) res.destroy(); });
      });
      // A client that abandons the response ends the upstream request, so the server stops generating.
      res.on('close', () => { if (!res.writableFinished) out.destroy(); });
      out.on('error', (error) => {
        if (res.destroyed || res.headersSent) { res.destroy(); return; }
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `bench proxy: ${error.message}` } }));
      });
      out.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    record,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
