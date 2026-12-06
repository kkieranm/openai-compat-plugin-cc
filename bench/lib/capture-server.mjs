// A stand-in OpenAI-compatible server that records the chat request the
// companion builds for a case and answers with a stub. That recorded request
// is the case's canonical input: the local arm must reproduce it byte for byte
// and the Claude arm is handed it verbatim.
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { DEFAULT_WINDOW, hashRequest, runReview, writeProviders } from './local-arm.mjs';

const CAPTURE_MODEL = 'capture';

function sse(response, text) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  const frame = (delta, finish = null) => ({ id: 'capture', object: 'chat.completion.chunk', model: CAPTURE_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });
  for (const f of [frame({ role: 'assistant', content: text }), frame({}, 'stop')]) {
    response.write(`data: ${JSON.stringify(f)}\n\n`);
  }
  response.write(`data: ${JSON.stringify({ id: 'capture', object: 'chat.completion.chunk', model: CAPTURE_MODEL, choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  response.end('data: [DONE]\n\n');
}

/** Serves `/v1/models` and a stubbed `/v1/chat/completions`; every other path is 404. */
async function startCaptureServer() {
  const chats = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (c) => { body += c; });
    request.on('end', () => {
      if (request.method === 'POST' && request.url.endsWith('/chat/completions')) {
        chats.push(JSON.parse(body));
        sse(response, '{"findings": [], "summary": "capture"}');
      } else if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: CAPTURE_MODEL, object: 'model' }] }));
      } else {
        response.writeHead(404);
        response.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    chats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * The canonical request for the case materialised at `repoDir`: the companion
 * reviews it against the capture server at window `window`. Throws unless
 * exactly one chat request was made and it carries a system and a user message
 * and a `max_tokens`.
 */
export async function captureCanonical(repoDir, { window = DEFAULT_WINDOW } = {}) {
  const server = await startCaptureServer();
  let configPath = null;
  try {
    configPath = writeProviders({ baseUrl: server.baseUrl, model: CAPTURE_MODEL, window });
    const review = await runReview(repoDir, { configPath });
    if (server.chats.length !== 1) {
      throw new Error(`capture expected one chat request, saw ${server.chats.length}; companion exit ${review.status}: ${review.stderr.slice(-500)}`);
    }
    const { messages, max_tokens: maxTokens } = server.chats[0];
    if (!Number.isInteger(maxTokens)) throw new Error(`capture expected the request to carry an integer max_tokens, saw ${JSON.stringify(maxTokens)}`);
    const roles = messages.map((m) => m.role).join(',');
    if (roles !== 'system,user' || messages.some((m) => typeof m.content !== 'string')) {
      throw new Error(`capture expected [system, user] text messages, saw [${roles}]`);
    }
    return { messages, max_tokens: maxTokens, sha256: hashRequest({ messages, max_tokens: maxTokens }) };
  } finally {
    await server.close();
    if (configPath) rmSync(dirname(configPath), { recursive: true, force: true });
  }
}
