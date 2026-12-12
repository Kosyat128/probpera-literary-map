import { parseDailyNewsModelResult } from '../lib/literary-news-daily-automation.mjs';
import { createLiteralEvidenceCatalog, decodeLiteralEvidenceDraft } from '../lib/literary-news-literal-evidence.mjs';
import { NATIVE_AI_PROBE_DRAFT,
  matchesNativeAiProbeFixture } from '../lib/literary-news-native-ai-probe-fixture.mjs';

export const AI_CAPABILITY_PROBE_URL = 'https://native-ai-probe.invalid/capability';
const DRAFT_MODELS = ['@cf/openai/gpt-oss-120b', '@cf/google/gemma-4-26b-a4b-it'];
export const AI_CAPABILITY_MISMATCHES = Object.freeze(['wrong_keys', 'wrong_status', 'wrong_catalog', 'wrong_protocol',
  'wrong_reason', 'wrong_category', 'wrong_event', 'wrong_title', 'wrong_summary', 'wrong_evidence', 'invalid_proof']);
const TIMEOUT_MS = 40_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const diagnosticCode = value => {
  const parsed = typeof value === 'string' && /^[1-9]\d{0,7}$/u.test(value) ? Number(value) : value;
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 10_000_000 ? parsed : undefined;
};

export async function makeDraftFixtures() {
  const heldMessages = [{ role: 'system', content: 'This is an isolated output-format test. The next message is the exact JSON '
    + 'draft-transport object to return. Copy it verbatim as one JSON object. Include all ten keys and add no keys. '
    + 'Empty strings and arrays are required as shown. Output only JSON, without Markdown, analysis, or enclosing objects.' },
  { role: 'user', content: JSON.stringify(NATIVE_AI_PROBE_DRAFT) }];
  const text = 'In this fictional test, Ink Lantern Press released the novel Paper Moon by Elin Vale. '
    + 'Paper Moon is a literary novel about an imaginary lighthouse.';
  const catalog = await createLiteralEvidenceCatalog(text);
  const { id } = catalog.spans[0];
  const accepted = { protocolVersion: catalog.protocolVersion, catalogSha256: catalog.catalogSha256,
    status: 'draft', reason: '', title: { ru: 'Издательство Ink Lantern Press выпустило роман Paper Moon',
      en: 'Ink Lantern Press released the novel Paper Moon' },
    summary: { ru: 'Роман Paper Moon написала Элин Вейл.', en: 'Elin Vale wrote the novel Paper Moon.' },
    category: 'releases', eventIdentity: 'ink lantern press paper moon release', literaryEvidenceId: id,
    facts: [{ evidenceId: id }] };
  const acceptedMessages = [{ role: 'system', content: 'This is a fictional literary draft-format test, with no permission '
    + 'to publish. The next JSON has fictional source evidence and the expected draft object. Return one JSON object '
    + 'matching expectedDraft. Preserve all ten keys, values, evidence IDs and catalog hash. Output JSON only without '
    + 'the surrounding fixture, Markdown, or analysis. Draft in Russian and English exactly as shown.' },
  { role: 'user', content: JSON.stringify({ fixture: 'fictional_unpublished', sourceDate: new Date(Date.now() - 3_600_000).toISOString(),
    evidence: catalog.spans.map(({ id: spanId, text: spanText }) => ({ id: spanId, text: spanText })), expectedDraft: accepted }) }];
  return { heldMessages, acceptedMessages, held: NATIVE_AI_PROBE_DRAFT, accepted, catalog, text };
}

async function makeProbes() {
  const [gpt, gemma] = DRAFT_MODELS;
  const fixtures = await makeDraftFixtures();
  const commonInput = messages => ({ messages, stream: false, temperature: 0,
    response_format: { type: 'json_object' } });
  return [{ phase: 'draft', model: gpt, expected: fixtures.held,
    input: { ...commonInput(fixtures.heldMessages), max_tokens: 640 } },
  { phase: 'draft', model: gemma, expected: fixtures.accepted, catalog: fixtures.catalog, text: fixtures.text,
    input: { ...commonInput(fixtures.acceptedMessages), max_completion_tokens: 384, chat_template_kwargs: { enable_thinking: false } } }];
}

export const AI_CAPABILITY_PROBE_MODELS = Object.freeze(DRAFT_MODELS.map(model => Object.freeze({ phase: 'draft', model })));

async function draftMismatch(output, { expected, catalog, text }) {
  if (matchesNativeAiProbeFixture(output, expected) && !catalog) return [];
  const different = key => !matchesNativeAiProbeFixture(output[key], expected[key]);
  const mismatches = [];
  if (Object.keys(output).length !== Object.keys(expected).length
    || !Object.keys(expected).every(key => Object.hasOwn(output, key))) mismatches.push('wrong_keys');
  if (different('status')) mismatches.push('wrong_status');
  if (different('catalogSha256')) mismatches.push('wrong_catalog');
  if (different('protocolVersion')) mismatches.push('wrong_protocol');
  if (different('reason')) mismatches.push('wrong_reason');
  if (different('category')) mismatches.push('wrong_category');
  if (different('eventIdentity')) mismatches.push('wrong_event');
  for (const [field, check, code] of [['title', 160, 'wrong_title'], ['summary', 440, 'wrong_summary']]) {
    if (!different(field)) continue;
    const row = output[field];
    if (!catalog || !row || Object.keys(row).length !== 2 || typeof row.ru !== 'string' || typeof row.en !== 'string'
      || row.ru !== row.ru.trim() || row.en !== row.en.trim() || row.ru.length > check || row.en.length > check
      || !/\p{Script=Cyrillic}/u.test(row.ru) || !/\bPaper Moon\b/u.test(row.ru) || !/\bPaper Moon\b/u.test(row.en)) mismatches.push(code);
  }
  if (different('literaryEvidenceId') || different('facts')) mismatches.push('wrong_evidence');
  if (catalog) {
    try { await decodeLiteralEvidenceDraft(output, catalog, text); }
    catch { mismatches.push('invalid_proof'); }
  }
  return mismatches;
}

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

async function checkProbe(binding, probe) {
  const { phase, model, input } = probe;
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
    const mismatches = await draftMismatch(output, probe);
    return mismatches.length ? { ...checked, status: 'fixture_unconfirmed', mismatches } : { ...checked, status: 'confirmed' };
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
    for (const probe of await makeProbes()) outcomes.push(await checkProbe(env.AI, probe));
    return Response.json({ transport: 'native-ai-remote-binding', calls: outcomes.length, outcomes,
      published: false, publicationBindings: 0, oauthFallback: false });
  } };
}

export default createAiCapabilityProbeWorker();
