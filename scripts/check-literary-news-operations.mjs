import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import configuration from '../data/news/social-destinations.json' with { type: 'json' };
import { verifyNativeNewsWorkers } from './verify-native-news-workers.mjs';
import { fetchPublishedAgenda, publicAgendaReadFailure } from './publish-literary-news.mjs';
import { createDailyNewsStorageClient, validateDailyLedger } from './lib/literary-news-daily-automation.mjs';
import { DAILY_NEWS_PROFILE_KEY, DAILY_NEWS_LEDGER_KEY, DAILY_NEWS_OWNER_KEY, DAILY_NEWS_WINDOW,
  DAILY_NEWS_LIMITS, dailyNewsDay, validateDailyApprovedPayload } from './lib/literary-news-daily-profile.mjs';
import { verifyPublishedNewsSnapshot } from './lib/literary-news-publication.mjs';
import { createNewsRuntimeStore, newsPostKey, newsSemanticRevision } from './lib/literary-news-social.mjs';
import { NEWS_DELIVERY_MAX_INTERVAL_SECONDS, inspectNewsDeliveryPacing, newsDeliveryPacingKey } from './lib/literary-news-pacing.mjs';
import { currentNativeNewsDueRows, selectNativeNewsAdmissionLanes, NATIVE_NEWS_RESERVE_MAX_ITEMS } from './lib/literary-news-native-admissions.mjs';
import { dailyInferenceBudgetGate } from './lib/literary-news-inference-budget.mjs';
import { utcInferenceBudgetStatus } from './lib/literary-news-utc-inference-budget.mjs';
import { checkedNewsAiDiagnostics } from './lib/literary-news-ai-provider-diagnostics.mjs';
import { DAILY_NEWS_DRAFT_DETAIL_REASONS, DAILY_NEWS_DRAFT_PROTOCOLS } from './lib/literary-news-draft-diagnostics.mjs';
import { trustedSupabaseOrigin } from './lib/trusted-server-url.mjs';
import { canonicalUrl, validTimestamp } from './lib/literary-news-reviewed.mjs';
import { createDeliverySupabaseFetch, checkedDeliveryDayStatus, checkedDeliveryDueRows, DELIVERY_WINDOW } from './workers/literary-news-delivery-worker.mjs';
import { PREPARATION_REPORT_KEY, PREPARATION_ATTEMPT_KEY } from './workers/literary-news-preparation-worker.mjs';

const MAX_AGE = 6 * 3600000;
const PREPARATION_ATTEMPT_MAX_AGE = 90 * 60000;
const PREPARATION_BUDGET_RETRY_GRACE = 45 * 60000;
const DELIVERY_OVERDUE_GRACE = 15 * 60000;
const NAMESPACE = 'f3ae59fd55ee4c0cac8ff1613db81680';
const fail = code => { throw Error(code); };
const safeCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 5000000 ? value : null;
const safeTime = value => validTimestamp(value) ? value : null;
const safeCode = value => typeof value === 'string'
  && /^(?:operations_|native_check_|daily_|ai_|provider_|runtime_)[a-z0-9_]+$/.test(value) ? value : 'operations_check_failed';
const disabledPreparationReason = value => value === 'ai_quota_exceeded' ? value : 'disabled_by_configuration';
const safeResumeTime = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && validTimestamp(value) && new Date(value).toISOString() === value ? value : null;
const READ_FAILURES = ['operations_public_feed_read_failed', 'operations_profile_read_failed', 'operations_ledger_read_failed',
  'operations_owner_read_failed', 'operations_preparation_report_read_failed', 'operations_destination_read_failed',
  'operations_day_metrics_read_failed', 'operations_due_queue_read_failed', 'operations_delivery_heartbeat_read_failed',
  'operations_day_history_read_failed', 'operations_preparation_attempt_read_failed',
  'operations_pacing_read_failed', 'operations_reserved_post_read_failed', 'operations_supply_read_failed'];
const HELD_REASONS = new Set(['daily_article_evidence_unavailable', 'daily_draft_ungrounded', 'daily_duplicate_topic',
  'daily_editorial_ukraine_topic', 'daily_editorial_politics_topic',
  'daily_existing_or_withdrawn', 'daily_independent_review_rejected', 'daily_model_held', 'daily_publication_date_conflict',
  'daily_publication_date_future', 'daily_publication_date_invalid', 'daily_publication_date_stale',
  'daily_publication_date_unknown', 'daily_source_not_approved', 'daily_review_cache_corrupt', 'daily_record_invalid',
  'daily_record_proof_invalid', 'daily_profile_capacity']);
const DEFERRED_BUDGET_REASONS = new Set(['ai_daily_budget_deferred', 'ai_daily_candidate_budget_deferred']);
const UTC_BUDGET_WAIT = 'ai_utc_budget_exhausted';
const EXHAUSTED_BUDGET_REASONS = new Set(['ai_daily_budget_exhausted', 'ai_daily_candidate_budget_exhausted']);
const DRAFT_DETAIL_REASONS = new Set(DAILY_NEWS_DRAFT_DETAIL_REASONS);
const DRAFT_PROTOCOLS = new Set(DAILY_NEWS_DRAFT_PROTOCOLS);
const AI_DRAFT_HELD_REASONS = new Set(['daily_draft_ungrounded', 'daily_model_held',
  'daily_independent_review_rejected', 'daily_duplicate_topic']);
const safeDraftProtocol = value => value === undefined ? 'legacy' : DRAFT_PROTOCOLS.has(value) ? value : 'unspecified';

function heldReasonCounts(rows) {
  if (!Array.isArray(rows) || rows.length > 5000) return null;
  const counts = {};
  for (const row of rows) {
    const reason = HELD_REASONS.has(row?.reason) ? row.reason : 'other';
    counts[reason] = (counts[reason] || 0) + 1;
  }
  return counts;
}

function draftDiagnostics(rows, { cache = false } = {}) {
  if (!Array.isArray(rows) || rows.length > 5000) return null;
  const ungroundedDetailCounts = {}, protocolCounts = {};
  for (const row of rows) {
    if (row?.reason === 'daily_draft_ungrounded') {
      const detail = DRAFT_DETAIL_REASONS.has(row.detailReason) ? row.detailReason : 'unspecified';
      ungroundedDetailCounts[detail] = (ungroundedDetailCounts[detail] || 0) + 1;
    }
    // Source/date preflight holds did not invoke the draft model. Only actual
    // AI-origin holds, explicitly versioned rows and validated cache entries
    // can establish a protocol count; missing legacy details remain unknown.
    if (cache || AI_DRAFT_HELD_REASONS.has(row?.reason) || row?.protocolVersion !== undefined) {
      const protocol = safeDraftProtocol(row?.protocolVersion);
      protocolCounts[protocol] = (protocolCounts[protocol] || 0) + 1;
    }
  }
  return { ungroundedDetailCounts, protocolCounts };
}

function reviewCacheCounts(rows, day) {
  const today = rows.filter(row => dailyNewsDay(new Date(row.checkedAt)) === day);
  const statuses = entries => Object.fromEntries(['draft', 'rejected', 'accepted']
    .map(status => [status, entries.filter(row => row.status === status).length]));
  const urls = entries => new Set(entries.map(row => canonicalUrl(row.sourceUrl).href)).size;
  const reasons = entries => heldReasonCounts(entries.filter(row => row.reason !== undefined));
  return { entries: rows.length, capacity: DAILY_NEWS_LIMITS.cacheEntries, statusCounts: statuses(rows),
    reasonCounts: reasons(rows), checkedTodayCount: today.length, checkedTodayStatusCounts: statuses(today),
    checkedTodayReasonCounts: reasons(today), distinctSourceUrlCount: urls(rows), repeatedUrlCount: rows.length - urls(rows),
    checkedTodayDistinctSourceUrlCount: urls(today), checkedTodayRepeatedUrlCount: today.length - urls(today),
    draftDiagnostics: draftDiagnostics(rows, { cache: true }), checkedTodayDraftDiagnostics: draftDiagnostics(today, { cache: true }) };
}

const sameBudgetGate = (actual, expected) => actual && ['allowed', 'reason', 'nextEligibleAt',
  'releasedDraftRequests', 'releasedCalls'].every(key => actual[key] === expected[key]);

function inferenceBudgetCounts(day, row, current) {
  const reservedCalls = row?.reservedCalls ?? 0, draftRequests = row?.draftRequests ?? 0;
  const draft = dailyInferenceBudgetGate({ day, phase: 'draft', current, reservedCalls, draftRequests });
  const review = dailyInferenceBudgetGate({ day, phase: 'review', current, reservedCalls, draftRequests });
  const eligibility = ({ allowed, reason, nextEligibleAt }) => ({ allowed, reason, nextEligibleAt });
  return { day, reservedCalls, draftRequests,
    releasedBudget: { aiCalls: draft.releasedCalls, draftRequests: draft.releasedDraftRequests },
    nextEligibility: { draft: eligibility(draft), review: eligibility(review) } };
}

function checkedPreparationAttempt(value, current) {
  const statuses = ['disabled', 'outside_admission_window', 'provider_quota_cooldown', 'busy', 'degraded',
    'provider_degraded', 'budget_deferred', 'supply_degraded', 'target_met'];
  if (value?.schemaVersion !== 1 || !safeTime(value.startedAt) || !safeTime(value.finishedAt)
    || Date.parse(value.startedAt) > Date.parse(value.finishedAt) || Date.parse(value.finishedAt) > current.getTime()
    || !statuses.includes(value.status) || typeof value.publicationConfirmed !== 'boolean'
    || value.reason !== null && typeof value.reason !== 'string'
    || value.retryAfterAt !== null && !safeTime(value.retryAfterAt)) fail('operations_preparation_attempt_invalid');
  const reasons = ['ai_quota_exceeded', 'ai_http_429', 'ai_request_budget_exhausted', 'ai_daily_budget_exhausted',
    'ai_daily_candidate_budget_exhausted', ...DEFERRED_BUDGET_REASONS, UTC_BUDGET_WAIT, 'provider_cooldown', 'ai_request_unavailable', 'ai_response_incomplete',
    'ai_response_json_invalid', 'ai_request_timeout', 'ai_request_aborted', 'ai_execution_deadline',
    'daily_checkpoint_unconfirmed', 'daily_provider_unavailable', 'daily_preparation_unavailable'];
  const reason = value.reason === null ? null : reasons.includes(value.reason) || /^ai_http_[45]\d{2}$/u.test(value.reason)
    ? value.reason : 'operations_check_failed';
  return { startedAt: value.startedAt, finishedAt: value.finishedAt, status: value.status, reason,
    publicationConfirmed: value.publicationConfirmed, retryAfterAt: value.retryAfterAt };
}

/** Retry transport failures only on the monitor's fixed read routes. Never retry writes or invalid data. */
export function createNewsOperationsRuntimeReadFetch(origin, fetchImpl = fetch,
  { sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)) } = {}) {
  const boundedFetch = createDeliverySupabaseFetch(origin, fetchImpl);
  return async (input, options = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const method = (options.method || input?.method || 'GET').toUpperCase();
    const readonly = url.origin === origin && (method === 'GET' && url.pathname === '/rest/v1/admin_audit_log'
      || method === 'POST' && ['/rest/v1/rpc/literary_news_delivery_day_status',
      '/rest/v1/rpc/read_due_literary_news_runtime_posts', '/rest/v1/rpc/literary_news_operations_supply'].includes(url.pathname));
    for (let attempt = 0; ; attempt++) {
      let response;
      try { response = await boundedFetch(input, options); }
      catch (error) {
        if (!readonly || attempt >= 2 || options.signal?.aborted
          || !(error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error?.name))) throw error;
        await sleep(250 * 2 ** attempt); continue;
      }
      if (!readonly || attempt >= 2 || options.signal?.aborted || ![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
      const retryAfter = response.headers.get('retry-after');
      const retryDelay = retryAfter === null ? 0 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Infinity;
      // A longer server cooldown belongs to the next scheduled check, not an unbounded retry loop.
      if (retryDelay > 2000) return response;
      await response.body?.cancel().catch(() => {});
      await sleep(Math.max(250 * 2 ** attempt, retryDelay));
    }
  };
}

// Only an explicit configuration flag may remove preparation checks. Missing configuration stays strict.
function preparationConfiguration(env) {
  const value = env.LITERARY_NEWS_NATIVE_PREPARATION_ENABLED;
  if (value !== undefined && value !== '' && value !== 'true' && value !== 'false') fail('operations_configuration_invalid');
  const autoResume = env.LITERARY_NEWS_NATIVE_PREPARATION_AUTO_RESUME;
  if (autoResume !== undefined && autoResume !== '' && autoResume !== 'true' && autoResume !== 'false') fail('operations_configuration_invalid');
  const enabled = value !== 'false';
  return { preparationEnabled: enabled, autoResumeEnabled: autoResume === 'true',
    resumeScheduledAt: autoResume === 'true' ? safeResumeTime(env.LITERARY_NEWS_NATIVE_PREPARATION_RESUME_AFTER) : null,
    preparationBlockReason: enabled ? null : disabledPreparationReason(env.LITERARY_NEWS_NATIVE_PREPARATION_BLOCK_REASON) };
}

/** Count only elapsed publication hours, including across the nightly gap. Bounded to nine days. */
export function newsDeliveryCheckpointAge(checkpoint, current) {
  const beginning = Math.max(Date.parse(checkpoint), Date.parse(DELIVERY_WINDOW.start) + 8 * 3600000);
  if (!Number.isFinite(beginning) || !Number.isFinite(current.getTime())) return Infinity;
  if (current - beginning > 8 * 86400000) return MAX_AGE + 1;
  let age = 0, opening = Date.parse(dailyNewsDay(new Date(beginning)) + 'T08:00:00+03:00');
  for (let index = 0; index < 9 && opening < current.getTime(); index++, opening += 86400000)
    age += Math.max(0, Math.min(current.getTime(), opening + 15 * 3600000) - Math.max(beginning, opening));
  return age;
}

/** Supply lookup inputs come from the original complete public proof, never
 * from a partial feed or an unverified queue record. Only exact keys, hashes
 * and publication dates cross the service-only read boundary. */
async function newsOperationsSupplyLanes(feed, destination, current) {
  await verifyPublishedNewsSnapshot(feed);
  if (feed.timeZone !== DAILY_NEWS_WINDOW.timeZone || feed.fallbackCapturedAt
    || !safeTime(feed.generatedAt) || Math.abs(current - Date.parse(feed.generatedAt)) > 300000)
    fail('operations_public_feed_invalid');
  const byId = new Map(feed.items.map(item => [item.id, item]));
  const { primary, reserve } = selectNativeNewsAdmissionLanes(feed, current);
  const payloads = ids => Promise.all(ids.map(async id => {
    const item = byId.get(id);
    return { key: newsPostKey(id, { ...destination, mode: 'on' }), textRevision: await newsSemanticRevision(item),
      temporal: { kind: item.kind, eventDate: item.eventDate, publishedAt: item.publishedAt, verifiedAt: item.verifiedAt } };
  }));
  const [primaryCandidates, reserveCandidates] = await Promise.all([payloads(primary), payloads(reserve)]);
  return { primary: primaryCandidates, reserve: reserveCandidates };
}

export async function newsOperationsSupplyCandidates(feed, destination, current) {
  return (await newsOperationsSupplyLanes(feed, destination, current)).primary;
}

function checkedSupply(value, candidateCount, current) {
  if (value?.schemaVersion !== 1 || !safeTime(value.checkedAt) || Date.parse(value.checkedAt) !== current.getTime()
    || !Number.isSafeInteger(candidateCount) || candidateCount < 0 || candidateCount > 24 || value.candidateCount !== candidateCount
    || ['readyNow', 'readyByClose', 'ambiguous', 'acknowledged', 'inflight', 'missing', 'stale']
      .some(key => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > candidateCount)
    || value.readyNow > value.readyByClose || value.readyByClose + value.acknowledged > candidateCount
    || value.ambiguousFingerprint !== null && !/^[a-f0-9]{32}$/.test(value.ambiguousFingerprint || '')
    || Boolean(value.ambiguous) !== Boolean(value.ambiguousFingerprint)) fail('operations_supply_invalid');
  return Object.fromEntries(['candidateCount', 'readyNow', 'readyByClose', 'ambiguous', 'acknowledged', 'inflight', 'missing', 'stale',
    'ambiguousFingerprint'].map(key => [key, value[key]]));
}

function combineSupply(main, reserve) {
  if (!reserve) return main;
  const counts = Object.fromEntries(['candidateCount', 'readyNow', 'readyByClose', 'ambiguous', 'acknowledged', 'inflight', 'missing', 'stale']
    .map(key => [key, main[key] + reserve[key]]));
  const fingerprints = [main.ambiguousFingerprint, reserve.ambiguousFingerprint].filter(Boolean);
  counts.ambiguousFingerprint = fingerprints.length < 2 ? fingerprints[0] ?? null
    : createHash('sha256').update(fingerprints.join(':')).digest('hex').slice(0, 32);
  return counts;
}

const postReference = job => createHash('sha256').update(job.key + ':' + (job.desiredRevision || '')).digest('hex').slice(0, 24);

/** Fixed annotations make an editorial reserve warning visible in a green
 * workflow. No remote content or caller-provided text becomes a command. */
export function newsOperationsWorkflowWarnings(report, env = process.env) {
  if (env.GITHUB_ACTIONS !== 'true' || !Array.isArray(report?.warnings)) return [];
  return report.warnings.includes('operations_delivery_reserve_shortfall') ? [
    '::warning title=Literary news reserve::operations_delivery_reserve_shortfall: The current verified reserve is smaller than the remaining permitted minimum slots. Later preparation may replenish it.',
  ] : [];
}

/** Only two fixed private diagnostic keys. This adapter cannot write or retrieve arbitrary KV content. */
export function createNewsOperationsReportReader({ accountId, apiToken, fetchImpl = fetch, kind = 'report' }) {
  if (typeof accountId !== 'string' || !/^[a-f0-9]{32}$/i.test(accountId)
    || typeof apiToken !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(apiToken)) fail('operations_credentials_missing');
  if (!['report', 'attempt'].includes(kind)) fail('operations_endpoint_rejected');
  return async () => {
    const expectedPath = '/client/v4/accounts/' + accountId + '/storage/kv/namespaces/' + NAMESPACE
      + '/values/' + encodeURIComponent(kind === 'report' ? PREPARATION_REPORT_KEY : PREPARATION_ATTEMPT_KEY), target = new URL('https://api.cloudflare.com');
    target.pathname = expectedPath;
    if (target.origin !== 'https://api.cloudflare.com' || target.protocol !== 'https:' || target.username || target.password
      || target.search || target.hash || target.pathname !== expectedPath) fail('operations_endpoint_rejected');
    const response = await fetchImpl(target.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + apiToken, Accept: 'application/json' } });
    if ((!response.ok && response.status !== 404) || !response.body) { await response.body?.cancel().catch(() => {}); fail('operations_report_unavailable'); }
    if (Number(response.headers.get('content-length')) > 65536) { await response.body.cancel(); fail('operations_report_too_large'); }
    const reader = response.body.getReader(), chunks = []; let size = 0;
    try {
      while (true) { const { value, done } = await reader.read(); if (done) break;
        size += value.byteLength; if (size > 65536) fail('operations_report_too_large'); chunks.push(Buffer.from(value)); }
      let parsed; try { parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch { fail('operations_report_invalid'); }
      if (response.status === 404) {
        if (parsed?.errors?.some(error => error.code === 10009)) return null;
        fail('operations_report_missing_unconfirmed');
      }
      return parsed;
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  };
}

/** Raw sources, article bodies, credentials, model text and remote identifiers never enter this projection. */
export async function summarizeNewsOperations({ feed, profile, ledger, owner, preparationReport, workers, control,
  dayStatus, recentDayStatuses = [], dueRows, deliveryHeartbeat, destination, current = new Date(), expectedHead = null,
  preparationEnabled = true, preparationBlockReason = null, autoResumeEnabled = false, resumeScheduledAt = null,
  preparationAttempt = null, pacingRow = null, reservedPost = null, supply = null, supplyCandidateCount = null, readFailures = [],
  publicReadFailure = null, reserveSupply = null, reserveCandidateCount = null }) {
  if (!Number.isFinite(current.getTime())) fail('operations_clock_invalid');
  if (typeof preparationEnabled !== 'boolean' || typeof autoResumeEnabled !== 'boolean') fail('operations_configuration_invalid');
  const failures = READ_FAILURES.filter(code => Array.isArray(readFailures) && readFailures.includes(code));
  const unavailable = {
    operations_public_feed_invalid: 'operations_public_feed_read_failed', operations_public_release_mismatch: 'operations_public_feed_read_failed',
    operations_profile_missing_or_invalid: 'operations_profile_read_failed', operations_checkpoint_missing_or_invalid: 'operations_ledger_read_failed',
    operations_native_owner_not_enabled: 'operations_owner_read_failed', operations_preparation_checkpoint_missing: 'operations_preparation_report_read_failed',
    operations_destination_not_enabled: 'operations_destination_read_failed', operations_day_metrics_invalid: 'operations_day_metrics_read_failed',
    operations_due_queue_invalid: 'operations_due_queue_read_failed', operations_delivery_checkpoint_missing: 'operations_delivery_heartbeat_read_failed',
    operations_pacing_invalid: 'operations_pacing_read_failed', operations_reserved_post_missing: 'operations_reserved_post_read_failed',
    operations_supply_invalid: 'operations_supply_read_failed' };
  const add = code => { if (!failures.includes(code) && !failures.includes(unavailable[code])) failures.push(code); };
  const day = dailyNewsDay(current);
  const inDeliveryWindow = current.getTime() >= Date.parse(DELIVERY_WINDOW.start);
  const preparationExpired = day >= DAILY_NEWS_WINDOW.endExclusive;
  const inPreparationWindow = day >= DAILY_NEWS_WINDOW.start && !preparationExpired;
  const observePreparation = preparationEnabled && !preparationExpired;
  // Keep the existing explicit delivery-only mode during the AI window. The
  // permanent reserve owns ongoing supply after that window closes.
  const observeSupply = preparationEnabled || preparationExpired;
  const mode = preparationEnabled ? 'enabled' : 'delivery-only';
  if (workers?.readonly !== true || workers.expected !== mode || workers.workers?.length !== 2
    || !workers.workers.some(row => row.flags?.NEWS_AUTOMATION_ENABLED === String(preparationEnabled)
      && (preparationEnabled || row.flags?.NEWS_AUTOMATION_BOOTSTRAP === 'false' && row.flags?.NEWS_AUTOMATION_WRITER === 'native'))
    || !workers.workers.some(row => row.flags?.NEWS_DELIVERY_ENABLED === 'true')) add('operations_workers_not_enabled');
  let publicValid = false, profileValid = false, ledgerValid = false;
  try { await verifyPublishedNewsSnapshot(feed); publicValid = true; } catch { add('operations_public_feed_invalid'); }
  if (publicValid && (feed.timeZone !== DAILY_NEWS_WINDOW.timeZone
    || !safeTime(feed.generatedAt) || Math.abs(current - Date.parse(feed.generatedAt)) > 300000)) add('operations_public_feed_stale');
  if (expectedHead !== null && (!/^[a-f0-9]{40}$/.test(expectedHead) || feed?.snapshot?.release !== expectedHead)) add('operations_public_release_mismatch');
  if (observePreparation) {
    try { if (!profile) throw Error(); await validateDailyApprovedPayload(profile, current); profileValid = true; }
    catch { add('operations_profile_missing_or_invalid'); }
    try { if (!ledger) throw Error(); await validateDailyLedger(ledger, current); ledgerValid = true; }
    catch { add('operations_checkpoint_missing_or_invalid'); }
    if (owner?.schemaVersion !== 1 || owner.owner !== 'native' || owner.nativeEnabled !== true || owner.drained !== false)
      add('operations_native_owner_not_enabled');
  }
  const preparationAt = observePreparation ? safeTime(preparationReport?.checkedAt) : null, deliveryAt = safeTime(deliveryHeartbeat?.finishedAt);
  let attempt = null;
  if (observePreparation && preparationAttempt !== null) {
    try { attempt = checkedPreparationAttempt(preparationAttempt, current); }
    catch { add('operations_preparation_attempt_invalid'); }
  }
  // Diagnostics cannot establish health, extend a cooldown or survive a later
  // successful attempt. Only the matching fresh completed attempt can confirm
  // a new report; old deployments without attempt records retain compatibility.
  const diagnosticReportCurrent = observePreparation && preparationReport?.schemaVersion === 1
    && preparationReport.status === 'provider_degraded' && preparationAt
    && Date.parse(preparationAt) <= current.getTime() && current - Date.parse(preparationAt) <= PREPARATION_ATTEMPT_MAX_AGE
    && typeof preparationReport.stoppedReason === 'string' && safeCode(preparationReport.stoppedReason) !== 'operations_check_failed'
    && !failures.some(code => ['operations_preparation_report_read_failed', 'operations_preparation_attempt_read_failed',
      'operations_preparation_attempt_invalid'].includes(code))
    && (preparationAttempt === null || attempt?.status === 'provider_degraded'
      && attempt.reason === preparationReport.stoppedReason
      && Date.parse(attempt.startedAt) <= Date.parse(preparationAt) && Date.parse(preparationAt) <= Date.parse(attempt.finishedAt));
  const providerDiagnostics = diagnosticReportCurrent ? checkedNewsAiDiagnostics(preparationReport) : {};
  const nextUtcDay = attempt ? new Date(Date.parse(new Date(attempt.finishedAt).toISOString().slice(0, 10) + 'T00:00:00Z') + 86400000).toISOString() : null;
  const quotaRetryAt = attempt?.reason === 'ai_quota_exceeded'
    && ['provider_quota_cooldown', 'provider_degraded'].includes(attempt.status)
    ? attempt.retryAfterAt || (attempt.status === 'provider_degraded' ? nextUtcDay : null) : null;
  const quotaCooldown = Boolean(attempt && quotaRetryAt === nextUtcDay && Date.parse(quotaRetryAt) > current.getTime()
    && current - Date.parse(attempt.finishedAt) < MAX_AGE);
  // Budget stops are editorial pacing only when the independently read ledger,
  // confirmed report and fresh completed attempt prove the same reservation.
  // Recompute both the historical gate and today's gate; caller-supplied labels
  // or retry times cannot hide quota, stale state or publication failures.
  const ledgerBudget = ledgerValid ? ledger.inferenceBudgets?.find(row => row.day === day) : null;
  const activeProviderStop = ledgerValid && ledger.providerStop && Date.parse(ledger.providerStop.retryAfterAt) > current.getTime()
    ? ledger.providerStop : null;
  const inferenceBudget = observePreparation && ledgerValid ? inferenceBudgetCounts(day, ledgerBudget, current) : null;
  const utcInferenceBudget = observePreparation && ledgerValid && ledger.utcInferenceBudgets !== undefined
    ? utcInferenceBudgetStatus(ledger, current) : null;
  const budgetProof = Boolean(observePreparation && profileValid && ledgerValid && ledgerBudget && !activeProviderStop
    && !failures.some(code => ['operations_profile_read_failed', 'operations_ledger_read_failed',
      'operations_preparation_report_read_failed', 'operations_preparation_attempt_read_failed'].includes(code))
    && preparationReport?.schemaVersion === 1 && preparationReport.publicationConfirmed === true && preparationAt
    && preparationReport.day === day && preparationReport.providerHttpStatus == null
    && safeCount(preparationReport.draftRequestsToday) === ledgerBudget.draftRequests
    && safeCount(preparationReport.reservedAiCallsToday) === ledgerBudget.reservedCalls
    && current - Date.parse(profile.generatedAt) <= MAX_AGE && current - Date.parse(ledger.updatedAt) <= MAX_AGE
    && current - Date.parse(preparationAt) <= MAX_AGE
    && attempt && attempt.reason === preparationReport.stoppedReason && attempt.publicationConfirmed === true
    && current - Date.parse(attempt.finishedAt) <= PREPARATION_ATTEMPT_MAX_AGE
    && Date.parse(preparationAt) >= Date.parse(attempt.startedAt) && Date.parse(preparationAt) <= Date.parse(attempt.finishedAt)
    && dailyNewsDay(new Date(preparationAt)) === day && dailyNewsDay(new Date(attempt.finishedAt)) === day);
  let budgetDeferred = false, budgetRetryAt = null;
  if (budgetProof) {
    const temporary = DEFERRED_BUDGET_REASONS.has(preparationReport.stoppedReason);
    const exhausted = EXHAUSTED_BUDGET_REASONS.has(preparationReport.stoppedReason);
    // Older hard-cap reports predate the optional gate projection. Their draft
    // phase remains independently provable; temporary deferrals require it.
    const phase = preparationReport.inferenceBudget?.phase ?? (exhausted ? 'draft' : null);
    if (['draft', 'review'].includes(phase)) {
      const atReport = dailyInferenceBudgetGate({ ...ledgerBudget, phase, current: new Date(preparationAt) });
      const atCheck = dailyInferenceBudgetGate({ ...ledgerBudget, phase, current });
      const gateConfirmed = (preparationReport.inferenceBudget == null && exhausted)
        || sameBudgetGate(preparationReport.inferenceBudget, atReport);
      const stopConfirmed = gateConfirmed && !atReport.allowed && atReport.reason === preparationReport.stoppedReason;
      const retryAt = Date.parse(atReport.nextEligibleAt);
      // Preparation runs every half-hour. A newly released reservation remains
      // a normal budget wait until the next scheduled run has had time to finish.
      const retryPending = current.getTime() < retryAt
        ? !atCheck.allowed && DEFERRED_BUDGET_REASONS.has(atCheck.reason) && atReport.nextEligibleAt === atCheck.nextEligibleAt
        : atCheck.allowed && current.getTime() <= retryAt + PREPARATION_BUDGET_RETRY_GRACE;
      const temporaryConfirmed = temporary && stopConfirmed && preparationReport.status === 'budget_deferred'
        && attempt.status === 'budget_deferred' && retryAt > Date.parse(preparationAt) && retryPending
        && preparationReport.retryAfterAt === atReport.nextEligibleAt && attempt.retryAfterAt === atReport.nextEligibleAt;
      const exhaustedConfirmed = exhausted && stopConfirmed && preparationReport.status === 'provider_degraded'
        && attempt.status === 'provider_degraded' && attempt.retryAfterAt === null
        && preparationReport.retryAfterAt == null && !atCheck.allowed && atCheck.reason === atReport.reason
        && atReport.nextEligibleAt === null && atCheck.nextEligibleAt === null;
      budgetDeferred = Boolean(temporaryConfirmed || exhaustedConfirmed);
      if (temporaryConfirmed) budgetRetryAt = atReport.nextEligibleAt;
    }
    if (preparationReport.stoppedReason === UTC_BUDGET_WAIT && utcInferenceBudget) {
      const atReport = utcInferenceBudgetStatus(ledger, new Date(preparationAt));
      const retry = atReport.nextEligibleAt;
      const reported = preparationReport.utcInferenceBudget;
      const sameReservation = reported?.day === atReport.day && reported.reservedCalls === atReport.reservedCalls
        && reported.maximum === atReport.maximum && reported.remainingCalls === 0 && reported.nextEligibleAt === retry;
      if (retry && atReport.remainingCalls === 0 && sameReservation && preparationReport.utcBudgetObservedAt === preparationAt
        && preparationReport.status === 'budget_deferred'
        && attempt.status === 'budget_deferred' && preparationReport.retryAfterAt === retry && attempt.retryAfterAt === retry
        && current.getTime() <= Date.parse(retry) + PREPARATION_BUDGET_RETRY_GRACE) {
        budgetDeferred = true;
        budgetRetryAt = retry;
      }
    }
  }
  const claimedBudgetDeferral = preparationReport?.status === 'budget_deferred' || attempt?.status === 'budget_deferred'
    || DEFERRED_BUDGET_REASONS.has(preparationReport?.stoppedReason) || DEFERRED_BUDGET_REASONS.has(attempt?.reason)
    || preparationReport?.stoppedReason === UTC_BUDGET_WAIT || attempt?.reason === UTC_BUDGET_WAIT;
  const requestBudgetStop = preparationReport?.stoppedReason === 'ai_request_budget_exhausted'
    && attempt?.reason === 'ai_request_budget_exhausted' && attempt.publicationConfirmed === true
    && preparationReport.publicationConfirmed === true;
  if (observePreparation && (!preparationAt || preparationReport?.schemaVersion !== 1 || preparationReport.publicationConfirmed !== true))
    add('operations_preparation_checkpoint_missing');
  if (inPreparationWindow) {
    if (attempt && current - Date.parse(attempt.finishedAt) > PREPARATION_ATTEMPT_MAX_AGE) add('operations_preparation_attempt_stale');
    if (quotaRetryAt && Date.parse(quotaRetryAt) <= current.getTime()) add('operations_preparation_retry_overdue');
    if ((DEFERRED_BUDGET_REASONS.has(attempt?.reason) || attempt?.reason === UTC_BUDGET_WAIT) && attempt.retryAfterAt
      && Date.parse(attempt.retryAfterAt) + PREPARATION_BUDGET_RETRY_GRACE < current.getTime()) add('operations_preparation_retry_overdue');
    if (preparationAt && (Date.parse(preparationAt) > current.getTime() || !quotaCooldown && current - Date.parse(preparationAt) > MAX_AGE))
      add('operations_preparation_stale');
    if (profileValid && !quotaCooldown && current - Date.parse(profile.generatedAt) > MAX_AGE) add('operations_profile_stale');
    if (ledgerValid && !quotaCooldown && current - Date.parse(ledger.updatedAt) > MAX_AGE) add('operations_ledger_stale');
    if (quotaCooldown || activeProviderStop || attempt?.status === 'degraded'
      || !budgetDeferred && ((attempt?.status === 'provider_degraded' && !requestBudgetStop) || claimedBudgetDeferral
        || preparationEnabled && preparationReport?.stoppedReason && preparationReport.stoppedReason !== 'ai_request_budget_exhausted'))
      add('operations_preparation_degraded');
  }
  if (inDeliveryWindow) {
    if (control?.mode !== 'on' || control.paused !== false || control.historyReconciled !== true) add('operations_destination_not_enabled');
    const firstDelivery = Date.parse(DELIVERY_WINDOW.start) + 8 * 3600000;
    if (current.getTime() >= firstDelivery) {
      if (!deliveryAt) add('operations_delivery_checkpoint_missing');
      else if (Date.parse(deliveryAt) > current.getTime() || newsDeliveryCheckpointAge(deliveryAt, current) > MAX_AGE)
        add('operations_delivery_stale');
    }
    if (deliveryHeartbeat?.status === 'blocked') add('operations_delivery_blocked');
  }
  let deliveryDay = null, due = [], dueValid = false;
  try { deliveryDay = checkedDeliveryDayStatus(dayStatus, current); } catch { add('operations_day_metrics_invalid'); }
  try { due = checkedDeliveryDueRows(dueRows, destination, current); dueValid = true; } catch { add('operations_due_queue_invalid'); }
  let pacing = null, supplyCounts = null, secondaryReserveCounts = null;
  if (pacingRow !== null) {
    pacing = inspectNewsDeliveryPacing({ row: pacingRow, destination, current, receipt: reservedPost, control });
    if (!pacing.valid) add('operations_pacing_invalid');
    if (pacingRow?.state && !reservedPost) add('operations_reserved_post_missing');
  }
  if (supplyCandidateCount !== null) {
    try {
      const mainSupply = checkedSupply(supply, supplyCandidateCount, current);
      if (reserveCandidateCount !== null) {
        if (reserveCandidateCount > NATIVE_NEWS_RESERVE_MAX_ITEMS) fail('operations_supply_invalid');
        secondaryReserveCounts = checkedSupply(reserveSupply, reserveCandidateCount, current);
      }
      supplyCounts = combineSupply(mainSupply, secondaryReserveCounts);
    }
    catch { add('operations_supply_invalid'); }
  }
  const perDay = new Map(), records = profileValid ? profile.records : [];
  for (const record of records) { const acceptedDay = dailyNewsDay(new Date(record.provenance.firstAcceptedAt));
    perDay.set(acceptedDay, (perDay.get(acceptedDay) || 0) + 1); }
  const since = dailyNewsDay(new Date(current.getTime() - 6 * 86400000));
  const previousDay = dailyNewsDay(new Date(current.getTime() - 86400000));
  let previousDayEntries = 0, previousDayStatus = null;
  const deliveries = new Map(); if (deliveryDay) deliveries.set(day, deliveryDay);
  if (!Array.isArray(recentDayStatuses) || recentDayStatuses.length > 6) add('operations_day_history_invalid');
  else for (const entry of recentDayStatuses) {
    const at = validTimestamp(entry?.at) ? new Date(entry.at) : null;
    const isPreviousDay = at && dailyNewsDay(at) === previousDay;
    if (isPreviousDay) previousDayEntries++;
    if (entry?.readFailed === true && failures.includes('operations_day_history_read_failed')) continue;
    try {
      if (!at) throw Error();
      const historicalDay = checkedDeliveryDayStatus(entry.status, at);
      if (historicalDay.editorialDay < since || historicalDay.editorialDay >= day || deliveries.has(historicalDay.editorialDay)) throw Error();
      deliveries.set(historicalDay.editorialDay, historicalDay);
      if (isPreviousDay && entry.readFailed !== true) previousDayStatus = historicalDay;
    } catch { add('operations_day_history_invalid'); }
  }
  const admittedToday = observePreparation ? perDay.get(day) || 0 : null, publicIds = new Set(publicValid ? feed.items.map(row => row.id) : []);
  const withdrawnIds = new Set(publicValid ? feed.withdrawals.map(row => row.id) : []);
  if (publicValid && records.some(record => !publicIds.has(record.id) && !withdrawnIds.has(record.id))) add('operations_public_profile_incomplete');
  const sourceStatuses = { ok: 0, error: 0, pending: 0 }, sourceFailures = {};
  if (publicValid) for (const source of feed.sources) {
    if (Object.hasOwn(sourceStatuses, source.status)) sourceStatuses[source.status]++;
    if (source.status === 'error') { const code = /^(?:http_[1-5][0-9]{2}|source_disabled|redirect_not_allowed|unexpected_response_origin|response_too_large|unsupported_content_type|empty_response|no_article_links|unexpected_feed_format|request_timeout|request_aborted|fetch_failed)$/.test(source.error)
      ? source.error : 'source_error'; sourceFailures[code] = (sourceFailures[code] || 0) + 1; }
  }
  const sourceCounts = observePreparation ? preparationReport?.native?.sourceCounts : null, sourceIntake = {};
  for (const key of ['approvedActiveSources', 'checkedSources', 'totalFinds', 'unreviewedRecentOrUndated', 'verifiedDetails'])
    sourceIntake[key] = safeCount(sourceCounts?.[key]);
  const preparationCounts = {};
  for (const key of ['newlyAccepted', 'totalSourceDetails', 'aiCalls', 'reservedAiCallsToday', 'draftRequestsToday', 'heldCount'])
    preparationCounts[key] = observePreparation ? safeCount(preparationReport?.[key]) : null;
  for (const key of ['maximumCandidateAttempts', 'maximumAiCalls'])
    preparationCounts[key] = observePreparation ? safeCount(preparationReport?.native?.[key]) : null;
  const deterministicHeld = observePreparation ? preparationReport?.native?.deterministicHeld : null;
  preparationCounts.deterministicHeldCount = Array.isArray(deterministicHeld) && deterministicHeld.length <= 5000 ? deterministicHeld.length : null;
  // An empty due page cannot prove an empty pending queue. Alert only on the
  // independently observed daily delivery gap, with one full interval of grace.
  const deliveryOpening = Date.parse(day + 'T08:00:00+03:00'), deliveryClosing = Date.parse(day + 'T23:00:00+03:00');
  let heartbeatDay = null;
  try { heartbeatDay = checkedDeliveryDayStatus(deliveryHeartbeat?.dayStatus, current); } catch { /* Older/incomplete heartbeats cannot establish a cadence alert. */ }
  const cadenceChecked = Boolean(observeSupply && inDeliveryWindow && failures.length === 0 && deliveryDay && dueValid && due.length === 0
    && current.getTime() >= deliveryOpening + 4 * 3600000 && current.getTime() < deliveryClosing
    && (preparationExpired || preparationAt && dailyNewsDay(new Date(preparationAt)) === day)
    && deliveryAt && current - Date.parse(deliveryAt) <= 15 * 60000
    && deliveryHeartbeat.status === 'daily_target_deficit' && deliveryHeartbeat.phase === 'heartbeat'
    && deliveryHeartbeat.heartbeatRecorded === true && deliveryHeartbeat.budgetStopped === false
    && deliveryHeartbeat.eligibleJobs === 0 && deliveryHeartbeat.selectedJobs === 0 && deliveryHeartbeat.attemptedJobs === 0
    && deliveryHeartbeat.deliveredThisRun === 0 && deliveryHeartbeat.providerWriteAttempts === 0 && deliveryHeartbeat.ambiguousThisRun === 0
    && safeCount(deliveryHeartbeat.inspectedJobs) !== null && deliveryHeartbeat.inspectedJobs <= 20
    && heartbeatDay?.freshCreates === deliveryDay.freshCreates && heartbeatDay?.acknowledgedCreates === deliveryDay.acknowledgedCreates);
  const destinationActive = control?.mode === 'on' && control.paused === false && control.historyReconciled === true;
  // Once receipt updates have had time to settle, compare the finished day
  // directly against its verified receipt count, independently of queue state.
  const closedDayChecked = Boolean(observeSupply && inDeliveryWindow && destinationActive && deliveryDay
    && current.getTime() >= deliveryClosing + DELIVERY_OVERDUE_GRACE
    && !failures.includes('operations_day_metrics_read_failed'));
  const cadenceMinimum = closedDayChecked ? deliveryDay.minimum : cadenceChecked ? Math.min(DAILY_NEWS_LIMITS.minimum, deliveryDay.minimum,
    Math.floor((current - deliveryOpening) / (NEWS_DELIVERY_MAX_INTERVAL_SECONDS * 1000)) - 1) : null;
  const cadenceDeficit = cadenceMinimum !== null && deliveryDay.freshCreates < cadenceMinimum;
  if (cadenceDeficit) add('operations_delivery_cadence_deficit');
  // A missed closing check can use yesterday's already-read final receipts.
  // Keep that result out of today's cadence and operator attention fingerprint.
  const finalized = observeSupply && destinationActive && previousDayEntries === 1
    && previousDay >= DELIVERY_WINDOW.start.slice(0, 10) ? previousDayStatus : null;
  const previousFinalizedDay = { day: previousDay,
    status: !finalized ? 'not_evaluated' : finalized.deficitToMinimum ? 'below_minimum' : 'minimum_met',
    minimum: finalized?.minimum ?? null, freshAcknowledgedCreates: finalized?.freshCreates ?? null };
  const publicationOpen = inDeliveryWindow && current.getTime() >= deliveryOpening && current.getTime() < deliveryClosing;
  const freshQuietHeartbeat = Boolean(deliveryAt && current - Date.parse(deliveryAt) >= 0 && current - Date.parse(deliveryAt) <= 15 * 60000
    && ['daily_target_deficit', 'daily_minimum_reached'].includes(deliveryHeartbeat.status) && deliveryHeartbeat.phase === 'heartbeat'
    && deliveryHeartbeat.heartbeatRecorded === true && deliveryHeartbeat.budgetStopped === false
    && deliveryHeartbeat.attemptedJobs === 0 && deliveryHeartbeat.providerWriteAttempts === 0
    && deliveryHeartbeat.deliveredThisRun === 0 && deliveryHeartbeat.ambiguousThisRun === 0
    && heartbeatDay?.freshCreates === deliveryDay?.freshCreates && heartbeatDay?.acknowledgedCreates === deliveryDay?.acknowledgedCreates);
  const overdueChecked = Boolean(publicationOpen && destinationActive && failures.length === 0 && deliveryDay && dueValid
    && publicValid && pacing?.valid && pacing.reason === 'pacing_due' && freshQuietHeartbeat
    && deliveryDay.acknowledgedCreates < deliveryDay.maximum);
  let overdue = [];
  if (overdueChecked) {
    const currentDue = await currentNativeNewsDueRows(due, feed);
    overdue = currentDue.filter(({ state: job }) => {
      if (job.remoteId || job.firstAcknowledgedAt || job.dispatchStartedAt || job.withdrawal
        || job.prepared?.revision !== job.desiredRevision || !safeTime(job.originalAdmission)
        || job.nextDueAt != null && !safeTime(job.nextDueAt)
        || job.status === 'inflight' && !safeTime(job.leaseUntil)) return false;
      const allowedAt = Math.max(Date.parse(pacing.eligibleAt), Date.parse(job.originalAdmission), Date.parse(job.nextDueAt) || 0,
        job.status === 'inflight' ? Date.parse(job.leaseUntil) : 0);
      return current.getTime() - allowedAt >= DELIVERY_OVERDUE_GRACE;
    }).map(({ state: job }) => ({ reference: postReference(job), eligibleAt: new Date(Math.max(Date.parse(pacing.eligibleAt),
      Date.parse(job.originalAdmission), Date.parse(job.nextDueAt) || 0, job.status === 'inflight' ? Date.parse(job.leaseUntil) : 0)).toISOString() }));
  }
  if (overdue.length) add('operations_delivery_post_overdue');
  const reservedAmbiguous = Boolean(reservedPost && pacing?.valid && (reservedPost.status === 'ambiguous'
    || reservedPost.status === 'inflight' && safeTime(reservedPost.dispatchStartedAt)
      && safeTime(reservedPost.leaseUntil) && Date.parse(reservedPost.leaseUntil) <= current.getTime()));
  const reconciliationRequired = Boolean(reservedAmbiguous || supplyCounts?.ambiguous);
  if (publicationOpen && destinationActive && reconciliationRequired) add('operations_delivery_reconciliation_required');
  const possibleSlots = publicationOpen && pacing?.valid && deliveryDay ? Math.min(Math.max(0, deliveryDay.maximum
    - Math.max(pacing.reservations, deliveryDay.acknowledgedCreates)), Math.max(0,
    Math.ceil((deliveryClosing - Math.max(current.getTime(), Date.parse(pacing.eligibleAt))) / (NEWS_DELIVERY_MAX_INTERVAL_SECONDS * 1000)))) : null;
  const requiredReady = possibleSlots === null ? null : Math.min(deliveryDay.deficitToMinimum, possibleSlots);
  const supplyChecked = Boolean(observeSupply && publicationOpen && destinationActive && supplyCounts && requiredReady !== null
    && !failures.some(code => READ_FAILURES.includes(code) || ['operations_pacing_invalid', 'operations_day_metrics_invalid'].includes(code)));
  const reserveShortfall = supplyChecked && supplyCounts.readyByClose < requiredReady;
  const reserveEmpty = Boolean(observeSupply && publicationOpen && destinationActive && failures.length === 0
    && supplyChecked && freshQuietHeartbeat && pacing.reason === 'pacing_due' && requiredReady > 0
    && supplyCounts.readyNow === 0 && supplyCounts.readyByClose === 0 && supplyCounts.inflight === 0
    && current.getTime() - Date.parse(pacing.eligibleAt) >= DELIVERY_OVERDUE_GRACE);
  if (reserveEmpty) add('operations_delivery_reserve_empty');
  const warnings = reserveShortfall ? ['operations_delivery_reserve_shortfall'] : [];
  const attentionItems = [
    ...(overdue.length ? [{ code: 'operations_delivery_post_overdue', references: overdue.map(row => row.reference).sort() }] : []),
    ...(reconciliationRequired ? [{ code: 'operations_delivery_reconciliation_required', references: [
      ...(reservedAmbiguous ? [postReference(reservedPost)] : []), ...(supplyCounts?.ambiguousFingerprint ? [supplyCounts.ambiguousFingerprint] : [])].sort() }] : []),
    ...(reserveShortfall ? [{ code: 'operations_delivery_reserve_shortfall', references: [day] }] : []),
    ...(reserveEmpty ? [{ code: 'operations_delivery_reserve_empty', references: [day] }] : []),
  ];
  const attentionFingerprint = attentionItems.length ? createHash('sha256').update(JSON.stringify(attentionItems)).digest('hex') : null;
  return { schemaVersion: 1, readonly: true, externalWrites: 0, checkedAt: current.toISOString(), day,
    timeZone: DAILY_NEWS_WINDOW.timeZone, window: DAILY_NEWS_WINDOW, mode, enabledVerified: !failures.includes('operations_workers_not_enabled'),
    requestedMode: workers?.requestedExpected === 'auto-resume' ? 'auto-resume' : mode,
    autoResumeEnabled, resumeScheduledAt: autoResumeEnabled ? safeResumeTime(resumeScheduledAt) : null,
    status: failures.length ? 'failed' : !inDeliveryWindow ? 'outside_authorized_window' : preparationExpired ? 'delivery_only'
      : !preparationEnabled ? 'preparation_disabled'
      : admittedToday < DAILY_NEWS_LIMITS.minimum ? 'supply_degraded' : 'operational',
    failures, warnings, scope: 'Verified schedules describe the configured mode only. Disabled preparation is not operational preparation. Actual accepted news and acknowledged Telegram creates remain separate; the daily target is not a guaranteed supply.',
    attention: { fingerprint: attentionFingerprint, items: attentionItems,
      scope: 'Stable state fingerprint for deduplicating operator notices. This read-only check sends no notice and never retries an ambiguous publication.' },
    public: { valid: publicValid, release: /^[a-f0-9]{40}$/.test(feed?.snapshot?.release || '') ? feed.snapshot.release : null,
      generatedAt: safeTime(feed?.generatedAt), sourceCheckedAt: safeTime(feed?.lastCheckedAt),
      items: publicValid ? feed.items.length : null, sources: publicValid ? feed.sources.length : null,
      sourceStatuses, sourceFailures,
      readFailure: failures.includes('operations_public_feed_read_failed') ? publicAgendaReadFailure(publicReadFailure) : null },
    preparation: { enabled: preparationEnabled, status: preparationExpired ? 'admission_window_ended'
      : preparationEnabled ? 'enabled' : 'preparation_disabled',
      reason: observePreparation || preparationExpired ? null : disabledPreparationReason(preparationBlockReason),
      lastRunAt: preparationAt, lastAttempt: attempt, quotaCooldown,
      retryAfterAt: quotaRetryAt || activeProviderStop?.retryAfterAt || budgetRetryAt,
      budgetDeferred, budgetDeferredReason: budgetDeferred ? preparationReport.stoppedReason : null,
      inferenceBudget, utcInferenceBudget, reviewCache: observePreparation && ledgerValid ? reviewCacheCounts(ledger.reviewCache, day) : null,
      profileUpdatedAt: observePreparation ? safeTime(profile?.generatedAt) : null,
      ledgerUpdatedAt: observePreparation ? safeTime(ledger?.updatedAt) : null,
      publishedHistorical: observePreparation ? records.length : null, checkpointAccepted: ledgerValid ? ledger.accepted.length : null,
      admittedToday, minimum: DAILY_NEWS_LIMITS.minimum, maximum: DAILY_NEWS_LIMITS.maximum,
      minimumDeficit: observePreparation ? Math.max(0, DAILY_NEWS_LIMITS.minimum - admittedToday) : null, sourceIntake,
      lastRunCounts: preparationCounts,
      heldReasons: observePreparation ? heldReasonCounts(preparationReport?.held) : null,
      deterministicHeldReasons: heldReasonCounts(deterministicHeld),
      draftProtocolVersion: observePreparation && preparationReport?.schemaVersion === 1
        ? safeDraftProtocol(preparationReport.draftProtocolVersion) : null,
      draftDiagnostics: observePreparation ? draftDiagnostics(preparationReport?.held) : null,
      deterministicDraftDiagnostics: draftDiagnostics(deterministicHeld),
      providerCode: preparationEnabled && [3036, 4006, 402, 3040].includes(activeProviderStop?.providerCode)
        ? activeProviderStop.providerCode : null,
      providerDiagnosticCode: providerDiagnostics.providerDiagnosticCode ?? null,
      providerErrorClass: providerDiagnostics.providerErrorClass ?? null,
      providerStop: observePreparation ? activeProviderStop?.reason || (quotaCooldown ? 'ai_quota_exceeded' : budgetDeferred ? null
        : preparationReport?.stoppedReason ? safeCode(preparationReport.stoppedReason) : null)
        : !preparationExpired && preparationBlockReason === 'ai_quota_exceeded' ? 'ai_quota_exceeded' : null,
      acceptedPerDay: observePreparation ? [...perDay].filter(([acceptedDay]) => acceptedDay >= since).sort()
        .map(([acceptedDay, count]) => ({ day: acceptedDay, count })) : null },
    telegram: { window: DELIVERY_WINDOW, lastRunAt: deliveryAt, acknowledgedCreatesToday: deliveryDay?.acknowledgedCreates ?? null,
      pacing: pacing?.valid ? { status: pacing.reason, nextDueAt: pacing.nextDueAt, eligibleAt: pacing.eligibleAt,
        reservationsToday: pacing.reservations } : null,
      overdue: { status: overdue.length ? 'overdue' : overdueChecked ? 'within_tolerance' : 'not_evaluated',
        graceSeconds: DELIVERY_OVERDUE_GRACE / 1000, posts: overdue },
      reconciliation: { status: reconciliationRequired ? 'operator_review_required' : 'none_observed',
        currentReservedPost: reservedAmbiguous, currentPublicCandidates: supplyCounts?.ambiguous ?? null },
      reserve: { status: reserveEmpty ? 'empty' : reserveShortfall ? 'shortfall' : supplyChecked ? 'covered' : 'not_evaluated',
        possibleRemainingSlots: possibleSlots, requiredReadyForMinimum: requiredReady, counts: supplyCounts,
        secondaryCounts: secondaryReserveCounts,
        scope: 'Exact latest states for up to 24 primary and 8 disjoint reserve revisions from the current reviewed feed. This bounded view excludes unseen older queue items, expired and unverified news.' },
      cadence: { status: cadenceDeficit ? 'deficit' : cadenceChecked || closedDayChecked ? 'within_tolerance' : 'not_evaluated',
        minimumFreshCreatesByNow: cadenceMinimum, graceIntervals: 1, intervalSeconds: NEWS_DELIVERY_MAX_INTERVAL_SECONDS,
        scope: 'Observed acknowledged delivery shortfall only; due reads do not establish whether future jobs or pending supply exist.' },
      previousFinalizedDay,
      acknowledgedPhotoCreatesToday: deliveryDay?.acknowledgedPhotoCreates ?? null,
      freshAcknowledgedCreatesToday: deliveryDay?.freshCreates ?? null, freshAcknowledgedPhotoCreatesToday: deliveryDay?.freshPhotoCreates ?? null,
      minimumDeficit: deliveryDay?.deficitToMinimum ?? null, legacyReceiptsWithUnknownFirstDate: deliveryDay?.legacyReceiptsWithUnknownFirstDate ?? null,
      dueJobs: dueValid ? due.length : null, dueCorrections: dueValid ? due.filter(row => row.state.remoteId).length : null,
      duePhotos: dueValid ? due.filter(row => !row.state.remoteId && row.state.prepared?.media).length : null,
      dueText: dueValid ? due.filter(row => !row.state.remoteId && !row.state.prepared?.media).length : null,
      acknowledgedPerDay: [...deliveries].sort().map(([deliveredDay, counts]) => ({ day: deliveredDay,
        creates: counts.acknowledgedCreates, freshCreates: counts.freshCreates,
        photos: counts.acknowledgedPhotoCreates, freshPhotos: counts.freshPhotoCreates })) } };
}

export async function checkNewsOperations({ env = process.env, fetchImpl = fetch, now = () => new Date(), expectedHead = null } = {}) {
  const preparation = preparationConfiguration(env);
  const expected = preparation.preparationEnabled ? 'enabled' : preparation.autoResumeEnabled ? 'auto-resume' : 'delivery-only';
  const workers = await verifyNativeNewsWorkers({ accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN,
    expected, fetchImpl });
  if (expected === 'auto-resume') {
    if (workers.requestedExpected !== expected || !['enabled', 'delivery-only'].includes(workers.expected)) fail('operations_workers_not_enabled');
    preparation.preparationEnabled = workers.expected === 'enabled';
    if (preparation.preparationEnabled) preparation.preparationBlockReason = null;
  }
  const current = now(), destination = configuration.destinations.find(row => row.platform === 'telegram');
  if (!destination || !env.SUPABASE_SERVICE_ROLE_KEY) fail('operations_credentials_missing');
  const observePreparation = preparation.preparationEnabled && dailyNewsDay(current) < DAILY_NEWS_WINDOW.endExclusive;
  const origin = trustedSupabaseOrigin(env.SUPABASE_URL), storage = observePreparation ? createDailyNewsStorageClient({
    accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN, fetchImpl }) : null;
  const client = createClient(origin, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: createNewsOperationsRuntimeReadFetch(origin, fetchImpl) } }), store = createNewsRuntimeStore(client);
  // Keep the current day independent, but never fan six full-history aggregates
  // out together. A failed historical read must release the next queued day.
  let priorHistoricalRead = Promise.resolve();
  const readHistoricalDay = at => {
    const reading = priorHistoricalRead.then(() => client.rpc('literary_news_delivery_day_status', {
      p_destination_id: destination.id, p_now: at.toISOString() }));
    priorHistoricalRead = reading.then(() => undefined, () => undefined);
    return reading;
  };
  const values = await Promise.allSettled([fetchPublishedAgenda(fetchImpl), storage?.read(DAILY_NEWS_PROFILE_KEY),
    storage?.read(DAILY_NEWS_LEDGER_KEY), storage?.read(DAILY_NEWS_OWNER_KEY),
    observePreparation ? createNewsOperationsReportReader({ accountId: env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: env.CLOUDFLARE_API_TOKEN, fetchImpl })() : null,
    store.read('destination:telegram:' + destination.id),
    client.rpc('literary_news_delivery_day_status', { p_destination_id: destination.id, p_now: current.toISOString() }),
    client.rpc('read_due_literary_news_runtime_posts', { p_destination_id: destination.id, p_now: current.toISOString(), p_limit: 20 }),
    store.read('heartbeat:native-delivery'),
    ...Array.from({ length: 6 }, (_, index) => readHistoricalDay(new Date(current.getTime() - (index + 1) * 86400000))),
    observePreparation ? createNewsOperationsReportReader({ accountId: env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: env.CLOUDFLARE_API_TOKEN, fetchImpl, kind: 'attempt' })() : null,
    store.read(newsDeliveryPacingKey(destination))]);
  const get = index => values[index].status === 'fulfilled' ? values[index].value : null;
  const rpc = index => get(index)?.error ? null : get(index)?.data;
  const readFailures = values.flatMap((result, index) => result.status === 'rejected'
    || (index === 6 || index === 7 || index >= 9 && index < 15) && result.value?.error
    ? [READ_FAILURES[index === 16 ? 11 : index === 15 ? 10 : Math.min(index, 9)]] : []);
  let reservedPost = null, supply = null, supplyCandidateCount = null, reserveSupply = null, reserveCandidateCount = null;
  const pacingRow = get(16), pacing = inspectNewsDeliveryPacing({ row: pacingRow, destination, current, control: get(5)?.state });
  if (values[16].status === 'fulfilled' && pacing.valid && pacingRow?.state) {
    try { reservedPost = (await store.read(pacingRow.state.jobKey)).state; }
    catch { readFailures.push('operations_reserved_post_read_failed'); }
  }
  let candidates = null;
  try {
    if (expectedHead === null || get(0)?.snapshot?.release === expectedHead)
      candidates = await newsOperationsSupplyLanes(get(0), destination, current);
  } catch { /* The public proof failure is reported independently; it never authorizes a queue-supply lookup. */ }
  if (candidates !== null) {
    supplyCandidateCount = candidates.primary.length;
    try {
      const result = await client.rpc('literary_news_operations_supply', { p_destination_id: destination.id,
        p_candidates: candidates.primary, p_now: current.toISOString() });
      if (result.error) throw Error(); supply = result.data;
      const secondary = candidates.reserve;
      if (secondary.length) {
        reserveCandidateCount = secondary.length;
        const reserve = await client.rpc('literary_news_operations_supply', { p_destination_id: destination.id,
          p_candidates: secondary, p_now: current.toISOString() });
        if (reserve.error) throw Error();
        reserveSupply = reserve.data;
      }
    } catch { readFailures.push('operations_supply_read_failed'); }
  }
  return summarizeNewsOperations({ ...preparation, workers, current, destination, expectedHead, readFailures, pacingRow, reservedPost,
    publicReadFailure: values[0].status === 'rejected' ? values[0].reason : null,
    supply, supplyCandidateCount, reserveSupply, reserveCandidateCount, feed: get(0), profile: get(1), ledger: get(2), owner: get(3),
    preparationReport: get(4), preparationAttempt: get(15), control: get(5)?.state, dayStatus: rpc(6), dueRows: rpc(7), deliveryHeartbeat: get(8)?.state,
    recentDayStatuses: Array.from({ length: 6 }, (_, index) => ({
      at: new Date(current.getTime() - (index + 1) * 86400000).toISOString(), status: rpc(index + 9),
      readFailed: values[index + 9].status === 'rejected' || Boolean(get(index + 9)?.error) })) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let report, output;
  try {
    const { values } = parseArgs({ options: { 'expect-enabled': { type: 'boolean' }, 'expected-head': { type: 'string' }, output: { type: 'string' } }, strict: true });
    output = values.output;
    if (!values['expect-enabled'] || !/^[a-f0-9]{40}$/.test(values['expected-head'] || '')) fail('operations_configuration_invalid');
    report = await checkNewsOperations({ expectedHead: values['expected-head'] });
  } catch (error) { report = { schemaVersion: 1, readonly: true, externalWrites: 0, status: 'failed', code: safeCode(error?.message) }; }
  const json = JSON.stringify(report, null, 2) + '\n';
  if (output) { await mkdir(dirname(output), { recursive: true }); await writeFile(output, json); }
  console.log(json);
  for (const warning of newsOperationsWorkflowWarnings(report)) console.log(warning);
  if (report.status === 'failed') process.exitCode = 1;
}
