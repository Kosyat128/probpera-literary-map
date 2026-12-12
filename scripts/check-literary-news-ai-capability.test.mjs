import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NATIVE_AI_PROBE_DRAFT } from './lib/literary-news-native-ai-probe-fixture.mjs';
import { buildAiCapabilityProbeWorker, checkAiCapability, validateAiCapabilityReport } from './lib-literary-news-ai-capability-probe.mjs';
import { AI_CAPABILITY_PROBE_MODELS, AI_CAPABILITY_PROBE_URL, createAiCapabilityProbeWorker, makeDraftFixtures }
  from './workers/literary-news-ai-capability-probe-worker.mjs';

const internalAuth = { accountId: '0123456789abcdef0123456789abcdef', apiToken: 'offline-fake-token' };
const request = (path = AI_CAPABILITY_PROBE_URL, options = { method: 'POST' }) => new Request(path, options);

test('a provider 500 on the first draft model does not suppress the second draft call', async () => {
  const fixtures = await makeDraftFixtures();
  const calls = [];
  const worker = createAiCapabilityProbeWorker();
  const response = await worker.fetch(request(), { AI: { async run(model, payload, options) {
    calls.push({ model, payload, options });
    return calls.length === 1
      ? Response.json({ internalCode: 8005, privateProviderData: 'must not log' }, { status: 500 })
      : Response.json({ choices: [{ message: { content: JSON.stringify(fixtures.accepted) } }] });
  } } });
  const report = validateAiCapabilityReport(await response.json());
  assert.deepEqual(report.outcomes.map(({ status, upstreamStatus, upstreamCode }) => [status, upstreamStatus, upstreamCode]),
    [['upstream_rejected', 500, 8005], ['confirmed', 200, undefined]]);
  assert.deepEqual(calls.map(call => call.model), AI_CAPABILITY_PROBE_MODELS.map(row => row.model));
  assert.ok(calls.every(call => call.options.returnRawResponse && call.options.signal instanceof AbortSignal));
  for (const { payload } of calls) {
    assert.deepEqual(payload.response_format, { type: 'json_object' });
    assert.ok(payload.messages.every(message => !Object.hasOwn(message, 'schema')));
  }
  assert.equal(calls[0].payload.max_tokens, 640);
  assert.equal(calls[1].payload.max_completion_tokens, 384);
  assert.equal(calls[1].payload.chat_template_kwargs.enable_thinking, false);
  assert.deepEqual(JSON.parse(calls[0].payload.messages[1].content), NATIVE_AI_PROBE_DRAFT);
  assert.deepEqual(JSON.parse(calls[1].payload.messages[1].content).expectedDraft, fixtures.accepted);
  assert.doesNotMatch(JSON.stringify(report), /privateProviderData|must not log/);
  assert.equal((await worker.fetch(request(), { AI: { run() { throw Error('repeated call'); } } })).status, 409);
});

test('rejects request-defined model and data and redacts malformed upstream output', async () => {
  const worker = createAiCapabilityProbeWorker();
  let calls = 0;
  const env = { AI: { async run() {
    calls++;
    return calls === 1 ? { response: NATIVE_AI_PROBE_DRAFT } : { choices: [{ message: { content: 'unsafe output' } }] };
  } } };
  assert.equal((await worker.fetch(request(`${AI_CAPABILITY_PROBE_URL}?model=caller`), env)).status, 404);
  assert.equal((await worker.fetch(request(AI_CAPABILITY_PROBE_URL, { method: 'POST', body: 'caller input' }), env)).status, 404);
  assert.equal(calls, 0);
  const report = await (await worker.fetch(request(), env)).json();
  assert.deepEqual(report.outcomes.map(row => row.status), ['confirmed', 'response_invalid']);
  assert.doesNotMatch(JSON.stringify(report), /unsafe output/);
  report.outcomes[0].raw = 'do not trust';
  assert.throws(() => validateAiCapabilityReport(report), /report_unconfirmed/);
});

test('diagnostic wrapper verifies and disposes both isolated resources', async () => {
  const fixtures = await makeDraftFixtures();
  const worker = createAiCapabilityProbeWorker();
  const order = [];
  const startSession = async auth => {
    assert.deepEqual(auth, internalAuth);
    return { ready: Promise.resolve(), remoteProxyConnectionString: 'offline-fake-connection', async dispose() { order.push('session'); } };
  };
  const createRuntime = async connection => {
    assert.equal(connection, 'offline-fake-connection');
    return { async dispatchFetch(url, options) {
      return worker.fetch(request(url, options), { AI: { async run(model) {
        if (model === AI_CAPABILITY_PROBE_MODELS[0].model) throw Object.assign(Error('8005: private detail'), { status: 500 });
        return { success: true, result: { choices: [{ message: { content: JSON.stringify(fixtures.accepted) } }] } };
      } } });
    }, async dispose() { order.push('runtime'); } };
  };
  const report = await checkAiCapability({ ...internalAuth, startSession, createRuntime });
  assert.deepEqual(order, ['runtime', 'session']);
  assert.equal(report.outcomes[0].upstreamCode, 8005);
  assert.equal(report.outcomes[1].status, 'confirmed');
  assert.doesNotMatch(JSON.stringify(report), /private detail|offline-fake/);
});

test('only allowlisted diagnostics are reported and a paraphrased fictional bilingual draft can pass', async () => {
  const fixtures = await makeDraftFixtures();
  const worker = createAiCapabilityProbeWorker();
  const response = await worker.fetch(request(), { AI: { async run(model) {
    if (model === AI_CAPABILITY_PROBE_MODELS[0].model)
      return { response: { ...fixtures.held, reason: 'sensitive nonfixture value', unsafeProperty: 'do not emit' } };
    return { response: { ...fixtures.accepted, title: { ru: 'Роман Paper Moon выпустило издательство Ink Lantern Press',
      en: 'Ink Lantern Press publishes Paper Moon' } } };
  } } });
  const report = validateAiCapabilityReport(await response.json());
  assert.deepEqual(report.outcomes.map(({ status, mismatches }) => [status, mismatches]),
    [['fixture_unconfirmed', ['wrong_keys', 'wrong_reason']], ['confirmed', undefined]]);
  assert.doesNotMatch(JSON.stringify(report), /sensitive|unsafeProperty|Paper Moon|Ink Lantern/);
  report.outcomes[0].mismatches.push('untrusted diagnostic');
  assert.throws(() => validateAiCapabilityReport(report), /report_unconfirmed/);
});

test('bundles a private, fixed-fixture worker with no cron or publication binding', async () => {
  const code = await buildAiCapabilityProbeWorker();
  assert.match(code, /native-ai-probe\.invalid\/capability/);
  assert.match(code, /@cf\/openai\/gpt-oss-120b/);
  assert.match(code, /@cf\/google\/gemma-4-26b-a4b-it/);
  assert.doesNotMatch(code, /env\.(?:NEWS_STATE|TELEGRAM|SUPABASE)|onScheduled/);
});

test('real workerd starts the bundle and handles a local request without any provider binding', async () => {
  const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import('miniflare');
  const runtime = new Miniflare(convertV4MiniflareOptions({ name: 'isolated-ai-capability-probe-test',
    modules: true, script: await buildAiCapabilityProbeWorker(), compatibilityDate: '2025-04-28',
    compatibilityFlags: ['nodejs_compat'], cf: false, log: new Log(LogLevel.NONE), logRequests: false }));
  try {
    const invalidRequest = await runtime.dispatchFetch(`${AI_CAPABILITY_PROBE_URL}?model=caller`, { method: 'POST' });
    assert.equal(invalidRequest.status, 404);
    const allowedRequest = await runtime.dispatchFetch(AI_CAPABILITY_PROBE_URL, { method: 'POST' });
    assert.equal(allowedRequest.status, 503);
  } finally { await runtime.dispose(); }
});
