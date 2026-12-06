// The local-model arm: the real companion's `review --json` against a
// materialised case, through a providers file that pins the context window so
// every server is handed the same prompt.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProfile, configPath as providersPath } from '../../plugins/oai/scripts/lib/config.mjs';
import { UserError } from '../../plugins/oai/scripts/lib/errors.mjs';
import { substitution } from '../../plugins/oai/scripts/lib/model-identity.mjs';
import { discoverModels, windowFor } from '../../plugins/oai/scripts/lib/model-info.mjs';

const COMPANION = fileURLToPath(new URL('../../plugins/oai/scripts/oai-companion.mjs', import.meta.url));

/** The bench-wide context window; recorded with every result. */
export const DEFAULT_WINDOW = 61696;

/**
 * Flags shared by the capture pass and the local arm, so both send the same
 * request. No `--cache-buster`: it prepends to the system prompt.
 */
const REVIEW_ARGS = Object.freeze(['review', '--json', '--max-attempts', '1']);

/**
 * Reasons a failed attempt records when the model itself was reached and gave no
 * usable reply (all written by the plugin: `review-request.mjs`,
 * `review-unparsed.mjs`, `stream-collect.mjs`). Any other failure, including one
 * with no reason, is not counted as the model's reply.
 */
export const MODEL_SIDE_REASONS = Object.freeze(['reasoning-only', 'empty-answer', 'token-exhaustion', 'token-reserve-cutoff']);

/** Failed first attempts the companion answers with a salvage follow-up (the plugin's own set, in `review-request.mjs`). */
export const SALVAGE_REASONS = Object.freeze(['reasoning-only', 'token-reserve-cutoff']);

const attemptsOf = (json) => (Array.isArray(json?.attempts) ? json.attempts : []);

/**
 * True when the companion's `--json` ledger shows the model answered, or failed
 * in a model-side way. A first attempt that failed for any other reason decides
 * the cell: no model response was seen, whatever a later attempt did.
 */
export function modelAnswered(json) {
  const attempts = attemptsOf(json);
  const [first] = attempts;
  if (first?.outcome === 'failed' && !MODEL_SIDE_REASONS.includes(first.reason)) return false;
  return attempts.some((a) => a?.outcome === 'answered' || (a?.outcome === 'failed' && MODEL_SIDE_REASONS.includes(a.reason)));
}

const CUT_SHORT_REASONS = Object.freeze(['token-exhaustion', 'token-reserve-cutoff']);

/** True when the reply was cut short: it hit the length cap, or the review or an attempt ran out of tokens. */
export function cutShort(json) {
  return json?.finishReason === 'length' || CUT_SHORT_REASONS.includes(json?.reason) || attemptsOf(json).some((a) => CUT_SHORT_REASONS.includes(a?.reason));
}

/**
 * The canonical input's identity: SHA-256 of the request's `messages` and
 * `max_tokens`. The reserve decides whether a reply is cut short, so it is part
 * of the canonical request; a local run is held to it, and a Claude run, which
 * cannot set it, is not.
 */
export function hashRequest({ messages, max_tokens: maxTokens }) {
  return createHash('sha256').update(JSON.stringify({ messages, max_tokens: maxTokens })).digest('hex');
}

/**
 * A providers file holding one profile, written to a fresh temp dir. `extra`
 * carries profile fields such as `apiKey` or budget settings.
 */
export function writeProviders({ baseUrl, model, window = DEFAULT_WINDOW, extra = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'oai-review-bench-cfg-'));
  const path = join(dir, 'providers.json');
  const profile = { ...extra, baseUrl, defaultModel: model, contextLength: window };
  writeFileSync(path, JSON.stringify({ defaultProvider: 'bench', providers: { bench: profile } }, null, 2));
  return path;
}

/** Runs the companion's review in `repoDir`; async, so an in-process server keeps answering. */
export function runReview(repoDir, { configPath, args = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COMPANION, ...REVIEW_ARGS, ...args], {
      cwd: repoDir,
      env: { ...process.env, OAI_PLUGIN_CONFIG: configPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* not JSON: an error exit */ }
      resolve({ status, signal, stdout, stderr, json });
    });
  });
}

/**
 * True when the first request got a model-side failure the companion answered
 * with a follow-up (salvage): the first attempt failed `reasoning-only` or
 * `token-reserve-cutoff` and the proxy counted more than one request.
 */
export function isSalvaged(json, proxy) {
  const [first] = attemptsOf(json);
  return first?.outcome === 'failed' && SALVAGE_REASONS.includes(first.reason) && proxy.requests > 1;
}

const finiteOrNull = (v) => (Number.isFinite(v) ? v : null);

/**
 * The companion's own timings for one attempt: `prefillMs` is its first-text
 * boundary (role-only frames and keepalives do not count). Null when there is
 * no attempt to read.
 */
function timingsOf(attempt) {
  const prefill = finiteOrNull(attempt?.prefillMs);
  const generation = finiteOrNull(attempt?.generationMs);
  return { firstTokenMs: prefill, generationMs: generation, totalMs: prefill !== null && generation !== null ? prefill + generation : null };
}

/**
 * One local-arm run's record from the companion's `--json` and the proxy's
 * view of the traffic. A review is readable when the companion parsed findings
 * (an empty list counts). A cell is `failed` unless the model answered, so a
 * dead server or a dropped stream is retried on resume and never scored. A
 * reply from a model other than the one requested (the plugin's own
 * `substitution` judgement) is `substituted` and never scored, whether the
 * envelope is a success or a model-side failure: a failure that followed a
 * reply carries that reply's served id, and a failure before any reply carries
 * none and stays `failed`. `identityCheckable` (from the server's discovery:
 * true only when it lists a per-model catalogue) rides every record; without a
 * catalogue the served id cannot confirm the model. A salvaged cell (the first
 * attempt failed model-side and the companion sent a follow-up) is `retried`:
 * final, never scored, judged or checked for substitution, whatever either
 * reply's id was. It has no findings and is unreadable, its timings are those of
 * the first attempt, and the follow-up's output is kept under `salvage` and
 * never judged. Timings come from the companion's attempt for the
 * record (the salvaged first attempt, else the last that answered); the proxy's
 * own readings are kept as `proxyFirstByteMs` and `proxyTotalMs`.
 */
export function localRecord({ review, proxy, canonicalSha, effort = null, identityCheckable = null }) {
  const j = review.json;
  const salvaged = modelAnswered(j) && isSalvaged(j, proxy);
  const swap = modelAnswered(j) && !salvaged ? substitution(j?.requestedModel, j?.model, j?.declaredServedModel) : null;
  const status = salvaged ? 'retried' : swap ? 'substituted' : modelAnswered(j) ? cellStatus({ requests: proxy.requests, firstSha: proxy.firstSha, canonicalSha }) : 'failed';
  const failure = status === 'failed' && j
    ? { reason: j.reason ?? null, message: j.message ?? null, attempts: Array.isArray(j.attempts) ? j.attempts.map((a) => ({ outcome: a?.outcome ?? null, reason: a?.reason ?? null })) : null }
    : {};
  const [first] = attemptsOf(j);
  const timings = timingsOf(salvaged ? first : [...attemptsOf(j)].reverse().find((a) => a?.outcome === 'answered'));
  const parsed = Boolean(j?.parsed) && Array.isArray(j?.findings);
  const common = {
    status,
    ...failure,
    servedModel: j?.model ?? null,
    requestedModel: j?.requestedModel ?? null,
    declaredServedModel: j?.declaredServedModel ?? null,
    modelReported: j?.modelReported ?? null,
    identityCheckable,
    ...(swap ? { substitution: swap } : {}),
    reasoning: effort ?? 'server-default',
    reasoningObserved: j?.reasoning?.state ?? null,
    contextWindow: j?.contextWindow ?? null,
    proxyFirstByteMs: proxy.proxyFirstByteMs ?? null,
    proxyTotalMs: proxy.proxyTotalMs ?? null,
    exitStatus: review.status,
    error: review.json ? null : review.stderr.slice(-2000),
  };
  if (salvaged) {
    return {
      ...common,
      readable: false,
      findings: [],
      finishReason: null,
      cutShort: cutShort({ attempts: [first] }),
      usage: null,
      ...timings,
      salvage: { findings: parsed ? j.findings : [], readable: parsed, finishReason: j?.finishReason ?? null },
    };
  }
  return {
    ...common,
    readable: parsed,
    findings: Array.isArray(j?.findings) ? j.findings : [],
    finishReason: j?.finishReason ?? null,
    cutShort: cutShort(j),
    usage: j?.usage ?? null,
    ...timings,
  };
}

/**
 * `identical`: exactly one chat request, carrying the canonical request.
 * `retried`: more than one request reached the server. `diverged`: one request
 * that differs. `failed`: none reached it.
 */
export function cellStatus({ requests, firstSha, canonicalSha }) {
  if (requests === 0) return 'failed';
  if (requests > 1) return 'retried';
  return firstSha === canonicalSha ? 'identical' : 'diverged';
}

/**
 * The named profile from the user's providers file, raw (as written) and as
 * the plugin normalises it. The raw form seeds the bench's temp providers file
 * so the profile's other fields (an API key, served-id aliases) carry over.
 */
export function readProfile(name, { path = providersPath() } = {}) {
  const raw = JSON.parse(readFileSync(path, 'utf8')).providers?.[name];
  if (!raw) throw new UserError(`no provider profile named ${name} in ${path}`);
  return { raw, profile: buildProfile(name, raw) };
}

/**
 * What one discovery of the server says: the window it is serving `model` at
 * (`window`, null when it reports none) and whether it lists a per-model
 * catalogue (`identityCheckable`, true only for a non-empty list of ids), so a
 * served id can confirm the model. A discovery that throws gives both null.
 */
export async function servedWindow(profile, model) {
  try {
    const described = await discoverModels(profile);
    return {
      window: windowFor(described, model) ?? null,
      identityCheckable: Array.isArray(described?.catalogueIds) && described.catalogueIds.length > 0,
    };
  } catch {
    return { window: null, identityCheckable: null };
  }
}
