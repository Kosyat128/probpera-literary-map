import { DAILY_NEWS_DRAFT_FORMATS, runDailyNewsAutomation } from '../lib/literary-news-daily-automation.mjs';
import { DAILY_NEWS_MODELS, dailyNewsDigest, validateDailyApprovedPayload, validateDailyNewsRecord } from '../lib/literary-news-daily-profile.mjs';
import { createPreparationBindingAi } from '../lib/literary-news-preparation-binding-ai.mjs';
import { validateDailyDraftEvidenceProof } from '../lib/literary-news-draft-proof.mjs';
import { DAILY_NEWS_DRAFT_DETAIL_REASONS } from '../lib/literary-news-draft-diagnostics.mjs';
import { NATIVE_AI_PROBE_URL, nativeAiProbeReport } from '../lib/literary-news-native-ai-probe-fixture.mjs';

export const AI_CAPABILITY_PROBE_MODELS = Object.freeze(['draft', 'review'].map(phase => Object.freeze({ phase, model: DAILY_NEWS_MODELS[phase] })));
export const AI_CANARY_STATUSES = Object.freeze(['accepted', 'held', 'provider_failed', 'proof_unconfirmed']);
export const AI_CANARY_DETAILS = Object.freeze([...DAILY_NEWS_DRAFT_DETAIL_REASONS, 'ai_response_incomplete',
  'ai_response_json_invalid', 'ai_request_timeout', 'ai_quota_exceeded', 'ai_http_400', 'ai_http_403',
  'ai_http_429', 'ai_http_500', 'daily_model_held', 'daily_independent_review_rejected', 'daily_draft_ungrounded']);
const current = new Date('2026-12-12T08:30:00Z');
const publishedAt = '2026-12-12T08:00:00Z';
const url = 'https://publisher.example/news/fictional-paper-moon-release';
const headline = 'Ink Lantern Press released the novel Paper Moon by Elin Vale';
const text = `${headline}. Paper Moon is a novel about an imaginary lighthouse. Ink Lantern Press says the novel was released on December 12, 2026.`;
const source = { id: 'fictional-positive-canary', name: 'Fictional Ink Lantern Press', url: 'https://publisher.example/news/',
  language: 'en', topics: ['releases'], linkPattern: /^\/news\/fictional-paper-moon-release$/u };

export async function makePositiveFixture() {
  return { current, sources: [source], intake: { details: [{ sourceId: source.id, source: { url }, evidence: {
    url, canonical: url, headline, text, accessedAt: current.toISOString(), httpStatus: 200,
    responseSha256: await dailyNewsDigest(text), publishedDates: [{ value: publishedAt, method: 'jsonld.datePublished' }],
  } }] } };
}

/** Use the actual editorial and inference paths, with no store, no publication and only one synthetic candidate. */
export async function runPositiveCanary(binding) {
  const calls = [];
  const base = { transport: 'native-ai-remote-binding', mode: 'production-path-positive-canary', fixture: 'synthetic',
    published: false, publicationBindings: 0, oauthFallback: false };
  const summarize = (status, detail = null, accepted = 0, providerStatus, providerCode) => ({ ...base,
    calls: calls.length, models: calls, status, detail, accepted, evidenceConfirmed: accepted === 1,
    ...(Number.isInteger(providerStatus) && providerStatus >= 100 && providerStatus <= 599 ? { providerStatus } : {}),
    ...(Number.isInteger(providerCode) && providerCode >= 1 && providerCode <= 10_000_000 ? { providerCode } : {}),
  });
  try {
    const draftFormat = DAILY_NEWS_DRAFT_FORMATS.jsonObject;
    const tracked = { run(model, input, options) {
      const expected = AI_CAPABILITY_PROBE_MODELS[calls.length];
      if (!expected || expected.model !== model) throw Error('ai_canary_unexpected_model');
      calls.push(model);
      return binding.run(model, input, options);
    } };
    const fixture = await makePositiveFixture();
    const result = await runDailyNewsAutomation({ ...fixture, maxAiCalls: 2, draftFormat,
      ai: createPreparationBindingAi(tracked, { draftFormat, timeoutMs: 40_000 }) });
    const { report, profile } = result;
    const rawDetail = report.held[0]?.detailReason ?? report.held[0]?.reason ?? report.stoppedReason;
    const detail = AI_CANARY_DETAILS.includes(rawDetail) ? rawDetail : null;
    if (report.stoppedReason) return summarize('provider_failed', detail, 0, report.providerHttpStatus, report.providerDiagnosticCode);
    if (report.newlyAccepted === 0 && profile.records.length === 0) return summarize('held', detail);
    if (calls.length !== 2 || report.aiCalls !== 2 || report.newlyAccepted !== 1 || profile.records.length !== 1
      || report.publicationConfirmed || report.deliveryConfirmed) return summarize('proof_unconfirmed');
    await validateDailyApprovedPayload(profile, current, { sources: fixture.sources });
    const record = profile.records[0];
    await validateDailyNewsRecord(record, current, { sources: fixture.sources });
    const proof = await validateDailyDraftEvidenceProof(record);
    if (!proof || record.source.url !== url || record.publishedAt !== publishedAt || record.category !== 'releases'
      || record.provenance.draftModel !== DAILY_NEWS_MODELS.draft || record.provenance.reviewModel !== DAILY_NEWS_MODELS.review
      || !record.provenance.reviewPassed || !record.provenance.sourceEvidence.quotes.length) return summarize('proof_unconfirmed');
    return summarize('accepted', null, 1);
  } catch { return summarize('proof_unconfirmed'); }
}

export function createNativeAiPositiveProbeWorker() {
  let consumed = false;
  return { async fetch(request, env) {
    if (request.method !== 'POST' || request.url !== NATIVE_AI_PROBE_URL) return new Response(null, { status: 404 });
    const reader = request.body?.getReader();
    if (reader) {
      try { if (!(await reader.read()).done) return new Response(null, { status: 404 }); }
      finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    if (consumed) return Response.json({ code: 'native_ai_probe_already_consumed', stage: 'configuration' }, { status: 409 });
    consumed = true;
    if (typeof env.AI?.run !== 'function')
      return Response.json({ code: 'daily_ai_binding_missing', stage: 'configuration' }, { status: 503 });
    const report = await runPositiveCanary(env.AI);
    if (report.status !== 'accepted') {
      const code = /^(?:ai_|daily_)[a-z0-9_]+$/u.test(report.detail ?? '')
        ? report.detail : 'native_ai_probe_fixture_unconfirmed';
      const stage = report.calls > 1 ? 'review' : report.calls === 1 ? 'draft' : 'configuration';
      return Response.json({ code, stage, ...(report.providerStatus ? { upstreamStatus: report.providerStatus } : {}),
        ...(report.providerCode ? { upstreamCode: report.providerCode } : {}) }, { status: 503 });
    }
    return Response.json({ ...nativeAiProbeReport(), acceptedSynthetic: true });
  } };
}

export default createNativeAiPositiveProbeWorker();
