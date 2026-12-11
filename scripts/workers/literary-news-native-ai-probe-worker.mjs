import { createPreparationBindingAi } from '../lib/literary-news-preparation-binding-ai.mjs';
import { NATIVE_AI_PROBE_URL, NATIVE_AI_PROBE_DRAFT, NATIVE_AI_PROBE_REVIEW,
  NATIVE_AI_PROBE_MESSAGES, matchesNativeAiProbeFixture, nativeAiProbeReport } from '../lib/literary-news-native-ai-probe-fixture.mjs';

function probeNumber(value, min, max) {
  const parsed = typeof value === 'string' && /^(?:0|[1-9]\d{0,7})$/u.test(value) ? Number(value) : value;
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}

async function rawProbeBinding(binding, diagnostics, model, input, options) {
  const isDraft = model === '@cf/openai/gpt-oss-120b';
  const testModel = isDraft ? '@cf/mistralai/mistral-small-3.1-24b-instruct' : model;
  const nativeInput = isDraft
    ? { messages: input.input, stream: false, max_tokens: input.max_output_tokens, temperature: 0,
      guided_json: input.text.format.schema }
    : input;
  const result = await binding.run(testModel, nativeInput, { ...options, returnRawResponse: true });
  if (!(result instanceof Response)) return result;
  diagnostics.upstreamStatus = result.status;
  const reader = result.body?.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, body = '';
  try {
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 65536) throw Error('native_ai_probe_response_size_invalid');
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  let decoded;
  try { decoded = JSON.parse(body); } catch { if (result.ok) throw Error('native_ai_probe_response_invalid'); }
  if (!result.ok) {
    diagnostics.upstreamCode = probeNumber(decoded?.internalCode ?? decoded?.errors?.[0]?.code, 1, 10000000);
    throw Object.assign(Error('native_ai_probe_upstream_rejected'), { code: diagnostics.upstreamCode, httpStatus: result.status });
  }
  return decoded;
}

// This local-only fixture has no scheduler, publication binding or caller-defined prompt.
// The production adapter and its AbortSignal execute in the Workers runtime itself.
export function createNativeAiProbeWorker() {
  let consumed = false;
  return { async fetch(request, env) {
    if (request.url !== NATIVE_AI_PROBE_URL || request.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    // An HTTP POST may expose an empty stream even when the sender supplied no body.
    if (request.body !== null) {
      const reader = request.body.getReader();
      try { if (!(await reader.read()).done) return new Response(null, { status: 404 }); }
      finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    if (consumed) return Response.json({ code: 'native_ai_probe_already_consumed', stage: 'configuration' }, { status: 409 });
    consumed = true;
    let stage = 'configuration';
    const diagnostics = {};
    try {
      const client = createPreparationBindingAi(typeof env.AI?.run === 'function' ? { run: (...args) => rawProbeBinding(env.AI, diagnostics, ...args) } : env.AI);
      for (const phase of ['draft', 'review']) {
        stage = phase;
        diagnostics.upstreamStatus = undefined;
        diagnostics.upstreamCode = undefined;
        const result = await client.request({ phase, messages: structuredClone(NATIVE_AI_PROBE_MESSAGES) });
        if (!matchesNativeAiProbeFixture(result, phase === 'draft' ? NATIVE_AI_PROBE_DRAFT : NATIVE_AI_PROBE_REVIEW)) {
          throw Error('native_ai_probe_fixture_unconfirmed');
        }
      }
      return Response.json(nativeAiProbeReport());
    } catch (error) {
      const code = /^(?:native_ai_probe_|ai_|daily_)[a-z0-9_]+$/.test(error?.message || '')
        ? error.message : 'native_ai_probe_remote_binding_unavailable';
      return Response.json({ code, stage, ...diagnostics }, { status: 503 });
    }
  } };
}

export default createNativeAiProbeWorker();
