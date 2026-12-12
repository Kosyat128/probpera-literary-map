import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAiCapabilityProbeWorker, checkAiCapability, validateAiCapabilityReport } from './lib-literary-news-ai-capability-probe.mjs';
import { AI_CAPABILITY_PROBE_MODELS, AI_CAPABILITY_PROBE_URL, createAiCapabilityProbeWorker, runPositiveCanary }
  from './workers/literary-news-ai-capability-probe-worker.mjs';

const internalAuth = { accountId: '0123456789abcdef0123456789abcdef', apiToken: 'offline-fake-token' };
const request = (path = AI_CAPABILITY_PROBE_URL, options = { method: 'POST' }) => new Request(path, options);

function successfulBinding({ reviewAccepts = true } = {}) {
  return { async run(model, payload, options) {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.returnRawResponse, undefined);
    const input = JSON.parse(payload.messages[1].content);
    assert.ok(payload.messages[0].content.includes('Use only SOURCE_DATA') || payload.messages[0].content.includes('Independently reject or approve'));
    assert.equal(input.expectedDraft, undefined);
    if (model === AI_CAPABILITY_PROBE_MODELS[0].model) {
      assert.deepEqual(payload.response_format, { type: 'json_object' });
      assert.equal(payload.max_tokens, 2400);
      assert.equal(input.draft, undefined);
      const { protocolVersion, catalogSha256, spans } = input.SOURCE_DATA.evidenceCatalog;
      const { id } = spans[0];
      const draft = { protocolVersion, catalogSha256, status: 'draft', reason: '',
        title: { ru: 'Издательство Ink Lantern Press выпустило роман Paper Moon', en: 'Ink Lantern Press released Paper Moon' },
        summary: { ru: 'Роман Paper Moon написала Элин Вейл.', en: 'Elin Vale wrote the novel Paper Moon.' },
        category: 'releases', eventIdentity: 'ink lantern paper moon novel release', literaryEvidenceId: id, facts: [{ evidenceId: id }] };
      return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(draft) } }] };
    }
    assert.equal(model, AI_CAPABILITY_PROBE_MODELS[1].model);
    assert.equal(payload.response_format.type, 'json_schema');
    assert.equal(input.SOURCE_DATA.evidenceCatalog, undefined);
    assert.match(input.draft.facts[0].quote, /Ink Lantern Press/);
    return { response: { accepted: reviewAccepts, literaryTopic: true, categoryMatches: true, translationsMatch: true,
      titleSupported: true, summarySupported: true, publicationDateMatches: true, duplicateOf: null,
      unsupportedClaims: [], factChecks: [{ factIndex: 0, supported: true }] } };
  } };
}

test('real preparation accepts one fictional lead with both models and retained evidence, without publication', async () => {
  const report = validateAiCapabilityReport(await runPositiveCanary(successfulBinding()));
  assert.equal(report.status, 'accepted');
  assert.equal(report.accepted, 1);
  assert.equal(report.evidenceConfirmed, true);
  assert.equal(report.calls, 2);
  assert.equal(report.published, false);
  assert.doesNotMatch(JSON.stringify(report), /Paper Moon|publisher\.example|Ink Lantern/);
});

test('one model failure consumes one call and two calls cannot bypass independent rejection', async () => {
  const providerFailed = validateAiCapabilityReport(await runPositiveCanary({ async run() {
    throw Object.assign(Error('8005: private provider detail'), { status: 500 });
  } }));
  assert.equal(providerFailed.status, 'provider_failed');
  assert.equal(providerFailed.calls, 1);
  assert.equal(providerFailed.providerCode, 8005);
  const reviewerHeld = validateAiCapabilityReport(await runPositiveCanary(successfulBinding({ reviewAccepts: false })));
  assert.equal(reviewerHeld.status, 'held');
  assert.equal(reviewerHeld.calls, 2);
  assert.equal(reviewerHeld.detail, 'daily_independent_review_rejected');
  assert.doesNotMatch(JSON.stringify(providerFailed), /private provider detail/);
});

test('rejects request-defined model and data and verifies runtime disposal order', async () => {
  const worker = createAiCapabilityProbeWorker();
  const env = { AI: successfulBinding() };
  assert.equal((await worker.fetch(request(`${AI_CAPABILITY_PROBE_URL}?model=caller`), env)).status, 404);
  assert.equal((await worker.fetch(request(AI_CAPABILITY_PROBE_URL, { method: 'POST', body: 'caller input' }), env)).status, 404);
  const order = [];
  const report = await checkAiCapability({ ...internalAuth,
    async startSession(auth) {
      assert.deepEqual(auth, internalAuth);
      return { ready: Promise.resolve(), remoteProxyConnectionString: 'offline-fake-connection', async dispose() { order.push('session'); } };
    },
    async createRuntime(connection) {
      assert.equal(connection, 'offline-fake-connection');
      return { async dispatchFetch(url, options) { return worker.fetch(request(url, options), env); },
        async dispose() { order.push('runtime'); } };
    } });
  assert.equal(report.status, 'accepted');
  assert.deepEqual(order, ['runtime', 'session']);
  assert.equal((await worker.fetch(request(), env)).status, 409);
  assert.throws(() => validateAiCapabilityReport({ ...report, detail: 'untrusted arbitrary data' }), /report_unconfirmed/);
});

test('real workerd starts the bundle and handles a local request without any provider binding', async () => {
  const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import('miniflare');
  const runtime = new Miniflare(convertV4MiniflareOptions({ name: 'isolated-ai-positive-canary-test',
    modules: true, script: await buildAiCapabilityProbeWorker(), compatibilityDate: '2025-04-28',
    compatibilityFlags: ['nodejs_compat'], cf: false, log: new Log(LogLevel.NONE), logRequests: false }));
  try {
    const allowedRequest = await runtime.dispatchFetch(AI_CAPABILITY_PROBE_URL, { method: 'POST' });
    assert.equal(allowedRequest.status, 503);
  } finally { await runtime.dispose(); }
});
