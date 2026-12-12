import { dailyNewsModelRequest, parseDailyNewsModelResult } from '../lib/literary-news-daily-automation.mjs';
import { NATIVE_AI_PROBE_DRAFT, NATIVE_AI_PROBE_MESSAGES, NATIVE_AI_PROBE_REVIEW,
  matchesNativeAiProbeFixture } from '../lib/literary-news-native-ai-probe-fixture.mjs';

export const AI_CAPABILITY_PROBE_URL = 'https://native-ai-probe.invalid/capability';
export const AI_CAPABILITY_QWEN_MODEL = '@cf/qwen/qwen3.8-27b';
const TIMEOUT_MS = 40_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const diagnosticCode = value => {
  const parsed = typeof value === 'string' && /^[1-9]\d{0,7}$/u.test(value) ? Number(value) : value;
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 10_000_000 ? parsed : undefined;
};

function makeProbes() {
  const review = dailyNewsModelRequest({ phase: 'review', messages: structuredClone(NATIVE_AI_PROBE_MESSAGES) });
  const { input: draft } = dailyNewsModelRequest({ phase: 'draft', messages: structuredClone(NATIVE_AI_PROBE_MESSAGES) });
  return [{ phase: 'review', model: review.model, input: { ...review.input, max_tokens: 256 }, expected: NATIVE_AI_PROBE_REVIEW },
    { phase: 'draft', model: AI_CAPABILITY_QWEN_MODEL, expected: NATIVE_AI_PROBE_DRAFT,
      input: { messages: draft.input, max_completion_tokens: 640, stream: false, temperature: 0,
        reasoning_effort: 'medium', response_format: { type: 'json_schema', json_schema: {
          name: draft.text.format.name, strict: true, schema: draft.text.format.schema } } } }];
}

export const AI_CAPABILITY_PROBE_MODELS = Object.freeze(makeProbes().map(({ phase, model }) => Object.freeze({ phase, model })));

async function boundedResponse(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('response_invalid');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw Error('response_invalid');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function checkProbe(binding, { phase, model, input, expected }) {
  const checked = { phase, model, published: false };
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let timer;
  try {
    const raw = await Promise.race([(async () => {
      const response = await binding.run(model, input, { signal, returnRawResponse: true });
      if (!(response instanceof Response)) return { payload: response, status: null };
      checked.upstreamStatus = response.status;
      try { return { payload: await boundedResponse(response, signal), status: response.status }; }
      catch (error) {
        if (signal.aborted) throw error;
        return { payload: null, status: response.status };
      }
    })(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('request_timeout')), TIMEOUT_MS); })]);
    const { payload, status: upstreamStatus } = raw;
    if (upstreamStatus >= 400 || payload?.success === false || payload?.error || payload?.errors?.length) {
      const upstreamCode = diagnosticCode(payload?.internalCode ?? payload?.errors?.[0]?.code ?? payload?.error?.code);
      return { ...checked, status: 'upstream_rejected', ...(upstreamCode === undefined ? {} : { upstreamCode }) };
    }
    const result = payload?.success === true ? payload.result : payload;
    const choice = result?.choices?.[0];
    let output;
    try { output = parseDailyNewsModelResult(choice ? { response: choice.message?.content } : result); }
    catch { return { ...checked, status: 'response_invalid' }; }
    return { ...checked, status: matchesNativeAiProbeFixture(output, expected) ? 'confirmed' : 'fixture_unconfirmed' };
  } catch (error) {
    const upstreamCode = diagnosticCode(error?.code ?? error?.cause?.code
      ?? /^(\d{4}):(?:[ \t]|$)/u.exec(error?.message ?? '')?.[1]);
    const upstreamStatus = error?.httpStatus ?? error?.status ?? error?.statusCode;
    return { ...checked, status: signal.aborted || error?.message === 'request_timeout' ? 'request_timeout' : 'binding_rejected',
      ...(Number.isInteger(upstreamStatus) && upstreamStatus >= 100 && upstreamStatus <= 599 ? { upstreamStatus } : {}),
      ...(upstreamCode === undefined ? {} : { upstreamCode }) };
  } finally { clearTimeout(timer); }
}

export function createAiCapabilityProbeWorker() {
  let consumed = false;
  return { async fetch(request, env) {
    if (request.method !== 'POST' || request.url !== AI_CAPABILITY_PROBE_URL) return new Response(null, { status: 404 });
    const reader = request.body?.getReader();
    if (reader) {
      try { if (!(await reader.read()).done) return new Response(null, { status: 404 }); }
      finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    if (consumed) return new Response(null, { status: 409 });
    consumed = true;
    if (typeof env.AI?.run !== 'function') return new Response(null, { status: 503 });
    const outcomes = [];
    for (const probe of makeProbes()) outcomes.push(await checkProbe(env.AI, probe));
    return Response.json({ transport: 'native-ai-remote-binding', calls: outcomes.length, outcomes,
      published: false, publicationBindings: 0, oauthFallback: false });
  } };
}

export default createAiCapabilityProbeWorker();
