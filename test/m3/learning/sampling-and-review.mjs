// Offline Sampling and learning review tests.
// - OpenAI-compatible HTTP provider configuration and validation (C-162, C-128)
// - Request-scoped reverse MCP Sampling (`sampleMessage`), priority, denial/cancel no-fallback,
//   cross-scope / post-parent-end invalidation, and `source` mode fallback (C-162, CFG-028)
// - Out-of-request scheduled review (CFG-052: daily/weekly/tasks20, 5-turn floor, 1h backoff),
//   out-of-lock model calls, in-lock cursor + reviewKey verification, multi-process concurrent
//   review OCC, 100x concurrent/retry settlement idempotency, and 200x40 learning caps
// - Bilingual, negative-sample, explicit-query, and new-app-session learned recall (C-130)
//
// Safety: WCU_RUN_LIVE_DESKTOP=0, loopback port 0, unique temp dirs, zero external network.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  ACTIVITY_IDLE_MS,
  PROGRESS_LINGER_MS,
  createActivityTracker
} from '../../../mcp/activity.mjs';
import { DESKTOP_IDLE_MS } from '../../../mcp/takeover.mjs';
import * as learning from '../../../mcp/experience.mjs';
import {
  REVIEW_RETRY_MS,
  createHttpReviewProvider,
  createSamplingReviewProvider,
  createManagementHandlers,
  createStandaloneLearner,
  resolveReviewProvider
} from '../../../mcp/experience-learner.mjs';
import {
  LEARNED_RECALL_RESOURCE_URI,
  handleLearnedRecallPrompt,
  hasExplicitLearningIntent,
  matchLearnedCandidates,
  matchLearnedForApp,
  queryLearnedRecall,
  readLearnedRecallResource,
  recallForAppSession,
  syncLearnedIndex
} from '../../../mcp/learned-index.mjs';
import {
  LLM_ERROR_CODES,
  LLM_MAX_RESPONSE_BYTES,
  LLM_MAX_TEXT_CHARS,
  SUMMARY_FIRST_DELAY_MS,
  SUMMARY_HISTORY,
  SUMMARY_INTERVAL_MS,
  SUMMARY_MAX_TOKENS,
  SUMMARY_TIMEOUT_MS,
  createHttpLlmClient,
  createProgressSummarizer,
  createScopedSampler,
  isLiteralLoopbackEndpoint,
  resolveSummaryProvider,
  summaryInput,
  validateLlmConfig
} from '../../../mcp/progress-summary.mjs';
import { saveDraftAsWorkflow, updateWorkflowMeta, computeWorkflowRevision, computeWorkflowContentDigest, getCase } from '../../../mcp/test-cases.mjs';
import { createDraftObject, writeDraft } from '../../../mcp/workflow-recorder.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const MATRIX_IDS = ['C-128', 'C-130', 'C-162', 'CFG-028', 'CFG-052'];

// ---------------------------------------------------------------------------
// Multi-process child worker mode (concurrent review OCC & 100x settlement)
// ---------------------------------------------------------------------------
if (process.argv.includes('--worker')) {
  const mode = process.argv[process.argv.indexOf('--worker') + 1];
  const payload = JSON.parse(process.argv[process.argv.indexOf('--payload') + 1]);
  const out = {};

  if (mode === 'concurrent-review') {
    const { expDir, endpoint, model, workerId, startAt, nowTs } = payload;
    const wait = startAt - Date.now();
    if (wait > 0) await delay(wait);
    const env = { ...process.env, WCU_RUN_LIVE_DESKTOP: '0', WCU_EXPERIENCE_DIR: expDir };
    const learner = createStandaloneLearner({
      env,
      now: () => nowTs,
      getSettings: () => ({ learningMode: 'auto', learningFrequency: 'daily' }),
      getLlmConfig: () => ({
        provider: 'openai-compatible',
        endpoint,
        model: `${model}-${workerId}`,
        maxTokens: 512,
        timeoutMs: 8000,
        getCredential: () => ''
      })
    });
    const res = await learner.runScheduledReview();
    await learner.settled();
    out.workerId = workerId;
    out.started = res.started;
    out.reason = res.reason ?? null;
  } else if (mode === 'settle-turn-100x') {
    const { expDir, scopeKey, principal, turn, settlementKey, outcome, since, until, count, startAt } = payload;
    const wait = startAt - Date.now();
    if (wait > 0) await delay(wait);
    const env = { ...process.env, WCU_RUN_LIVE_DESKTOP: '0', WCU_EXPERIENCE_DIR: expDir };
    const results = await Promise.all(
      Array.from({ length: count }, () =>
        learning.settleTurn({
          scopeKey,
          principal,
          turn,
          settlementKey,
          outcome,
          since,
          until,
          autoMode: true,
          env
        })
      )
    );
    out.settled = results.filter((r) => r.settled).length;
    out.duplicates = results.filter((r) => r.duplicate).length;
  } else {
    throw new Error(`Unknown worker mode: ${mode}`);
  }

  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

function runWorker(mode, payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [THIS_FILE, '--worker', mode, '--payload', JSON.stringify(payload)],
      {
        env: { ...process.env, WCU_RUN_LIVE_DESKTOP: '0', WCU_COMPUTER_USE_ENABLED: '0' },
        timeout: timeoutMs,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(`Worker ${mode} failed: ${err.message}\nstderr: ${stderr}\nstdout: ${stdout}`));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(new Error(`Worker ${mode} invalid JSON (${parseErr.message}): ${stdout}`));
        }
      }
    );
  });
}

const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => {
  await flush();
  await flush();
};

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m3-learning-'));
const checks = {};

// ---------------------------------------------------------------------------
// Local loopback mock OpenAI-compatible HTTP LLM server (port 0)
// ---------------------------------------------------------------------------
let redirectTargetHits = 0;
let serverRequests = [];
let customReplyHandler = null;

const llmServer = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString('utf8');
  let parsedBody = null;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {}

  const record = {
    url: req.url,
    method: req.method,
    headers: { ...req.headers },
    rawBody,
    body: parsedBody
  };
  serverRequests.push(record);

  if (req.url === '/v1/redirect') {
    const addr = llmServer.address();
    res.writeHead(302, { location: `http://127.0.0.1:${addr.port}/v1/redirect-target` });
    res.end('redirecting');
    return;
  }
  if (req.url === '/v1/redirect-target') {
    redirectTargetHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'SHOULD_NEVER_BE_REACHED' } }] }));
    return;
  }
  if (req.url === '/v1/oversize-body') {
    res.writeHead(200, { 'content-type': 'application/json' });
    const huge = 'A'.repeat(LLM_MAX_RESPONSE_BYTES + 16 * 1024);
    res.end(JSON.stringify({ choices: [{ message: { content: huge } }] }));
    return;
  }
  if (req.url === '/v1/oversize-text') {
    res.writeHead(200, { 'content-type': 'application/json' });
    const hugeText = 'B'.repeat(LLM_MAX_TEXT_CHARS + 1024);
    res.end(JSON.stringify({ choices: [{ message: { content: hugeText } }] }));
    return;
  }
  if (req.url === '/v1/error-401') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid key PRIVATE_PROVIDER_DETAIL_999' } }));
    return;
  }
  if (req.url === '/v1/error-500') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Backend meltdown SECRET_BACKEND_TRACE' } }));
    return;
  }
  if (req.url === '/v1/non-text') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] } }] }));
    return;
  }
  if (req.url === '/v1/slow') {
    await delay(350);
    if (res.writableEnded || req.destroyed) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'slow reply' } }] }));
    return;
  }
  if (typeof customReplyHandler === 'function') {
    const handled = await customReplyHandler(record, req, res);
    if (handled) return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: `Loopback summary for ${parsedBody?.model ?? 'unknown'}` } }] }));
});

llmServer.listen(0, '127.0.0.1');
await once(llmServer, 'listening');
const llmPort = llmServer.address().port;
const baseEndpoint = `http://127.0.0.1:${llmPort}/v1/chat/completions`;

try {
  // =========================================================================
  // 1. LLM configuration validation and literal loopback addresses
  // =========================================================================
  {
    assert.equal(isLiteralLoopbackEndpoint('http://127.0.0.1:8080/v1/chat/completions'), true);
    assert.equal(isLiteralLoopbackEndpoint('http://[::1]:8080/v1/chat/completions'), true);
    assert.equal(isLiteralLoopbackEndpoint('https://127.0.0.1:8443/v1/chat/completions'), true);
    assert.equal(isLiteralLoopbackEndpoint('http://localhost:8080/v1/chat/completions'), false);
    assert.equal(isLiteralLoopbackEndpoint('http://127.0.0.2:8080/v1/chat/completions'), false);
    assert.equal(isLiteralLoopbackEndpoint('http://127.1:8080/v1/chat/completions'), false);
    assert.equal(isLiteralLoopbackEndpoint('http://[::ffff:127.0.0.1]:8080/v1/chat/completions'), false);
    assert.equal(isLiteralLoopbackEndpoint('https://api.example.test/v1/chat/completions'), false);

    assert.deepEqual(validateLlmConfig({ provider: 'off' }), { enabled: false, provider: 'off' });
    assert.equal(resolveSummaryProvider({ llm: { provider: 'off' } }), null);
    assert.equal(resolveReviewProvider({ llm: { provider: 'off' }, allowSampling: false }), null);

    // Invalid configs must throw WCU_LLM_CONFIG_INVALID and never fall back
    const invalidConfigs = [
      { provider: 'unsupported', endpoint: baseEndpoint, model: 'm1' },
      { provider: 'openai-compatible', endpoint: '', model: 'm1' },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: '' },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'x'.repeat(129) },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'bad\nmodel' },
      { provider: 'openai-compatible', endpoint: 'http://localhost:8080/v1/chat/completions', model: 'm1' },
      { provider: 'openai-compatible', endpoint: 'http://remote.example.test/v1/chat/completions', model: 'm1', getCredential: () => 'tok' },
      { provider: 'openai-compatible', endpoint: 'http://127.0.0.2:8080/v1/chat/completions', model: 'm1' },
      { provider: 'openai-compatible', endpoint: 'https://user:pass@remote.example.test/v1/chat/completions', model: 'm1', getCredential: () => 'tok' },
      { provider: 'openai-compatible', endpoint: `${baseEndpoint}?key=secret`, model: 'm1' },
      { provider: 'openai-compatible', endpoint: `${baseEndpoint}#frag`, model: 'm1' },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'm1', maxTokens: 0 },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'm1', maxTokens: 4097 },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'm1', timeoutMs: 99 },
      { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'm1', timeoutMs: 30001 },
      { provider: 'openai-compatible', endpoint: 'https://remote.example.test/v1/chat/completions', model: 'm1' },
      { provider: 'openai-compatible', endpoint: 'https://remote.example.test/v1/chat/completions', model: 'm1', apiKey: '' }
    ];
    for (const cfg of invalidConfigs) {
      assert.throws(() => validateLlmConfig(cfg), { code: LLM_ERROR_CODES.CONFIG_INVALID }, `Expected WCU_LLM_CONFIG_INVALID for ${JSON.stringify(cfg)}`);
      assert.throws(
        () => resolveSummaryProvider({ llm: cfg, sampleMessage: async () => ({ role: 'assistant', content: { type: 'text', text: 'nope' } }) }),
        { code: LLM_ERROR_CODES.CONFIG_INVALID },
        'Invalid explicit LLM config must NOT silently fall back to Sampling'
      );
    }

    // Remote HTTPS whose async getCredential returns empty or throws -> WCU_LLM_CONFIG_INVALID without network call
    let remoteFetchCalls = 0;
    const remoteEmptyCred = createHttpLlmClient(
      {
        provider: 'openai-compatible',
        endpoint: 'https://remote.example.test/v1/chat/completions',
        model: 'gpt-mini',
        getCredential: async () => '   '
      },
      { fetchImpl: async () => { remoteFetchCalls++; throw new Error('must not reach fetch'); } }
    );
    await assert.rejects(
      () => remoteEmptyCred({ messages: [{ role: 'user', content: 'hi' }] }),
      { code: LLM_ERROR_CODES.CONFIG_INVALID }
    );
    const remoteThrowingCred = createHttpLlmClient(
      {
        provider: 'openai-compatible',
        endpoint: 'https://remote.example.test/v1/chat/completions',
        model: 'gpt-mini',
        getCredential: async () => { throw new Error('SECRET_PATH_LEAK /root/secret-key'); }
      },
      { fetchImpl: async () => { remoteFetchCalls++; throw new Error('must not reach fetch'); } }
    );
    await assert.rejects(
      () => remoteThrowingCred({ messages: [{ role: 'user', content: 'hi' }] }),
      (err) => err.code === LLM_ERROR_CODES.CONFIG_INVALID && !String(err.message).includes('SECRET_PATH_LEAK')
    );
    assert.equal(remoteFetchCalls, 0, 'Credential failures must abort before any network request');
    checks.llmConfigValidation = true;
  }

  // =========================================================================
  // 2. Local loopback HTTP LLM: no Authorization leak, fixed Content-Type,
  //    oversize/redirect rejection, desensitized errors, zero sensitive input
  // =========================================================================
  {
    serverRequests = [];
    redirectTargetHits = 0;

    // 2a. Loopback empty credential omits Authorization header & fixes Content-Type: application/json
    const summaryProvider = resolveSummaryProvider({
      llm: {
        provider: 'openai-compatible',
        endpoint: baseEndpoint,
        model: 'local-summary-1',
        maxTokens: 1024,
        timeoutMs: 8000,
        getCredential: () => ''
      }
    });
    assert.equal(summaryProvider.kind, 'openai-compatible');

    const dirtyProgress = {
      step: 2,
      status: 'acting',
      intent: 'Check https://alice:pw123@erp.test/dashboard?token=leak99#hash with Bearer tok999 password=rawpwd api_key=sk-1234567890abcdef',
      privateArguments: 'SECRET_TOOL_ARG_999',
      typedText: 'MY_BANK_PASSWORD_4711',
      pageText: 'CONFIDENTIAL_PAGE_BODY_TEXT',
      steps: [
        {
          step: 2,
          actions: [
            { label: 'Click submit wcu-ref-deadbeef00112233 data:image/png;base64,iVBORw0KGgo=', state: 'done' }
          ],
          reasoning: 'Continue with cookie=sid_secret_abc and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig12345678',
          reply: ''
        }
      ]
    };
    const safePrompt = summaryInput(dirtyProgress, undefined, 'en');
    const summaryText = await summaryProvider(null, {}, safePrompt, new AbortController().signal, 'en');
    assert.equal(summaryText, 'Loopback summary for local-summary-1');

    assert.equal(serverRequests.length, 1);
    const req1 = serverRequests[0];
    assert.equal(req1.method, 'POST');
    assert.equal(req1.headers['content-type'], 'application/json');
    assert.equal(Object.hasOwn(req1.headers, 'authorization'), false, 'Empty loopback credential MUST omit Authorization header');
    assert.equal(req1.body.max_tokens, SUMMARY_MAX_TOKENS, 'Summary must cap max_tokens to SUMMARY_MAX_TOKENS (192)');
    for (const forbidden of [
      'SECRET_TOOL_ARG_999',
      'MY_BANK_PASSWORD_4711',
      'CONFIDENTIAL_PAGE_BODY_TEXT',
      'pw123',
      'leak99',
      '#hash',
      'tok999',
      'rawpwd',
      'sk-1234567890abcdef',
      'wcu-ref-deadbeef',
      'iVBORw0KGgo',
      'sid_secret_abc',
      'eyJhbGciOiJIUzI1NiJ9'
    ]) {
      assert.equal(req1.rawBody.includes(forbidden), false, `Model HTTP request leaked sensitive text: ${forbidden}`);
    }

    // 2b. Non-empty credential sends Authorization: Bearer <token> and never leaks on 401
    const credClient = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/error-401`,
      model: 'local-1',
      getCredential: async () => 'super-secret-loopback-token'
    });
    await assert.rejects(
      () => credClient({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => {
        assert.equal(err.code, LLM_ERROR_CODES.UNAVAILABLE);
        assert.equal(err.details?.category, 'auth_error');
        assert.equal(String(err.message).includes('super-secret-loopback-token'), false);
        assert.equal(String(err.message).includes('PRIVATE_PROVIDER_DETAIL_999'), false);
        assert.equal(JSON.stringify(err.details).includes('PRIVATE_PROVIDER_DETAIL_999'), false);
        return true;
      }
    );
    assert.equal(serverRequests.at(-1).headers.authorization, 'Bearer super-secret-loopback-token');

    // Provider failures carry a retryable category and omit the response body.
    const failingProvider = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/error-500`,
      model: 'local-1'
    });
    await assert.rejects(
      () => failingProvider({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => {
        assert.equal(err.code, LLM_ERROR_CODES.UNAVAILABLE);
        assert.equal(err.retryable, true);
        assert.deepEqual(err.details, { category: 'provider_error', status: 500 });
        assert.doesNotMatch(err.message, /SECRET_BACKEND_TRACE/);
        return true;
      }
    );

    // 2c. Redirect rejected without following Location
    const redirectClient = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/redirect`,
      model: 'local-1'
    });
    await assert.rejects(
      () => redirectClient({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => err.code === LLM_ERROR_CODES.UNAVAILABLE && err.details?.category === 'redirect_rejected'
    );
    assert.equal(redirectTargetHits, 0, 'Redirect target MUST receive zero requests');

    // 2d. Oversize response body & oversize text rejected
    const oversizeBodyClient = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/oversize-body`,
      model: 'local-1'
    });
    await assert.rejects(
      () => oversizeBodyClient({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => err.code === LLM_ERROR_CODES.UNAVAILABLE && err.details?.category === 'response_too_large'
    );

    const oversizeTextClient = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/oversize-text`,
      model: 'local-1'
    });
    await assert.rejects(
      () => oversizeTextClient({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => err.code === LLM_ERROR_CODES.UNAVAILABLE && err.details?.category === 'response_too_large'
    );

    // 2e. Non-text response rejected
    const nonTextClient = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/non-text`,
      model: 'local-1'
    });
    await assert.rejects(
      () => nonTextClient({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => err.code === LLM_ERROR_CODES.UNAVAILABLE && err.details?.category === 'non_text_response'
    );

    // 2f. Timeout vs caller cancellation distinction
    const slowClient = createHttpLlmClient({
      provider: 'openai-compatible',
      endpoint: `http://127.0.0.1:${llmPort}/v1/slow`,
      model: 'local-1',
      timeoutMs: 100
    });
    await assert.rejects(
      () => slowClient({ messages: [{ role: 'user', content: 'hello' }] }),
      (err) => err.code === LLM_ERROR_CODES.UNAVAILABLE && err.details?.category === 'timeout'
    );
    const cancelAc = new AbortController();
    setTimeout(() => cancelAc.abort(), 30);
    await assert.rejects(
      () => slowClient({ messages: [{ role: 'user', content: 'hello' }], timeoutMs: 5000, signal: cancelAc.signal }),
      (err) => err.code === LLM_ERROR_CODES.CANCELLED && err.noFallback === true
    );
    // 2g. IPv6 literal loopback [::1] with empty credential omits Authorization header
    const ipv6Server = http.createServer((req, res) => {
      assert.equal(Object.hasOwn(req.headers, 'authorization'), false, 'IPv6 loopback empty credential must omit Authorization');
      assert.equal(req.headers['content-type'], 'application/json');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'IPv6 loopback OK' } }] }));
    });
    let ipv6Bound = false;
    try {
      await new Promise((resolve, reject) => {
        ipv6Server.once('error', reject);
        ipv6Server.listen(0, '::1', resolve);
      });
      ipv6Bound = true;
      const ipv6Port = ipv6Server.address().port;
      const ipv6Client = createHttpLlmClient({
        provider: 'openai-compatible',
        endpoint: `http://[::1]:${ipv6Port}/v1/chat/completions`,
        model: 'local-ipv6',
        getCredential: () => ''
      });
      const ipv6Out = await ipv6Client({ messages: [{ role: 'user', content: 'ping' }] });
      assert.equal(ipv6Out.text, 'IPv6 loopback OK');
    } catch (err) {
      if (ipv6Bound) throw err;
    } finally {
      if (ipv6Bound) {
        ipv6Server.closeAllConnections?.();
        await new Promise((resolve) => ipv6Server.close(resolve));
      }
    }
    checks.loopbackHttpLlmAndRedaction = true;
  }

  // =========================================================================
  // 3. Priority, reverse sampleMessage, denial/cancel no-fallback,
  //    cross-scope/post-parent-end invalidation, source fallback & timing
  // =========================================================================
  {
    // 3a. Priority: explicit HTTP provider beats associated request sampleMessage
    let sampleCalled = 0;
    const reqCtxBoth = {
      principal: 'local-user:alice',
      connectionId: 'conn-prio',
      browserSession: null,
      requestId: 10,
      deadlineMonoMs: performance.now() + 5000,
      signal: new AbortController().signal,
      sampleMessage: async () => {
        sampleCalled++;
        return { role: 'assistant', content: { type: 'text', text: 'From sampling' } };
      }
    };
    const resolvedSummary = resolveSummaryProvider({
      llm: { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'http-wins' },
      requestContext: reqCtxBoth
    });
    assert.equal(resolvedSummary.kind, 'openai-compatible');
    assert.equal(await resolvedSummary(null, {}, 'step log', new AbortController().signal, 'en'), 'Loopback summary for http-wins');
    assert.equal(sampleCalled, 0, 'Explicit HTTP provider must take priority over Sampling');

    const resolvedReview = resolveReviewProvider({
      llm: { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'http-review-wins', maxTokens: 2048 },
      requestContext: reqCtxBoth
    });
    assert.equal(resolvedReview.kind, 'openai-compatible');
    await resolvedReview('App win:notepad\nRuns:\n- done: find', { locale: 'en' });
    assert.equal(Object.hasOwn(serverRequests.at(-1).body, 'max_tokens'), false, 'The review uses the model default');
    assert.equal(sampleCalled, 0, 'Review explicit HTTP provider must take priority over Sampling');

    // 3b. Associated request sampleMessage normal return + text-only validation + parent deadline cap
    const samplingCalls = [];
    const liveAc = new AbortController();
    const liveCtx = {
      principal: 'http-client:client-a',
      connectionId: 'conn-a',
      browserSession: 'ws-a',
      requestId: 42,
      deadlineMonoMs: performance.now() + 5000,
      signal: liveAc.signal,
      sampleMessage: async (req) => {
        samplingCalls.push(req);
        return { role: 'assistant', content: { type: 'text', text: 'Sampling progress summary' }, model: 'client-model' };
      }
    };
    const sampler = createScopedSampler(liveCtx);
    const sampledSummary = resolveSummaryProvider({ llm: { provider: 'off' }, scopedSampler: sampler });
    assert.equal(sampledSummary.kind, 'sampling');
    const out = await sampledSummary(null, {}, 'Step 1: Click button password=secret123', new AbortController().signal, 'en');
    assert.equal(out, 'Sampling progress summary');
    assert.equal(samplingCalls.length, 1);
    assert.equal(samplingCalls[0].messages[0].content.text.includes('secret123'), false);

    assert.ok(samplingCalls[0].maxTokens > 0);
    const review = createSamplingReviewProvider({ scopedSampler: sampler });
    await review('App win:notepad\nRuns:\n- done: find');
    assert.equal(Object.hasOwn(samplingCalls[1], 'maxTokens'), false);
    const { samplingParams, MAX_SAMPLING_TOKENS } = await import('../../../mcp/protocol.mjs');
    assert.equal(samplingParams(samplingCalls[1]).maxTokens, MAX_SAMPLING_TOKENS);
    assert.equal(samplingParams(samplingCalls[0]).maxTokens, samplingCalls[0].maxTokens);

    // Non-text sampling response rejected
    const imgSampler = createScopedSampler({
      ...liveCtx,
      sampleMessage: async () => ({ role: 'assistant', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } })
    });
    await assert.rejects(
      () => imgSampler.sample({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] }),
      (err) => err.code === LLM_ERROR_CODES.SAMPLING_UNAVAILABLE && err.details?.category === 'non_text_response'
    );

    // Cross-scope & typed requestId mismatch rejected WITHOUT calling sampleMessage
    let scopeHits = 0;
    const strictSampler = createScopedSampler({
      principal: 'http-client:client-a',
      connectionId: 'conn-a',
      browserSession: 'ws-a',
      requestId: 42,
      deadlineMonoMs: performance.now() + 5000,
      signal: new AbortController().signal,
      sampleMessage: async () => {
        scopeHits++;
        return { role: 'assistant', content: { type: 'text', text: 'ok' } };
      }
    });
    for (const badScope of [
      { principal: 'http-client:client-b', connectionId: 'conn-a', browserSession: 'ws-a', requestId: 42 },
      { principal: 'http-client:client-a', connectionId: 'conn-b', browserSession: 'ws-a', requestId: 42 },
      { principal: 'http-client:client-a', connectionId: 'conn-a', browserSession: 'ws-b', requestId: 42 },
      { principal: 'http-client:client-a', connectionId: 'conn-a', browserSession: 'ws-a', requestId: '42' }, // typed RpcId!
      { principal: 'http-client:client-a', connectionId: 'conn-a', browserSession: 'ws-a', requestId: 99 }
    ]) {
      await assert.rejects(
        () => strictSampler.sample({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], expectedScope: badScope }),
        (err) => err.code === LLM_ERROR_CODES.SAMPLING_UNAVAILABLE && err.details?.category === 'scope_mismatch'
      );
    }
    assert.equal(scopeHits, 0, 'Cross-scope requests must NEVER invoke foreign sampleMessage');

    // Parent request end invalidates handle immediately AND aborts in-flight sampling
    let inFlightEndAborted = false;
    const endRaceSampler = createScopedSampler({
      principal: 'http-client:client-a',
      connectionId: 'conn-a',
      browserSession: 'ws-a',
      requestId: 43,
      deadlineMonoMs: performance.now() + 5000,
      signal: new AbortController().signal,
      sampleMessage: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            inFlightEndAborted = true;
            reject(new Error('aborted'));
          });
        })
    });
    const endRacePromise = endRaceSampler.sample({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] });
    await flush();
    endRaceSampler.end();
    await assert.rejects(
      () => endRacePromise,
      (err) => err.code === LLM_ERROR_CODES.SAMPLING_UNAVAILABLE && err.details?.category === 'parent_request_ended'
    );
    assert.equal(inFlightEndAborted, true, 'Ending parent request must abort in-flight sampling immediately');

    // Aborting parent request signal mid-flight rejects with COMPUTER_USE_CANCELLED (noFallback: true)
    const parentCancelAc = new AbortController();
    let inFlightCancelAborted = false;
    const cancelRaceSampler = createScopedSampler({
      principal: 'http-client:client-a',
      connectionId: 'conn-a',
      browserSession: 'ws-a',
      requestId: 44,
      deadlineMonoMs: performance.now() + 5000,
      signal: parentCancelAc.signal,
      sampleMessage: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            inFlightCancelAborted = true;
            reject(new Error('aborted'));
          });
        })
    });
    const cancelRacePromise = cancelRaceSampler.sample({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] });
    await flush();
    parentCancelAc.abort();
    await assert.rejects(
      () => cancelRacePromise,
      (err) => err.code === LLM_ERROR_CODES.CANCELLED && err.noFallback === true
    );
    assert.equal(inFlightCancelAborted, true, 'Parent cancellation must abort in-flight sampling');

    strictSampler.end();
    await assert.rejects(
      () => strictSampler.sample({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] }),
      (err) => err.code === LLM_ERROR_CODES.SAMPLING_UNAVAILABLE && err.details?.category === 'parent_request_ended'
    );
    assert.equal(scopeHits, 0, 'Ended parent request must NEVER invoke sampleMessage');

    // Parent remaining deadline strictly caps sampling budget (shorter than SUMMARY_TIMEOUT_MS)
    let shortDeadlineSignalAborted = false;
    const shortParentSampler = createScopedSampler({
      principal: 'local-user:alice',
      connectionId: 'conn-short',
      browserSession: null,
      requestId: 'req-short',
      deadlineMonoMs: performance.now() + 60,
      signal: new AbortController().signal,
      sampleMessage: ({ signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            shortDeadlineSignalAborted = true;
            reject(new Error('aborted'));
          });
        })
    });
    const t0 = performance.now();
    await assert.rejects(
      () => shortParentSampler.sample({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], timeoutMs: SUMMARY_TIMEOUT_MS }),
      { code: LLM_ERROR_CODES.SAMPLING_TIMEOUT }
    );
    assert.ok(performance.now() - t0 < 1500, 'Parent shorter deadline must bound sampling timeout');
    assert.equal(shortDeadlineSignalAborted, true);

    // Denial (WCU_SAMPLING_DENIED) and cancellation (COMPUTER_USE_CANCELLED) NEVER fall back to another model
    let deniedSampleAttempts = 0;
    let fallbackAttempts = 0;
    let clock = 10_000;
    const deniedSampler = createScopedSampler({
      principal: 'local-user:alice',
      connectionId: 'conn-deny',
      browserSession: null,
      requestId: 'req-deny',
      deadlineMonoMs: performance.now() + 5000,
      signal: new AbortController().signal,
      sampleMessage: async () => {
        deniedSampleAttempts++;
        throw Object.assign(new Error('WCU_SAMPLING_DENIED: user declined'), { code: 'WCU_SAMPLING_DENIED' });
      }
    });
    const deniedSummarizer = createProgressSummarizer(null, {
      getSettings: () => ({ progressOverlayEnabled: true, progressOverlayMode: 'summary' }),
      now: () => clock,
      resolveProvider: () => {
        if (deniedSampler.isDenied()) {
          fallbackAttempts++;
          return async () => 'FORBIDDEN_FALLBACK_MODEL';
        }
        return resolveSummaryProvider({ scopedSampler: deniedSampler });
      }
    });
    const denyOwner = {
      id: 'conn-deny',
      turnId: 'turn-1',
      session: { id: 'conn-deny' },
      progress: { step: 1, status: 'acting', steps: [{ step: 1, actions: [{ label: 'Click button', state: 'running' }], reasoning: '', reply: '' }] }
    };
    deniedSummarizer.update(denyOwner);
    clock += SUMMARY_FIRST_DELAY_MS;
    deniedSummarizer.update(denyOwner);
    await settle();
    assert.equal(deniedSampleAttempts, 1);
    assert.equal(denyOwner.progress.summaryStatus, 'unavailable');
    assert.equal(denyOwner.progress.summaryErrorCode, LLM_ERROR_CODES.SAMPLING_DENIED);
    assert.equal(denyOwner.progress.displayMode, 'source');
    // Subsequent ticks in same turn MUST NOT fall back to alternative model!
    clock += SUMMARY_INTERVAL_MS * 2;
    denyOwner.progress.steps.push({ step: 2, actions: [{ label: 'Scroll page', state: 'running' }], reasoning: '', reply: '' });
    deniedSummarizer.update(denyOwner);
    await settle();
    assert.equal(fallbackAttempts, 0, 'WCU_SAMPLING_DENIED must NEVER fall back to another model');
    assert.equal(deniedSampleAttempts, 1);
    deniedSummarizer.close();

    // Activity tracker: no provider falls back to source mode, timing invariants (30s/20s, 1.5s/10s/8s, 8 history),
    // and scoped sampling ends immediately on onCallEnd.
    assert.equal(ACTIVITY_IDLE_MS, 30000);
    assert.equal(PROGRESS_LINGER_MS, 20000);
    assert.equal(SUMMARY_FIRST_DELAY_MS, 1500);
    assert.equal(SUMMARY_INTERVAL_MS, 10000);
    assert.equal(SUMMARY_TIMEOUT_MS, 8000);
    assert.equal(SUMMARY_HISTORY, 8);

    const emittedNoProvider = [];
    let actClock = 50_000;
    const noProvTracker = createActivityTracker({
      connectionId: 'conn-noprov',
      principal: 'local-user:alice',
      getConfig: () => ({ overlay: { progressEnabled: true, progressMode: 'summary' }, llm: { provider: 'off' } }),
      now: () => actClock,
      onActivityFrame: (f) => emittedNoProvider.push(f)
    });
    try {
      noProvTracker.beginTurn({ connectionId: 'conn-noprov', turnId: 't-1', trustedTurn: true });
      const call1 = noProvTracker.onCallStart({
        connectionId: 'conn-noprov',
        turnId: 't-1',
        requestId: 'r-1',
        tool: 'click',
        args: {}
      });
      actClock += SUMMARY_FIRST_DELAY_MS;
      noProvTracker.refresh();
      const state = noProvTracker.getState();
      assert.equal(state.progress.displayMode, 'source', 'Missing provider must fall back to source mode');
      assert.equal(state.progress.summaryStatus, 'unavailable');
      const frame = noProvTracker.buildFrame({ principal: 'local-user:alice', connectionId: 'conn-noprov', turnId: 't-1', browserSession: null });
      assert.equal(frame.display?.mode, 'source', 'ActivityFrame must fall back to source display mode');
      noProvTracker.onCallEnd({ callKey: call1.callKey, ok: true });
    } finally {
      noProvTracker.close();
    }

    // Activity tracker with live parent request sampleMessage: works while call is open, invalidated on onCallEnd
    let trackerSampleCount = 0;
    let trackerClock = 100_000;
    const samplingTracker = createActivityTracker({
      connectionId: 'conn-samp',
      principal: 'local-user:alice',
      getConfig: () => ({ overlay: { progressEnabled: true, progressMode: 'summary' }, llm: { provider: 'off' } }),
      getLocale: () => 'en',
      now: () => trackerClock
    });
    try {
      samplingTracker.beginTurn({ connectionId: 'conn-samp', turnId: 't-s1', trustedTurn: true });
      const reqCtx = {
        principal: 'local-user:alice',
        connectionId: 'conn-samp',
        browserSession: null,
        requestId: 'req-s1',
        deadlineMonoMs: performance.now() + 10_000,
        signal: new AbortController().signal,
        sampleMessage: async () => {
          trackerSampleCount++;
          return { role: 'assistant', content: { type: 'text', text: `Live sampling summary #${trackerSampleCount}` } };
        }
      };
      const started = samplingTracker.onCallStart({
        connectionId: 'conn-samp',
        turnId: 't-s1',
        requestId: 'req-s1',
        tool: 'click',
        args: {},
        requestContext: reqCtx
      });
      trackerClock += SUMMARY_FIRST_DELAY_MS;
      samplingTracker.refresh();
      await settle();
      assert.equal(trackerSampleCount, 1);
      assert.equal(samplingTracker.getState().progress.displayMode, 'summary');
      assert.equal(samplingTracker.getState().progress.summary, 'Live sampling summary #1');
      const summaryFrame = samplingTracker.buildFrame({ principal: 'local-user:alice', connectionId: 'conn-samp', turnId: 't-s1', browserSession: null });
      assert.equal(summaryFrame.display?.mode, 'summary');
      assert.equal(summaryFrame.display?.text, 'Live sampling summary #1');

      // End parent call -> sampleMessage handle is immediately invalidated; subsequent calls without sampleMessage cannot reuse it!
      samplingTracker.onCallEnd({ callKey: started.callKey, ok: true });
      const second = samplingTracker.onCallStart({
        connectionId: 'conn-samp',
        turnId: 't-s1',
        requestId: 'req-s2',
        tool: 'scroll',
        args: {}
      });
      trackerClock += SUMMARY_INTERVAL_MS + 100;
      samplingTracker.refresh();
      await settle();
      assert.equal(trackerSampleCount, 1, 'Ended parent request sampleMessage must NEVER be reused by later requests');
      samplingTracker.onCallEnd({ callKey: second.callKey, ok: true });
    } finally {
      samplingTracker.close();
    }

    // Recent-8 summary history bound (SUMMARY_HISTORY = 8)
    let histClock = 1_000;
    let histCount = 0;
    const histSummarizer = createProgressSummarizer(null, {
      getSettings: () => ({ progressOverlayEnabled: true, progressOverlayMode: 'summary' }),
      now: () => histClock,
      request: async () => `Summary #${++histCount}`
    });
    const histOwner = {
      id: 'hist',
      turn: 1,
      session: { id: 'hist' },
      progress: { step: 1, status: 'acting', steps: [{ step: 1, actions: [{ label: 'Click', state: 'done' }], reasoning: 's1', reply: '' }] }
    };
    histSummarizer.update(histOwner);
    histClock += SUMMARY_FIRST_DELAY_MS;
    for (let i = 1; i <= 10; i++) {
      histOwner.progress.step = i;
      histOwner.progress.steps.push({ step: i, actions: [{ label: `Action ${i}`, state: 'done' }], reasoning: `step ${i}`, reply: '' });
      histSummarizer.update(histOwner);
      await settle();
      histClock += SUMMARY_INTERVAL_MS;
    }
    assert.equal(histOwner.progress.summaries.length, SUMMARY_HISTORY, 'Summary history must keep at most recent 8 entries');
    assert.equal(histOwner.progress.summaries[0].text, 'Summary #3');
    assert.equal(histOwner.progress.summaries.at(-1).text, 'Summary #10');
    histSummarizer.close();

    // 30s idle timeout & 20s terminal linger timing invariants
    let timerClock = 200_000;
    const timingTracker = createActivityTracker({
      connectionId: 'conn-timing',
      principal: 'local-user:alice',
      getConfig: () => ({ overlay: { progressEnabled: true, progressMode: 'source' } }),
      now: () => timerClock
    });
    try {
      const c1 = timingTracker.onCallStart({ connectionId: 'conn-timing', turnId: 't-idle', requestId: 'r-i1', tool: 'click', args: {} });
      timingTracker.onCallEnd({ callKey: c1.callKey, ok: true });
      timerClock += DESKTOP_IDLE_MS - 1;
      assert.equal(timingTracker.getState().active, true, 'Desktop indicator visible before the presentation timeout');
      timerClock += 1;
      assert.equal(timingTracker.getState().active, false, 'Idle desktop indicator hidden');
      timerClock += ACTIVITY_IDLE_MS - DESKTOP_IDLE_MS - 1;
      assert.equal(timingTracker.getState().turnId, 't-idle', 'Hidden desktop retains its turn until 30s');
      timerClock += 1;
      assert.equal(timingTracker.getState().turnId, null, 'Owner expires at 30s idle cutoff');

      timingTracker.beginTurn({ connectionId: 'conn-timing', turnId: 't-linger', trustedTurn: true });
      const c2 = timingTracker.onCallStart({ connectionId: 'conn-timing', turnId: 't-linger', requestId: 'r-i2', tool: 'click', args: {} });
      timingTracker.onCallEnd({ callKey: c2.callKey, ok: true });
      timingTracker.endTurn({ connectionId: 'conn-timing', turnId: 't-linger', reason: { kind: 'completed' } });
      timerClock += PROGRESS_LINGER_MS - 1;
      assert.equal(timingTracker.getState().progress?.status, 'done', 'Terminal state lingers before 20s cutoff');
      timerClock += 1;
      assert.equal(timingTracker.getState().progress, undefined, 'Terminal linger expires at 20s cutoff');
    } finally {
      timingTracker.close();
    }

    checks.samplingPriorityScopeAndFallback = true;
  }

  // =========================================================================
  // 4. Periodic scheduled review (CFG-052: daily/weekly/tasks20, 5-turn floor,
  //    1h failure backoff), HTTP-only out-of-request, out-of-lock network call,
  //    and manual entry permissions
  // =========================================================================
  {
    const schedDir = path.join(root, 'sched-exp');
    const schedEnv = { ...process.env, WCU_EXPERIENCE_DIR: schedDir };
    const DAY = 24 * 3600 * 1000;
    let schedClock = 1_700_000_000_000;
    let schedSettings = { learningMode: 'auto', learningFrequency: 'daily' };
    let schedLlm = { provider: 'off' };
    let reviewCounter = 0;

    async function seedTraces(count, appKey = 'win:notepad', label = 'Notepad') {
      for (let i = 0; i < count; i++) {
        schedClock += 1000;
        await learning.settleTurn({
          scopeKey: `sched::${i}`,
          principal: 'local-user:alice',
          turn: `t-${schedClock}`,
          outcome: 'done',
          autoMode: true,
          records: [
            {
              kind: 'call',
              app: appKey,
              label,
              tool: 'find',
              control: 'Button "Save"',
              typedText: 'SENSITIVE_TYPED_BODY_DO_NOT_LEAK',
              pageText: 'SENSITIVE_PAGE_HTML_DO_NOT_LEAK',
              password: 'RAW_PASSWORD_SECRET',
              ok: true
            }
          ],
          env: schedEnv,
          now: schedClock
        });
      }
    }

    const learner = createStandaloneLearner({
      env: schedEnv,
      getSettings: () => schedSettings,
      getLlmConfig: () => schedLlm,
      getLocale: () => 'en',
      now: () => schedClock
    });

    try {
      // 4a. Fewer than 5 traces -> notDue (even with HTTP provider configured)
      schedLlm = { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'review-m1', getCredential: () => '' };
      await seedTraces(4);
      const under5 = await learner.runScheduledReview();
      assert.equal(under5.started, false);
      assert.equal(under5.reason, 'notDue');

      // 4b. 5th trace reached, but provider off -> noReviewer, traces stay pending,
      //     AND out-of-request scheduled review MUST NEVER use Sampling even if passed!
      schedLlm = { provider: 'off' };
      await seedTraces(1);
      let forbiddenSampleCalls = 0;
      const outOfReqNoHttp = await learner.runScheduledReview({
        requestContext: {
          principal: 'local-user:alice',
          connectionId: 'c1',
          requestId: 1,
          sampleMessage: async () => {
            forbiddenSampleCalls++;
            return { role: 'assistant', content: { type: 'text', text: '{"notes":[],"retire":[]}' } };
          }
        }
      });
      assert.equal(outOfReqNoHttp.started, false);
      assert.equal(outOfReqNoHttp.reason, 'noReviewer');
      assert.equal(forbiddenSampleCalls, 0, 'Out-of-request scheduled review must NEVER use Sampling');
      assert.equal((await learner.status()).pending, 5, 'Pending traces must be preserved when no provider is available');

      // 4c. Failure triggers 1-hour backoff & preserves pending traces; manual reviewNow respects permissions
      schedLlm = { provider: 'openai-compatible', endpoint: `http://127.0.0.1:${llmPort}/v1/error-500`, model: 'review-m1' };
      const failRun = await learner.runScheduledReview();
      assert.equal(failRun.started, true);
      await learner.settled();
      const afterFailState = await learning.readLearningState(schedEnv);
      assert.equal(afterFailState.reviewedUntil, 0, 'Failed review must NOT advance cursor');
      assert.equal(afterFailState.retryAfter, schedClock + REVIEW_RETRY_MS, 'Failed review must set 1-hour backoff');
      assert.equal(afterFailState.lastResult.code, LLM_ERROR_CODES.UNAVAILABLE);
      assert.equal(String(afterFailState.lastResult.error).includes('SECRET_BACKEND_TRACE'), false);

      // Within 1h backoff (30 min later) -> retryLater
      schedClock += 30 * 60 * 1000;
      schedLlm = { provider: 'openai-compatible', endpoint: baseEndpoint, model: 'review-m1' };
      const duringBackoff = await learner.runScheduledReview();
      assert.equal(duringBackoff.started, false);
      assert.equal(duringBackoff.reason, 'retryLater');

      // After 1h backoff (+31 min) -> runs AND verifies STRICT OUT-OF-LOCK network call + zero sensitive body leak!
      schedClock += 31 * 60 * 1000;
      let sawNoLocksDuringHttp = false;
      let concurrentWriteDuringHttpOk = false;
      let capturedReviewBody = '';
      customReplyHandler = async (record, _req, res) => {
        reviewCounter++;
        capturedReviewBody = record.rawBody;
        // Verify zero disk lock files exist while HTTP model call is in flight!
        const stateLock = path.join(schedDir, 'learning-state.json.lock');
        const tracesLock = path.join(schedDir, 'traces.jsonl.lock');
        const appsDirLock = path.join(schedDir, 'apps', '.apps-dir.lock');
        sawNoLocksDuringHttp = !existsSync(stateLock) && !existsSync(tracesLock) && !existsSync(appsDirLock);
        // Perform a concurrent disk write to another app while HTTP call is active -> must succeed without blocking!
        await learning.saveNote({ key: 'win:calc', label: 'Calc', kind: 'window' }, { text: 'Concurrent write during HTTP review.' }, schedEnv);
        concurrentWriteDuringHttpOk = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    notes: [{ app: 'win:notepad', kind: 'do', text: `Auto review note #${reviewCounter}.` }],
                    retire: []
                  })
                }
              }
            ]
          })
        );
        return true;
      };

      const dailyOk = await learner.runScheduledReview();
      assert.equal(dailyOk.started, true);
      assert.equal(dailyOk.provider, 'openai-compatible');
      await learner.settled();
      assert.equal(sawNoLocksDuringHttp, true, 'Model HTTP call MUST execute outside all disk locks');
      assert.equal(concurrentWriteDuringHttpOk, true, 'Concurrent disk writes must not block on network calls');
      assert.equal(capturedReviewBody.includes('SENSITIVE_TYPED_BODY_DO_NOT_LEAK'), false);
      assert.equal(capturedReviewBody.includes('SENSITIVE_PAGE_HTML_DO_NOT_LEAK'), false);
      assert.equal(capturedReviewBody.includes('RAW_PASSWORD_SECRET'), false);
      assert.equal((await learner.status()).pending, 0);
      assert.equal((await learning.readApp('win:notepad', schedEnv)).notes.length, 1);

      // 4d. Daily cadence: +23h with 5 new traces -> notDue; +24h -> due!
      await seedTraces(5);
      schedClock += 23 * 3600 * 1000;
      assert.equal((await learner.runScheduledReview()).reason, 'notDue');
      schedClock += 2 * 3600 * 1000;
      const dailySecond = await learner.runScheduledReview();
      assert.equal(dailySecond.started, true);
      await learner.settled();
      assert.equal((await learner.status()).pending, 0);

      // 4e. Weekly cadence: +6d with 5 new traces -> notDue; +7d -> due!
      schedSettings = { learningMode: 'auto', learningFrequency: 'weekly' };
      await seedTraces(5);
      schedClock += 6 * DAY;
      assert.equal((await learner.runScheduledReview()).reason, 'notDue');
      schedClock += 2 * DAY;
      const weeklyRun = await learner.runScheduledReview();
      assert.equal(weeklyRun.started, true);
      await learner.settled();
      assert.equal((await learner.status()).pending, 0);

      // 4f. tasks20 cadence: 19 pending -> notDue; 20th -> due immediately regardless of time!
      schedSettings = { learningMode: 'auto', learningFrequency: 'tasks20' };
      await seedTraces(19);
      assert.equal((await learner.runScheduledReview()).reason, 'notDue');
      await seedTraces(1);
      const tasks20Run = await learner.runScheduledReview();
      assert.equal(tasks20Run.started, true);
      assert.equal(tasks20Run.runs, 20);
      await learner.settled();
      assert.equal((await learner.status()).pending, 0);

      // 4g. Manual entry preserves explicit permission boundary & throws WCU_LLM_CONFIG_INVALID on invalid config
      schedSettings = { learningMode: 'off', learningFrequency: 'weekly' };
      await learning.appendTrace(
        { at: ++schedClock, outcome: 'done', apps: ['win:notepad'], labels: { 'win:notepad': 'Notepad' }, steps: [{ tool: 'find', ok: true }] },
        schedEnv
      );
      const mgmt = createManagementHandlers({
        env: schedEnv,
        getSettings: () => schedSettings,
        getLlmConfig: () => schedLlm,
        now: () => schedClock
      });
      const deniedManual = await mgmt.learn.reviewNow();
      assert.equal(deniedManual.started, false);
      assert.equal(deniedManual.reason, 'notAuto');

      schedSettings = { ...schedSettings, learningMode: 'auto' };
      const allowedManual = await mgmt.learn.reviewNow();
      assert.equal(allowedManual.started, true);
      await mgmt.learn.settled();
      assert.equal((await mgmt.learn.status()).pending, 0);

      await learning.appendTrace(
        { at: ++schedClock, outcome: 'done', apps: ['win:notepad'], labels: { 'win:notepad': 'Notepad' }, steps: [{ tool: 'find', ok: true }] },
        schedEnv
      );
      await assert.rejects(
        () => mgmt.learn.reviewNow({ llm: { provider: 'openai-compatible', endpoint: 'http://remote.test/v1', model: 'm' } }),
        { code: LLM_ERROR_CODES.CONFIG_INVALID }
      );

      // 4h. Timer scheduler starts, runs out-of-request review, and cleans up on close()
      schedSettings = { learningMode: 'auto', learningFrequency: 'daily' };
      schedClock += 2 * DAY;
      await seedTraces(5);
      learner.startScheduler({ intervalMs: 25 });
      for (let i = 0; i < 40 && (await learner.status()).pending > 0; i++) {
        await delay(25);
      }
      assert.equal((await learner.status()).pending, 0, 'Periodic scheduler timer must trigger due out-of-request review');
      // 4i. Associated-request Sampling review (when llm.provider='off'), plus denial/cancel no-fallback
      const sampRevDir = path.join(root, 'samp-review');
      const sampRevEnv = { ...process.env, WCU_EXPERIENCE_DIR: sampRevDir };
      let srClock = 1_700_900_000_000;
      await learning.appendTrace(
        {
          at: srClock,
          outcome: 'done',
          apps: ['win:sampapp'],
          labels: { 'win:sampapp': 'SampApp' },
          steps: [{ tool: 'find', control: 'Button "Submit"', ok: true }]
        },
        sampRevEnv
      );
      const sampLearner = createStandaloneLearner({
        env: sampRevEnv,
        getSettings: () => ({ learningMode: 'auto', learningFrequency: 'daily' }),
        getLlmConfig: () => ({ provider: 'off' }),
        now: () => srClock
      });
      // Denial records WCU_SAMPLING_DENIED + backoff, leaves trace pending, never falls back
      let deniedReviewCalls = 0;
      const deniedRevStart = await sampLearner.reviewNow({
        requestContext: {
          principal: 'local-user:alice',
          connectionId: 'c-sr',
          requestId: 'r-sr-deny',
          deadlineMonoMs: performance.now() + 5000,
          signal: new AbortController().signal,
          sampleMessage: async () => {
            deniedReviewCalls++;
            throw Object.assign(new Error('WCU_SAMPLING_DENIED: declined'), { code: 'WCU_SAMPLING_DENIED' });
          }
        }
      });
      assert.equal(deniedRevStart.started, true);
      assert.equal(deniedRevStart.provider, 'sampling');
      await sampLearner.settled();
      assert.equal(deniedReviewCalls, 1);
      const deniedRevState = await learning.readLearningState(sampRevEnv);
      assert.equal(deniedRevState.reviewedUntil, 0);
      assert.equal(deniedRevState.lastResult.code, LLM_ERROR_CODES.SAMPLING_DENIED);
      assert.equal((await sampLearner.status()).pending, 1);

      // Valid associated-request Sampling review commits note and clears pending
      const okRevStart = await sampLearner.reviewNow({
        requestContext: {
          principal: 'local-user:alice',
          connectionId: 'c-sr',
          requestId: 'r-sr-ok',
          deadlineMonoMs: performance.now() + 5000,
          signal: new AbortController().signal,
          sampleMessage: async () => ({
            role: 'assistant',
            content: {
              type: 'text',
              text: JSON.stringify({ notes: [{ app: 'win:sampapp', kind: 'do', text: 'Reviewed via request sampling.' }], retire: [] })
            }
          })
        }
      });
      assert.equal(okRevStart.started, true);
      assert.equal(okRevStart.provider, 'sampling');
      await sampLearner.settled();
      assert.equal((await sampLearner.status()).pending, 0);
      assert.equal((await learning.readApp('win:sampapp', sampRevEnv)).notes[0].text, 'Reviewed via request sampling.');
      await sampLearner.close();
    } finally {
      customReplyHandler = null;
      await learner.close();
    }
    checks.scheduledReviewAndOutOfLock = true;
  }

  // =========================================================================
  // 5. Multi-process concurrent review OCC + 100x retry settlement idempotency
  //    + 200x40 learning limits
  // =========================================================================
  {
    // 5a. Multi-process concurrent review (4 real OS processes racing on the same 5 traces)
    const raceExpDir = path.join(root, 'race-review');
    const raceEnv = { ...process.env, WCU_EXPERIENCE_DIR: raceExpDir };
    const raceNow = 1_700_500_000_000;
    for (let i = 0; i < 5; i++) {
      await learning.appendTrace(
        {
          at: raceNow - 10_000 + i * 100,
          outcome: 'done',
          apps: ['win:raceapp'],
          labels: { 'win:raceapp': 'RaceApp' },
          steps: [{ tool: 'find', control: 'Button "OK"', ok: true }],
          settlementKey: `race-turn-${i}`
        },
        raceEnv
      );
    }

    let concurrentLlmCalls = 0;
    customReplyHandler = async (record, _req, res) => {
      concurrentLlmCalls++;
      // The other processes must decline this review while the winner awaits the provider.
      await delay(80);
      const tag = String(record.body?.model ?? `w${concurrentLlmCalls}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  notes: [{ app: 'win:raceapp', kind: 'do', text: `Unique note committed by ${tag}` }],
                  retire: []
                })
              }
            }
          ]
        })
      );
      return true;
    };

    try {
      const startAt = Date.now() + 250;
      const workers = await Promise.all(
        Array.from({ length: 4 }, (_, idx) =>
          runWorker('concurrent-review', {
            expDir: raceExpDir,
            endpoint: baseEndpoint,
            model: 'race-worker',
            workerId: idx + 1,
            startAt,
            nowTs: raceNow
          })
        )
      );
      assert.ok(workers.some((w) => w.started === true));
      assert.equal(concurrentLlmCalls, 1, 'Four schedulers should make only one provider call');

      const finalApp = await learning.readApp('win:raceapp', raceEnv);
      assert.equal(
        finalApp.notes.length,
        1,
        `Exactly ONE concurrent review worker may commit notes (got ${finalApp.notes.length}: ${JSON.stringify(finalApp.notes.map((n) => n.text))})`
      );
      const finalState = await learning.readLearningState(raceEnv);
      assert.equal(finalState.settledReviews.length, 1, 'Exactly ONE review settlement key must be committed');
      assert.equal(finalState.reviewedUntil, raceNow - 10_000 + 400);

      // Replaying the exact same commitReviewOutcome with same reviewKey must be rejected as duplicate!
      let replayApplied = false;
      const dupCommit = await learning.commitReviewOutcome(
        {
          expectedReviewedUntil: 0,
          maxTraceAt: finalState.reviewedUntil,
          reviewKey: finalState.settledReviews[0],
          runs: 5,
          now: raceNow + 1000,
          apply: async () => {
            replayApplied = true;
            return { added: 1, retired: 0 };
          }
        },
        raceEnv
      );
      assert.equal(dupCommit.committed, false);
      assert.equal(dupCommit.duplicate, true);
      assert.equal(replayApplied, false);
    } finally {
      customReplyHandler = null;
    }

    // 5b. 100x concurrent/retry turn settlement across 4 child processes
    const settleDir = path.join(root, 'settle-100x');
    const settleEnv = { ...process.env, WCU_EXPERIENCE_DIR: settleDir };
    const appA = { key: 'win:alpha', label: 'Alpha', kind: 'window' };
    const appB = { key: 'win:beta', label: 'Beta', kind: 'window' };
    const noteA = (await learning.saveNote(appA, { text: 'Alpha tip' }, settleEnv)).note;
    const noteB = (await learning.saveNote(appB, { text: 'Beta tip' }, settleEnv)).note;
    const baseTs = Date.now();
    await learning.appendChannel(
      { at: baseTs, kind: 'shown', principal: 'http-client:a', scopeKey: 'conn-a::ws-1', turn: 'turn-100', app: appA.key, ids: [noteA.id] },
      settleEnv
    );
    await learning.appendChannel(
      { at: baseTs + 1, kind: 'call', principal: 'http-client:a', scopeKey: 'conn-a::ws-1', turn: 'turn-100', app: appA.key, label: 'Alpha', tool: 'click', ok: true },
      settleEnv
    );
    await learning.appendChannel(
      { at: baseTs + 2, kind: 'shown', principal: 'http-client:b', scopeKey: 'conn-b::ws-1', turn: 'turn-100', app: appB.key, ids: [noteB.id] },
      settleEnv
    );
    const settleStart = Date.now() + 250;
    const settleWorkers = await Promise.all(
      Array.from({ length: 4 }, () =>
        runWorker('settle-turn-100x', {
          expDir: settleDir,
          scopeKey: 'conn-a::ws-1',
          principal: 'http-client:a',
          turn: 'turn-100',
          settlementKey: 'conn-a::ws-1#turn-100',
          outcome: 'done',
          since: baseTs - 100,
          until: baseTs + 1000,
          count: 25,
          startAt: settleStart
        })
      )
    );
    const totalSettled = settleWorkers.reduce((s, r) => s + r.settled, 0);
    const totalDups = settleWorkers.reduce((s, r) => s + r.duplicates, 0);
    assert.equal(totalSettled, 1, `100 concurrent settlements must settle exactly once (got ${totalSettled})`);
    assert.equal(totalDups, 99, `Remaining 99 must return duplicate (got ${totalDups})`);
    const alphaLive = (await learning.readApp(appA.key, settleEnv)).notes.find((n) => n.id === noteA.id);
    const betaLive = (await learning.readApp(appB.key, settleEnv)).notes.find((n) => n.id === noteB.id);
    assert.deepEqual([alphaLive.shown, alphaLive.wins, alphaLive.losses], [1, 1, 0]);
    assert.deepEqual([betaLive.shown, betaLive.wins, betaLive.losses], [0, 0, 0]);
    assert.equal((await learning.readTraces(settleEnv)).length, 1);

    // 5c. 200x40 learning caps (TRACE_LIMIT = 200, TRACE_STEPS = 40)
    assert.equal(learning.TRACE_LIMIT, 200);
    assert.equal(learning.TRACE_STEPS, 40);
    const manyRecords = Array.from({ length: 75 }, (_, i) => ({
      kind: 'call',
      app: 'win:capapp',
      label: 'CapApp',
      tool: `step_${i}`,
      ok: true
    }));
    const cappedTrace = learning.buildTrace({ records: manyRecords, outcome: 'done', at: 1000 });
    assert.equal(cappedTrace.steps.length, 40, 'Trace steps must be strictly capped at 40');
    assert.equal(cappedTrace.steps[10].tool, '…');
    assert.equal(cappedTrace.steps[0].tool, 'step_0');
    assert.equal(cappedTrace.steps[39].tool, 'step_74');

    const capDir = path.join(root, 'cap-200');
    const capEnv = { ...process.env, WCU_EXPERIENCE_DIR: capDir };
    for (let i = 1; i <= 230; i++) {
      await learning.appendTrace(
        {
          at: i * 10,
          outcome: 'done',
          apps: ['win:capapp'],
          labels: { 'win:capapp': 'CapApp' },
          steps: [{ tool: 'click', ok: true }],
          settlementKey: `cap-${i}`
        },
        capEnv
      );
    }
    const storedTraces = await learning.readTraces(capEnv);
    assert.equal(storedTraces.length, 200, 'traces.jsonl must keep at most 200 traces');
    assert.equal(storedTraces[0].settlementKey, 'cap-31');
    assert.equal(storedTraces.at(-1).settlementKey, 'cap-230');
    checks.multiProcessReview100xSettlementAnd200x40Caps = true;
  }

  // =========================================================================
  // 6. Bilingual, negative-sample, explicit-query & new-app-session recall (C-130)
  // =========================================================================
  {
    const recallRoot = path.join(root, 'recall-c130');
    const recallEnv = {
      ...process.env,
      WCU_EXPERIENCE_DIR: path.join(recallRoot, 'exp'),
      WCU_TEST_CASE_DIR: path.join(recallRoot, 'cases'),
      WCU_LEARNED_INDEX_FILE: path.join(recallRoot, 'learned-index.json')
    };
    await mkdir(recallEnv.WCU_EXPERIENCE_DIR, { recursive: true });
    await mkdir(recallEnv.WCU_TEST_CASE_DIR, { recursive: true });

    // Seed diverse workflows & app notes
    const erpDraft = createDraftObject({
      draftId: 'draft-c130-erp',
      expectedOrigin: 'https://erp.example.test',
      expectedRoute: 'https://erp.example.test/expense',
      steps: [
        { type: 'navigate', urlTemplate: 'https://erp.example.test/expense', origin: 'https://erp.example.test' },
        { type: 'click', selector: '#submit', textHint: 'Submit', risky: true, riskReason: 'submit' }
      ]
    });
    await writeDraft(erpDraft, recallEnv);
    await saveDraftAsWorkflow(
      {
        draftId: erpDraft.draftId,
        name: '月度差旅报销',
        description: 'Submit monthly travel expense report in ERP',
        aliases: ['报销', 'monthly expense']
      },
      recallEnv
    );

    const crmDraft = createDraftObject({
      draftId: 'draft-c130-crm',
      expectedOrigin: 'https://crm.example.test',
      expectedRoute: 'https://crm.example.test/leads',
      steps: [
        { type: 'navigate', urlTemplate: 'https://crm.example.test/leads', origin: 'https://crm.example.test' },
        { type: 'click', selector: '#export', textHint: 'Export', risky: false }
      ]
    });
    await writeDraft(crmDraft, recallEnv);
    await saveDraftAsWorkflow(
      {
        draftId: crmDraft.draftId,
        name: 'ExportCrmLeads',
        description: 'Export leads table',
        aliases: ['art', 'log']
      },
      recallEnv
    );

    await learning.saveNote({ key: 'web:erp.example.test', label: 'erp.example.test', kind: 'site' }, { text: 'Always pick current quarter first.' }, recallEnv);
    await learning.saveNote({ key: 'win:wechat', label: 'WeChat', kind: 'window' }, { text: 'Click search box before typing contact.' }, recallEnv);
    await learning.saveNote({ key: 'win:notepad', label: 'Notepad', kind: 'window' }, { text: 'Use Ctrl+S for saving drafts.' }, recallEnv);
    await learning.saveNote({ key: 'win:code', label: 'VS Code', kind: 'window' }, { text: 'Use command palette Ctrl+Shift+P.' }, recallEnv);
    await learning.saveNote({ key: 'web:docs.feishu.cn', label: 'docs.feishu.cn', kind: 'site' }, { text: 'Wait for collaborative editor toolbar.' }, recallEnv);

    const idx = await syncLearnedIndex(recallEnv);

    // 6a. New application session recall (recallForAppSession & URI ?appKey / ?origin)
    const notepadSess = await recallForAppSession({ appKey: 'win:notepad', learningMode: 'auto', env: recallEnv });
    assert.deepEqual(notepadSess.candidates.map((c) => c.id), ['note-app:win:notepad']);
    assert.match(notepadSess.text, /Notepad/);
    assert.equal(notepadSess.text.includes('Ctrl+S'), false, 'Raw note body must never leak into recall pointers');

    // Normalized origin (www. + trailing slash) recalls BOTH workflow and note for erp.example.test
    const erpSess = await recallForAppSession({ origin: 'https://www.erp.example.test/', learningMode: 'auto', env: recallEnv });
    assert.ok(erpSess.candidates.some((c) => c.kind === 'workflow' && c.name === '月度差旅报销'));
    assert.ok(erpSess.candidates.some((c) => c.kind === 'note' && c.appKeys.includes('web:erp.example.test')));

    // learningMode='off' hides notes while preserving workflows in new app session
    const erpSessOff = await recallForAppSession({ origin: 'https://erp.example.test', learningMode: 'off', env: recallEnv });
    assert.ok(erpSessOff.candidates.some((c) => c.kind === 'workflow'));
    assert.equal(erpSessOff.candidates.some((c) => c.kind === 'note'), false);

    // Unknown/fresh app with zero saved records recalls NOTHING (zero cross-app bleed)
    const freshUnknown = await recallForAppSession({ appKey: 'win:brandnewapp', learningMode: 'auto', env: recallEnv });
    assert.deepEqual(freshUnknown.candidates, []);
    assert.equal(freshUnknown.text, '');

    // Resource URI supports explicit ?appKey= and ?origin=
    const uriApp = await readLearnedRecallResource(`${LEARNED_RECALL_RESOURCE_URI}?appKey=win:notepad`, { learningMode: 'auto', env: recallEnv });
    assert.equal(uriApp.candidates.length, 1);
    assert.equal(uriApp.candidates[0].appKeys[0], 'win:notepad');

    // 6b. Bilingual positive recall (Chinese <-> English, CamelCase, multi-word app, multi-label domain)
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: 'Submit the monthly expense on erp.example.test' }).some((c) => c.name === '月度差旅报销'));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: '打开记事本写一段内容' }).some((c) => c.appKeys.includes('win:notepad')));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: 'Open Notepad and edit text' }).some((c) => c.appKeys.includes('win:notepad')));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: '在 VS Code 里打开工作区' }).some((c) => c.appKeys.includes('win:code')));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: 'Open VS Code settings' }).some((c) => c.appKeys.includes('win:code')));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: '打开飞书文档查看计划' }).some((c) => c.appKeys.includes('web:docs.feishu.cn')));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: 'Run export crm leads' }).some((c) => c.name === 'ExportCrmLeads'));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: 'Open 微信 and check messages' }).some((c) => c.appKeys.includes('win:wechat')));

    // 6c. Negative samples & zero false positives
    for (const negQuery of [
      '不要用上次的报销流程，这次我自己手动做',
      '别按旧流程报销',
      'Do not use the saved workflow for monthly expense',
      "Don't repeat the last workflow on erp.example.test",
      '不要打开微信',
      '请不要打开微信',
      'Never open WeChat',
      'Skip ExportCrmLeads',
      '刚才说的“月度差旅报销”是什么意思？',
      'What does "ExportCrmLeads" mean?',
      'Write an article about nature', // must NOT match short ASCII alias 'art'
      'Check the catalog of books', // must NOT match short ASCII alias 'log'
      'workflow', // generic word must NOT reverse-match workflows
      '按上次的老办法帮我做一下',
      'Same as last time, help me'
    ]) {
      const hits = matchLearnedCandidates(idx, { learningMode: 'auto', queryText: negQuery });
      assert.deepEqual(hits, [], `Negative/unrelated query must recall 0 items: "${negQuery}" (got ${JSON.stringify(hits.map((h) => h.name))})`);
    }

    // 6d. Contrastive negation (ZH & EN): recalls ONLY the positive target, never the negated one!
    for (const contrastive of [
      '不用微信，帮我打开记事本',
      '也别用微信，帮我打开记事本',
      '打开记事本而不是微信',
      "Don't use WeChat, open Notepad instead",
      'Open Notepad instead of WeChat',
      'Not WeChat, use Notepad'
    ]) {
      const hits = matchLearnedCandidates(idx, { learningMode: 'auto', queryText: contrastive });
      assert.ok(hits.some((c) => c.appKeys.includes('win:notepad')), `Contrastive query must recall Notepad: "${contrastive}"`);
      assert.equal(hits.some((c) => c.appKeys.includes('win:wechat')), false, `Contrastive query must NOT recall negated WeChat: "${contrastive}"`);
    }

    // Compound words containing "别" (分别/特别/类别) must NOT be misclassified as negation!
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: '在微信里分别发给同事' }).some((c) => c.appKeys.includes('win:wechat')));
    assert.ok(matchLearnedCandidates(idx, { learningMode: 'auto', queryText: '按类别提交月度差旅报销' }).some((c) => c.name === '月度差旅报销'));

    // Refusing workflow reuse on a positively named site suppresses workflow while keeping site note
    const noWfOnErp = matchLearnedCandidates(idx, { learningMode: 'auto', queryText: '打开 erp.example.test，不要用上次的报销流程' });
    assert.equal(noWfOnErp.some((c) => c.kind === 'workflow'), false, 'Workflow-reuse negation must suppress workflow recall');
    assert.ok(noWfOnErp.some((c) => c.kind === 'note' && c.appKeys.includes('web:erp.example.test')));

    // Explicit query via MCP prompt handler with stale-index re-verification
    const liveErp = await getCase('月度差旅报销', recallEnv);
    await updateWorkflowMeta(
      '月度差旅报销',
      {
        disabled: true,
        expectedRevision: computeWorkflowRevision(liveErp),
        expectedDigest: computeWorkflowContentDigest(liveErp),
        requireExpectedVersion: true
      },
      recallEnv
    );
    const promptAfterDisable = await handleLearnedRecallPrompt({ query: 'monthly expense' }, { learningMode: 'auto', env: recallEnv });
    assert.equal(promptAfterDisable.candidates.some((c) => c.name === '月度差旅报销'), false);

    // 6e. Bilingual learning intent positives & negatives
    for (const pos of [
      '记住这个工作流',
      '记下这次的做法',
      'Save this as a workflow',
      'Remember how we did this workflow'
    ]) {
      assert.equal(hasExplicitLearningIntent(pos), true, `Expected positive learning intent: ${pos}`);
    }
    for (const neg of [
      '我没让你记住这次的做法',
      '并非要保存这个工作流',
      "I'd rather not save this workflow",
      'Skip saving this workflow, just finish',
      'Can you remember how we did this?'
    ]) {
      assert.equal(hasExplicitLearningIntent(neg), false, `Expected negative learning intent: ${neg}`);
    }

    // Scoped explicit query narrows to requested appKey without bleeding across apps
    const scopedQuery = await queryLearnedRecall({ queryText: 'open notepad or wechat', appKey: 'win:notepad', learningMode: 'auto', env: recallEnv });
    assert.deepEqual(scopedQuery.candidates.map((c) => c.appKeys[0]), ['win:notepad']);

    assert.ok(matchLearnedForApp(idx, { learningMode: 'auto', appKey: 'win:code' }).length === 1);
    checks.bilingualNegativeAndAppSessionRecall = true;
  }

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'm3/learning/sampling-and-review',
      version: '0.1.0',
      matrixIds: MATRIX_IDS,
      env: { platform: process.platform, node: process.version },
      durationMs: Date.now() - startedAt,
      checks
    })
  );
} finally {
  llmServer.closeAllConnections?.();
  await new Promise((resolve) => llmServer.close(resolve));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
