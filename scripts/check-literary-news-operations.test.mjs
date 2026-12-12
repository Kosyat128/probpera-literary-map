import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { checkNewsOperations, createNewsOperationsReportReader, createNewsOperationsRuntimeReadFetch,
  newsDeliveryCheckpointAge, newsOperationsSupplyCandidates, newsOperationsWorkflowWarnings, summarizeNewsOperations } from './check-literary-news-operations.mjs';
import { makeDailyApprovedPayload, DAILY_NEWS_WINDOW, DAILY_NEWS_PROFILE_KEY, DAILY_NEWS_LEDGER_KEY,
  DAILY_NEWS_OWNER_KEY, DAILY_NEWS_LIMITS, dailyNewsDigest } from './lib/literary-news-daily-profile.mjs';
import { emptyDailyLedger } from './lib/literary-news-daily-automation.mjs';
import { dailyInferenceBudgetGate } from './lib/literary-news-inference-budget.mjs';
import { buildPublishedNewsFeed } from './lib/literary-news-publication.mjs';
import { pendingNewsSourceState } from './lib/literary-news-state.mjs';
import { newsPostKey, prepareNewsPost } from './lib/literary-news-social.mjs';
import { newsDeliveryPacingKey } from './lib/literary-news-pacing.mjs';

const current = new Date('2026-10-01T10:00:00Z'), release = 'a'.repeat(40), destination = { platform: 'telegram', id: '-100123' };
const privateMarker = 'PRIVATE_ARTICLE_BODY_AND_TOKEN_DO_NOT_OUTPUT';
async function input(at = current) {
  const state = pendingNewsSourceState(); state.lastCheckedAt = at.toISOString();
  state.sources[0] = { ...state.sources[0], status: 'error', error: 'http_503' };
  return { current: at, expectedHead: release, destination,
    feed: await buildPublishedNewsFeed({ records: [], withdrawals: [], state, current: at, timeZone: 'Europe/Moscow', release, contractVersion: 2 }),
    profile: await makeDailyApprovedPayload([], at), ledger: emptyDailyLedger(at),
    owner: { schemaVersion: 1, owner: 'native', nativeEnabled: true, drained: false },
    workers: { readonly: true, expected: 'enabled', workers: [
      { flags: { NEWS_AUTOMATION_ENABLED: 'true' } }, { flags: { NEWS_DELIVERY_ENABLED: 'true' } }] },
    preparationReport: { schemaVersion: 1, checkedAt: at.toISOString(), publicationConfirmed: true,
      held: [{ text: privateMarker }], native: { sourceCounts: { approvedActiveSources: 151, checkedSources: 32, totalFinds: 300, verifiedDetails: 10 } } },
    control: { mode: 'on', paused: false, historyReconciled: true, secret: privateMarker },
    dayStatus: { editorialDay: '2026-10-01', timeZone: 'Europe/Moscow', minimum: 10, maximum: 20,
      acknowledgedCreates: 4, acknowledgedPhotoCreates: 2, freshCreates: 3, freshPhotoCreates: 2,
      legacyReceiptsWithUnknownFirstDate: 1, deficitToMinimum: 7 },
    dueRows: [], deliveryHeartbeat: { finishedAt: at.toISOString(), status: 'daily_target_deficit', raw: privateMarker } };
}

function disablePreparation(value, reason = 'ai_quota_exceeded') {
  value.preparationEnabled = false; value.preparationBlockReason = reason;
  value.workers.expected = 'delivery-only';
  value.workers.workers[0].flags = { NEWS_AUTOMATION_ENABLED: 'false', NEWS_AUTOMATION_BOOTSTRAP: 'false', NEWS_AUTOMATION_WRITER: 'native' };
  return value;
}

function completedPreparationAttempt(finishedAt, fields = {}) {
  return { schemaVersion: 1, startedAt: finishedAt, finishedAt, status: 'supply_degraded',
    reason: null, publicationConfirmed: true, retryAfterAt: null, ...fields };
}

async function cadenceInput(at = '2026-10-09T09:00:00Z', freshCreates = 0) {
  const value = await input(new Date(at));
  Object.assign(value.dayStatus, { editorialDay: '2026-10-09', minimum: 8, maximum: 10, acknowledgedCreates: freshCreates, acknowledgedPhotoCreates: 0, freshCreates,
    freshPhotoCreates: 0, deficitToMinimum: Math.max(0, 8 - freshCreates) });
  Object.assign(value.deliveryHeartbeat, { phase: 'heartbeat', heartbeatRecorded: true, budgetStopped: false,
    eligibleJobs: 0, selectedJobs: 0, attemptedJobs: 0, deliveredThisRun: 0, providerWriteAttempts: 0,
    ambiguousThisRun: 0, inspectedJobs: 0, dayStatus: { ...value.dayStatus } });
  return value;
}

async function overdueInput(at = '2026-10-09T10:00:00Z') {
  const value = await cadenceInput(at, 1), day = '2026-10-09';
  const item = { id: 'current-story', eventKey: 'current-story', verification: 'confirmed', kind: 'news', category: 'releases',
    eventDate: day, publishedAt: '2026-10-09T07:00:00Z', verifiedAt: '2026-10-09T07:00:00Z',
    title: { ru: 'Новая книга', en: 'New book' }, summary: { ru: 'Издатель сообщил о книге.', en: 'Publisher announced a book.' },
    source: { name: 'Fixture', url: 'https://publisher.example/book', language: 'en' } };
  value.feed = await buildPublishedNewsFeed({ records: [item], withdrawals: [], state: pendingNewsSourceState(),
    current: value.current, timeZone: 'Europe/Moscow', release, contractVersion: 2 });
  const prepared = await prepareNewsPost(item, value.feed.snapshot, 'telegram');
  const key = newsPostKey(item.id, { ...destination, mode: 'on' }), lastKey = newsPostKey('last-story', { ...destination, mode: 'on' });
  value.dueRows = [{ id: 2, entity_id: key, metadata: { key, newsId: item.id, destination, status: 'pending',
    originalAdmission: '2026-10-09T07:00:00Z', nextDueAt: '2026-10-09T08:00:00Z', prepared, desiredRevision: prepared.revision } }];
  value.pacingRow = { id: 3, state: { schemaVersion: 5, key: newsDeliveryPacingKey(destination), platform: 'telegram',
    destinationId: destination.id, day, reservations: 1, timeZone: 'Europe/Moscow', dailyLimit: 10, intervalSeconds: 6300,
    minIntervalSeconds: 6300, maxIntervalSeconds: 6300, scheduleToleranceSeconds: 0,
    publicationStartHour: 8, publicationEndHourExclusive: 23, reservedAt: '2026-10-09T07:15:00Z',
    nextDueAt: '2026-10-09T09:00:00Z', jobKey: lastKey, attemptId: 'prior-attempt' } };
  value.reservedPost = { key: lastKey, status: 'sent_current', remoteId: '42', firstAcknowledgedAt: '2026-10-09T07:18:00Z' };
  value.supplyCandidateCount = 1;
  value.supply = { schemaVersion: 1, checkedAt: value.current.toISOString(), candidateCount: 1, readyNow: 1, readyByClose: 1,
    ambiguous: 0, ambiguousFingerprint: null, acknowledged: 0, inflight: 0, missing: 0, stale: 0 };
  return value;
}

async function cappedDraftInput() {
  const value = await input(new Date('2026-10-09T18:23:55.409Z'));
  Object.assign(value.dayStatus, { editorialDay: '2026-10-09', minimum: 8, maximum: 10,
    acknowledgedCreates: 5, acknowledgedPhotoCreates: 1, freshCreates: 5, freshPhotoCreates: 1, deficitToMinimum: 3 });
  Object.assign(value.preparationReport, { checkedAt: '2026-10-09T18:18:09.757Z', publicationConfirmed: true,
    day: '2026-10-09', status: 'provider_degraded', retryAfterAt: null,
    stoppedReason: 'ai_daily_candidate_budget_exhausted', draftRequestsToday: DAILY_NEWS_LIMITS.draftRequestsPerDay,
    reservedAiCallsToday: DAILY_NEWS_LIMITS.draftRequestsPerDay + 8, aiCalls: 0 });
  value.preparationAttempt = { schemaVersion: 1, startedAt: '2026-10-09T18:18:00.579Z',
    finishedAt: '2026-10-09T18:18:10.160Z', status: 'provider_degraded', reason: 'ai_daily_candidate_budget_exhausted',
    publicationConfirmed: true, retryAfterAt: null };
  value.ledger.inferenceBudgets = [{ day: '2026-10-09', draftRequests: DAILY_NEWS_LIMITS.draftRequestsPerDay,
    reservedCalls: DAILY_NEWS_LIMITS.draftRequestsPerDay + 8 }];
  return value;
}

async function deferredBudgetInput({ phase = 'draft', reservedCalls = 30, draftRequests = 24,
  reportAt = '2026-10-09T06:00:00.000Z', currentAt = '2026-10-09T06:01:00.000Z' } = {}) {
  const value = await input(new Date(currentAt)), day = '2026-10-09';
  value.dayStatus.editorialDay = day;
  const gate = dailyInferenceBudgetGate({ day, phase, current: new Date(reportAt), reservedCalls, draftRequests });
  Object.assign(value.preparationReport, { checkedAt: reportAt, day, status: 'budget_deferred',
    stoppedReason: gate.reason, draftRequestsToday: draftRequests, reservedAiCallsToday: reservedCalls,
    retryAfterAt: gate.nextEligibleAt, inferenceBudget: { ...gate, phase }, aiCalls: 0 });
  value.preparationAttempt = { schemaVersion: 1, startedAt: reportAt,
    finishedAt: new Date(Date.parse(reportAt) + 1000).toISOString(), status: 'budget_deferred', reason: gate.reason,
    publicationConfirmed: true, retryAfterAt: gate.nextEligibleAt };
  value.ledger.inferenceBudgets = [{ day, draftRequests, reservedCalls }];
  return value;
}

describe('bounded read-only news operations projection', () => {
  it.each([['ai_http_403', 5035, 'InferenceUpstreamError'], ['ai_http_400', 5007, 'AiInternalError'],
    ['ai_http_524', undefined, 'Error'], ['ai_request_timeout', undefined, 'TimeoutError'],
    ['daily_preparation_unavailable', undefined, 'TypeError']])(
    'shows only scrubbed diagnostics for the current matching %s failure', async (reason, code, errorClass) => {
      const value = await input();
      Object.assign(value.preparationReport, { status: 'provider_degraded', stoppedReason: reason,
        providerDiagnosticCode: code, providerErrorClass: errorClass, rawProviderBody: privateMarker });
      value.preparationAttempt = completedPreparationAttempt(current.toISOString(), { status: 'provider_degraded', reason });
      const report = await summarizeNewsOperations(value);
      expect(report.preparation).toMatchObject({ providerDiagnosticCode: code ?? null, providerErrorClass: errorClass,
        providerCode: null, providerStop: reason });
      expect(report.failures).toContain('operations_preparation_degraded');
      expect(JSON.stringify(report)).not.toContain(privateMarker);
      expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
    });
  it.each(['new_success', 'mismatched_reason', 'outside_attempt', 'future_report', 'stale_report',
    'invalid_attempt', 'report_read_failed', 'attempt_read_failed', 'disabled', 'invalid_schema', 'healthy_report'])(
    'does not present obsolete or unconfirmed provider diagnostics after %s', async boundary => {
      const value = await input();
      Object.assign(value.preparationReport, { status: 'provider_degraded', stoppedReason: 'ai_http_403',
        providerDiagnosticCode: 5035, providerErrorClass: 'InferenceUpstreamError' });
      value.preparationAttempt = completedPreparationAttempt(current.toISOString(), { status: 'provider_degraded', reason: 'ai_http_403' });
      if (boundary === 'new_success') value.preparationAttempt = completedPreparationAttempt(current.toISOString());
      if (boundary === 'mismatched_reason') value.preparationAttempt.reason = 'ai_request_timeout';
      if (boundary === 'outside_attempt') value.preparationReport.checkedAt = '2026-10-01T09:59:59Z';
      if (boundary === 'future_report') value.preparationReport.checkedAt = '2026-10-01T10:00:01Z';
      if (boundary === 'stale_report') {
        value.preparationReport.checkedAt = '2026-10-01T08:29:59Z';
        value.preparationAttempt = completedPreparationAttempt(value.preparationReport.checkedAt,
          { status: 'provider_degraded', reason: 'ai_http_403' });
      }
      if (boundary === 'invalid_attempt') value.preparationAttempt.finishedAt = privateMarker;
      if (boundary === 'report_read_failed') value.readFailures = ['operations_preparation_report_read_failed'];
      if (boundary === 'attempt_read_failed') value.readFailures = ['operations_preparation_attempt_read_failed'];
      if (boundary === 'disabled') disablePreparation(value);
      if (boundary === 'invalid_schema') value.preparationReport.schemaVersion = 2;
      if (boundary === 'healthy_report') value.preparationReport.status = 'supply_degraded';
      const report = await summarizeNewsOperations(value);
      expect(report.preparation).toMatchObject({ providerDiagnosticCode: null, providerErrorClass: null });
      expect(JSON.stringify(report)).not.toContain(privateMarker);
    });
  it('keeps old reports compatible and never copies arbitrary diagnostic fields', async () => {
    const value = await input();
    expect((await summarizeNewsOperations(value)).preparation).toMatchObject({ providerDiagnosticCode: null, providerErrorClass: null });
    Object.assign(value.preparationReport, { status: 'provider_degraded', stoppedReason: 'ai_http_400',
      providerDiagnosticCode: 9999, providerErrorClass: privateMarker, message: privateMarker });
    const report = await summarizeNewsOperations(value);
    expect(report.preparation).toMatchObject({ providerDiagnosticCode: null, providerErrorClass: 'unknown' });
    expect(JSON.stringify(report)).not.toContain(privateMarker);
  });
  it.each([
    { status: 503, reader: 'queue_full', expected: { httpStatus: 503, readerStatus: 'queue_full' } },
    { status: 504, reader: 'wait_expired', expected: { httpStatus: 504, readerStatus: 'wait_expired' } },
    { status: 503, reader: privateMarker, expected: { httpStatus: 503, readerStatus: null } },
    { status: '503', reader: privateMarker, expected: { httpStatus: null, readerStatus: null } },
    { status: 999, reader: privateMarker, expected: { httpStatus: null, readerStatus: null } },
  ])('projects only safe public-read diagnostics from status $status and keeps failure', async scenario => {
    const value = await input(); value.feed = null;
    value.readFailures = ['operations_public_feed_read_failed'];
    value.publicReadFailure = Object.assign(new Error(privateMarker), { publicHttpStatus: scenario.status,
      publicReaderStatus: scenario.reader, body: privateMarker, url: privateMarker, privateItems: [privateMarker] });
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('failed'); expect(report.failures).toContain('operations_public_feed_read_failed');
    expect(report.public.readFailure).toEqual(scenario.expected); expect(JSON.stringify(report)).not.toContain(privateMarker);
  });
  it('does not emit diagnostics when the public read succeeded or expose network error messages', async () => {
    const value = await input();
    value.publicReadFailure = Object.assign(new Error(privateMarker), { publicHttpStatus: 503, publicReaderStatus: 'busy' });
    expect((await summarizeNewsOperations(value)).public.readFailure).toBeNull();
    value.feed = null; value.readFailures = ['operations_public_feed_read_failed']; value.publicReadFailure = new TypeError(privateMarker);
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('failed'); expect(report.public.readFailure).toEqual({ httpStatus: null, readerStatus: null });
    expect(JSON.stringify(report)).not.toContain(privateMarker);
  });
  it('identifies a specific current unacknowledged post only after actual acknowledgement spacing and grace', async () => {
    const value = await overdueInput('2026-10-09T09:18:00Z'), report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual(['operations_delivery_post_overdue']);
    expect(report.telegram.pacing.eligibleAt).toBe('2026-10-09T09:03:00.000Z');
    expect(report.telegram.overdue).toMatchObject({ status: 'overdue', graceSeconds: 900, posts: [{ eligibleAt: '2026-10-09T09:03:00.000Z' }] });
    expect(report.telegram.overdue.posts[0].reference).toMatch(/^[a-f0-9]{24}$/);
    expect(JSON.stringify(report)).not.toContain(value.dueRows[0].entity_id);
    const later = await overdueInput('2026-10-09T09:27:00Z'), repeated = await summarizeNewsOperations(later);
    expect(repeated.attention.fingerprint).toBe(report.attention.fingerprint);
    expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
  });
  it.each(['interval', 'grace', 'cooldown', 'item_retry', 'new_admission', 'live_lease', 'budget', 'attempt', 'acknowledged',
    'night', 'paused', 'day_cap', 'stale_public_revision', 'read_failed', 'bad_due', 'bad_admission'])(
    'does not infer an overdue create during %s', async boundary => {
      const value = await overdueInput(), job = value.dueRows[0].metadata;
      if (boundary === 'interval') value.reservedPost.firstAcknowledgedAt = '2026-10-09T09:00:00Z';
      if (boundary === 'grace') job.nextDueAt = '2026-10-09T09:45:00.001Z';
      if (boundary === 'cooldown') value.control.nextDueAt = '2026-10-09T09:50:00Z';
      if (boundary === 'item_retry') job.nextDueAt = '2026-10-09T10:10:00Z';
      if (boundary === 'new_admission') job.originalAdmission = '2026-10-09T09:50:00Z';
      if (boundary === 'live_lease') { job.status = 'inflight'; job.leaseUntil = '2026-10-09T10:01:00Z'; }
      if (boundary === 'budget') value.deliveryHeartbeat.budgetStopped = true;
      if (boundary === 'attempt') value.deliveryHeartbeat.attemptedJobs = 1;
      if (boundary === 'acknowledged') job.remoteId = '43';
      if (boundary === 'night') value.current = new Date('2026-10-09T20:00:00Z');
      if (boundary === 'paused') value.control.paused = true;
      if (boundary === 'day_cap') value.pacingRow.state.reservations = 10;
      if (boundary === 'stale_public_revision') job.prepared.textRevision = 'a'.repeat(64);
      if (boundary === 'read_failed') value.readFailures = ['operations_supply_read_failed'];
      if (boundary === 'bad_due') job.nextDueAt = privateMarker;
      if (boundary === 'bad_admission') job.originalAdmission = privateMarker;
      const report = await summarizeNewsOperations(value);
      expect(report.failures).not.toContain('operations_delivery_post_overdue');
      expect(report.telegram.overdue.posts).toEqual([]); expect(JSON.stringify(report)).not.toContain(privateMarker);
    });
  it('requires manual review of durable ambiguity and never promotes it into resendable reserve', async () => {
    const value = await overdueInput(); value.dueRows = [];
    value.reservedPost = { ...value.reservedPost, status: 'ambiguous', remoteId: null, firstAcknowledgedAt: null,
      dispatchStartedAt: '2026-10-09T07:16:00Z', leaseUntil: '2026-10-09T07:17:00Z' };
    Object.assign(value.supply, { readyNow: 0, readyByClose: 0, ambiguous: 1, ambiguousFingerprint: 'b'.repeat(32) });
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toContain('operations_delivery_reconciliation_required');
    expect(report.telegram.reconciliation).toEqual({ status: 'operator_review_required', currentReservedPost: true, currentPublicCandidates: 1 });
    expect(report.telegram.reserve.counts.readyByClose).toBe(0);
    expect(report.attention.scope).toContain('never retries');
    value.reservedPost.status = 'inflight';
    expect((await summarizeNewsOperations(value)).telegram.reconciliation.currentReservedPost).toBe(true);
    value.reservedPost.leaseUntil = '2026-10-09T10:01:00Z';
    expect((await summarizeNewsOperations(value)).telegram.reconciliation.currentReservedPost).toBe(false);
  });
  it('compares the verified current-public reserve with only remaining permitted minimum slots', async () => {
    const value = await overdueInput('2026-10-09T19:50:00Z'); value.dueRows = [];
    const covered = await summarizeNewsOperations(value);
    expect(covered.telegram.reserve).toMatchObject({ status: 'covered', possibleRemainingSlots: 1, requiredReadyForMinimum: 1 });
    Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 });
    const shortfall = await summarizeNewsOperations(value);
    expect(shortfall.telegram.reserve.status).toBe('shortfall');
    expect(shortfall.attention.items.some(row => row.code === 'operations_delivery_reserve_shortfall')).toBe(true);
    expect(shortfall.failures).not.toContain('operations_delivery_reserve_shortfall');
    expect(shortfall.telegram.reserve.scope).toContain('excludes unseen older queue items');
    value.control.nextDueAt = '2026-10-09T20:01:00Z';
    expect((await summarizeNewsOperations(value)).telegram.reserve).toMatchObject({ status: 'covered', possibleRemainingSlots: 0, requiredReadyForMinimum: 0 });
  });
  it.each([['2026-10-09T09:03:00Z', false], ['2026-10-09T09:17:59.999Z', false], ['2026-10-09T09:18:00Z', true]])(
    'alerts a confirmed empty reserve only after the permitted slot and 15-minute grace at %s', async (at, failed) => {
      const value = await overdueInput(at); value.dueRows = [];
      Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 });
      const report = await summarizeNewsOperations(value);
      expect(report.failures.includes('operations_delivery_reserve_empty')).toBe(failed);
      expect(report.telegram.reserve.status).toBe(failed ? 'empty' : 'shortfall');
      expect(report.warnings).toEqual(['operations_delivery_reserve_shortfall']);
      expect(report.attention.items.some(row => row.code === 'operations_delivery_reserve_empty')).toBe(failed);
      expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
    });
  it.each(['pacing_wait', 'night', 'disabled', 'read_failed', 'paused', 'budget', 'retry_attempt', 'future_ready', 'live_inflight'])(
    'does not declare an actionable empty reserve during %s', async boundary => {
      const value = await overdueInput('2026-10-09T09:30:00Z'); value.dueRows = [];
      Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 });
      if (boundary === 'pacing_wait') value.reservedPost.firstAcknowledgedAt = '2026-10-09T09:00:00Z';
      if (boundary === 'night') value.current = new Date('2026-10-09T20:00:00Z');
      if (boundary === 'disabled') disablePreparation(value);
      if (boundary === 'read_failed') value.readFailures = ['operations_supply_read_failed'];
      if (boundary === 'paused') value.control.paused = true;
      if (boundary === 'budget') value.deliveryHeartbeat.budgetStopped = true;
      if (boundary === 'retry_attempt') value.deliveryHeartbeat.attemptedJobs = 1;
      if (boundary === 'future_ready') Object.assign(value.supply, { readyByClose: 1, missing: 0 });
      if (boundary === 'live_inflight') Object.assign(value.supply, { inflight: 1, missing: 0 });
      const report = await summarizeNewsOperations(value);
      expect(report.failures).not.toContain('operations_delivery_reserve_empty');
      expect(report.telegram.reserve.status).not.toBe('empty');
    });
  it('warns about three ready stories for seven remaining minimum slots without claiming preparation has failed', async () => {
    const value = await overdueInput('2026-10-09T09:18:00Z'); value.dueRows = [];
    const records = Array.from({ length: 7 }, (_, index) => ({ ...value.feed.items[0], id: 'reserve-' + index, eventKey: 'reserve-' + index }));
    value.feed = await buildPublishedNewsFeed({ records, withdrawals: [], state: pendingNewsSourceState(), current: value.current,
      timeZone: 'Europe/Moscow', release, contractVersion: 2 });
    value.supplyCandidateCount = 7;
    Object.assign(value.supply, { candidateCount: 7, readyNow: 3, readyByClose: 3, missing: 4 });
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.status).toBe('supply_degraded');
    expect(report.telegram.reserve).toMatchObject({ status: 'shortfall', requiredReadyForMinimum: 7, counts: { readyNow: 3 } });
    expect(report.warnings).toEqual(['operations_delivery_reserve_shortfall']);
    expect(newsOperationsWorkflowWarnings(report, { GITHUB_ACTIONS: 'true' })).toEqual([
      '::warning title=Literary news reserve::operations_delivery_reserve_shortfall: The current verified reserve is smaller than the remaining permitted minimum slots. Later preparation may replenish it.',
    ]);
    expect(newsOperationsWorkflowWarnings(report, {})).toEqual([]);
  });
  it('emits only fixed allowlisted workflow warnings and never serializes caller text into an annotation', () => {
    expect(newsOperationsWorkflowWarnings({ warnings: [privateMarker, 'operations_' + privateMarker] }, { GITHUB_ACTIONS: 'true' })).toEqual([]);
    const warnings = newsOperationsWorkflowWarnings({ warnings: ['operations_delivery_reserve_shortfall', privateMarker,
      'operations_delivery_reserve_shortfall'] }, { GITHUB_ACTIONS: 'true' });
    expect(warnings).toHaveLength(1); expect(warnings[0]).not.toContain(privateMarker);
    expect(newsOperationsWorkflowWarnings({ warnings: privateMarker }, { GITHUB_ACTIONS: 'true' })).toEqual([]);
  });
  it.each(['wrong_count', 'string_count', 'over_count', 'future_time', 'ready_above_total', 'ambiguous_without_fingerprint'])(
    'does not use corrupt supply metrics: %s', async boundary => {
      const value = await overdueInput();
      if (boundary === 'wrong_count') value.supply.candidateCount = 2;
      if (boundary === 'string_count') value.supply.readyNow = '1';
      if (boundary === 'over_count') value.supply.readyByClose = 2;
      if (boundary === 'future_time') value.supply.checkedAt = '2026-10-09T10:01:00Z';
      if (boundary === 'ready_above_total') value.supply.acknowledged = 1;
      if (boundary === 'ambiguous_without_fingerprint') value.supply.ambiguous = 1;
      const report = await summarizeNewsOperations(value);
      expect(report.failures).toContain('operations_supply_invalid'); expect(report.telegram.reserve.counts).toBeNull();
      expect(report.failures).not.toContain('operations_delivery_post_overdue');
    });
  it('bounds supply inputs to exact keys and verified public hashes, rejecting partial or changed feeds', async () => {
    const value = await overdueInput(), candidates = await newsOperationsSupplyCandidates(value.feed, destination, value.current);
    expect(candidates).toHaveLength(1); expect(Object.keys(candidates[0]).sort()).toEqual(['key', 'temporal', 'textRevision']);
    expect(candidates[0].textRevision).toMatch(/^[a-f0-9]{64}$/); expect(JSON.stringify(candidates)).not.toContain('Новая книга');
    const corrupted = structuredClone(value.feed); corrupted.items[0].title.ru = privateMarker;
    await expect(newsOperationsSupplyCandidates(corrupted, destination, value.current)).rejects.toThrow();
    const partial = structuredClone(value.feed); partial.items = [];
    await expect(newsOperationsSupplyCandidates(partial, destination, value.current)).rejects.toThrow();
  });
  it('counts verified secondary reserve separately and does not report an empty queue when it has a ready story', async () => {
    const value = await overdueInput('2026-10-09T09:18:00.000Z');
    value.dueRows = [];
    Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 });
    value.reserveCandidateCount = 1;
    value.reserveSupply = { ...value.supply, readyNow: 1, readyByClose: 1, missing: 0 };
    const report = await summarizeNewsOperations(value);
    expect(report.telegram.reserve.counts).toMatchObject({ candidateCount: 2, readyNow: 1, readyByClose: 1 });
    expect(report.telegram.reserve.secondaryCounts).toMatchObject({ candidateCount: 1, readyNow: 1 });
    expect(report.failures).not.toContain('operations_delivery_reserve_empty');
    value.reserveSupply.readyByClose = 2;
    const rejected = await summarizeNewsOperations(value);
    expect(rejected.failures).toContain('operations_supply_invalid');
    expect(rejected.telegram.reserve.counts).toBeNull();
  });
  it('alerts a verified material delivery gap after noon without claiming pending supply is empty', async () => {
    const report = await summarizeNewsOperations(await cadenceInput());
    expect(report.status).toBe('failed'); expect(report.failures).toEqual(['operations_delivery_cadence_deficit']);
    expect(report.telegram.cadence).toMatchObject({ status: 'deficit', minimumFreshCreatesByNow: 1, graceIntervals: 1, intervalSeconds: 6300 });
    expect(report.telegram.cadence.scope).toContain('do not establish');
    expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
    expect(JSON.stringify(report)).not.toContain(privateMarker);
  });
  it.each([
    ['2026-10-09T09:00:00Z', 1, 1], ['2026-10-09T10:30:00Z', 2, 2], ['2026-10-09T19:30:00Z', 8, 7],
  ])('allows 105-minute spacing and the completed daily minimum at %s', async (at, creates, minimum) => {
    const report = await summarizeNewsOperations(await cadenceInput(at, creates));
    expect(report.failures).not.toContain('operations_delivery_cadence_deficit');
    expect(report.telegram.cadence).toMatchObject({ status: 'within_tolerance', minimumFreshCreatesByNow: minimum });
  });
  it.each(['2026-10-09T08:59:59Z', '2026-10-09T20:00:00Z', '2026-10-09T04:59:59Z'])(
    'does not alert before noon or overnight at %s', async at => {
      const report = await summarizeNewsOperations(await cadenceInput(at));
      expect(report.failures).not.toContain('operations_delivery_cadence_deficit');
      expect(report.telegram.cadence).toMatchObject({ status: 'not_evaluated', minimumFreshCreatesByNow: null });
    });
  it.each([[3, 'deficit'], [8, 'within_tolerance']])(
    'checks the final confirmed receipt count after closing (%s)', async (creates, expected) => {
      const value = await cadenceInput('2026-10-09T20:27:00Z', creates);
      value.deliveryHeartbeat.finishedAt = '2026-10-09T19:55:00Z';
      const report = await summarizeNewsOperations(value);
      expect(report.failures.includes('operations_delivery_cadence_deficit')).toBe(expected === 'deficit');
      expect(report.telegram.cadence).toMatchObject({ status: expected, minimumFreshCreatesByNow: 8 });
      expect(report.telegram.freshAcknowledgedCreatesToday).toBe(creates);
      expect(report.externalWrites).toBe(0);
    });
  it('does not claim a final delivery shortfall without a valid receipt count', async () => {
    const value = await cadenceInput('2026-10-09T20:27:00Z', 3);
    value.dayStatus = null;
    value.readFailures = ['operations_day_metrics_read_failed'];
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toContain('operations_day_metrics_read_failed');
    expect(report.failures).not.toContain('operations_delivery_cadence_deficit');
    expect(report.telegram.cadence.status).toBe('not_evaluated');
  });
  it.each([
    ['2026-10-09T20:14:59.999Z', 'not_evaluated'],
    ['2026-10-09T20:15:00.000Z', 'deficit'],
  ])('keeps the 23:15 Moscow close cutoff independent of the preceding day (%s)', async (at, cadence) => {
    const value = await cadenceInput(at, 3);
    value.recentDayStatuses = [{ at: '2026-10-08T20:00:00Z',
      status: { ...value.dayStatus, editorialDay: '2026-10-08', minimum: 10, maximum: 20, deficitToMinimum: 7 } }];
    const report = await summarizeNewsOperations(value);
    expect(report.telegram.cadence.status).toBe(cadence);
    expect(report.telegram.previousFinalizedDay).toEqual({ day: '2026-10-08', status: 'below_minimum',
      minimum: 10, freshAcknowledgedCreates: 3 });
    expect(report.failures.includes('operations_delivery_cadence_deficit')).toBe(cadence === 'deficit');
  });
  it.each([
    ['valid', 'below_minimum'], ['met', 'minimum_met'], ['missing', 'not_evaluated'],
    ['failed', 'not_evaluated'], ['wrong_day', 'not_evaluated'], ['duplicate', 'not_evaluated'],
  ])('projects only the exact Moscow prior day after midnight (%s)', async (history, expected) => {
    const value = await cadenceInput('2026-10-09T21:00:00.000Z', 3);
    value.dayStatus.editorialDay = '2026-10-10';
    const previous = { at: '2026-10-08T21:00:00Z', status: { ...value.dayStatus, editorialDay: '2026-10-09' } };
    value.recentDayStatuses = [{ at: '2026-10-07T21:00:00Z', status: {
      ...previous.status, editorialDay: '2026-10-08', minimum: 10, maximum: 20, deficitToMinimum: 7 } }];
    if (history === 'met') Object.assign(previous.status, { freshCreates: 8, acknowledgedCreates: 8, deficitToMinimum: 0 });
    if (history === 'wrong_day') previous.status.editorialDay = '2026-10-08';
    if (history === 'failed') {
      previous.readFailed = true;
      previous.status = null;
      value.readFailures = ['operations_day_history_read_failed'];
    }
    if (history !== 'missing') value.recentDayStatuses.push(previous);
    if (history === 'duplicate') value.recentDayStatuses.push(previous);
    const report = await summarizeNewsOperations(value);
    expect(report.telegram.cadence.status).toBe('not_evaluated');
    expect(report.telegram.previousFinalizedDay).toEqual({ day: '2026-10-09', status: expected,
      minimum: expected === 'not_evaluated' ? null : 8,
      freshAcknowledgedCreates: history === 'valid' ? 3 : history === 'met' ? 8 : null });
    expect(report.failures).not.toContain('operations_delivery_cadence_deficit');
    expect(report.externalWrites).toBe(0);
  });
  it.each(['stale_heartbeat', 'missing_count', 'string_count', 'negative_count', 'eligible_work', 'unconfirmed',
    'budget_deferred', 'inconsistent_metrics', 'invalid_metrics', 'failed_read', 'quota', 'disabled'])(
    'does not infer a cadence failure from %s', async boundary => {
      const value = await cadenceInput();
      if (boundary === 'stale_heartbeat') value.deliveryHeartbeat.finishedAt = '2026-10-09T08:44:59Z';
      if (boundary === 'missing_count') delete value.deliveryHeartbeat.eligibleJobs;
      if (boundary === 'string_count') value.deliveryHeartbeat.eligibleJobs = '0';
      if (boundary === 'negative_count') value.deliveryHeartbeat.inspectedJobs = -1;
      if (boundary === 'eligible_work') value.deliveryHeartbeat.eligibleJobs = 1;
      if (boundary === 'unconfirmed') value.deliveryHeartbeat.heartbeatRecorded = false;
      if (boundary === 'budget_deferred') value.deliveryHeartbeat.budgetStopped = true;
      if (boundary === 'inconsistent_metrics') value.deliveryHeartbeat.dayStatus.acknowledgedCreates = 1;
      if (boundary === 'invalid_metrics') value.dayStatus.freshCreates = -1;
      if (boundary === 'failed_read') { value.dueRows = null; value.readFailures = ['operations_due_queue_read_failed']; }
      if (boundary === 'quota') value.preparationReport.stoppedReason = 'ai_quota_exceeded';
      if (boundary === 'disabled') disablePreparation(value);
      const report = await summarizeNewsOperations(value);
      expect(report.failures).not.toContain('operations_delivery_cadence_deficit');
      expect(report.telegram.cadence.status).toBe('not_evaluated');
    });
  it('separates actual receipts and supply deficit from enabled schedules without publishing private data', async () => {
    const report = await summarizeNewsOperations(await input());
    expect(report.status).toBe('supply_degraded'); expect(report.failures).toEqual([]);
    expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
    expect(report.telegram.freshAcknowledgedCreatesToday).toBe(3); expect(report.telegram.minimumDeficit).toBe(7);
    expect(report.preparation.admittedToday).toBe(0); expect(report.preparation.minimumDeficit).toBe(8);
    expect(report.public.sourceFailures).toEqual({ http_503: 1 });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(privateMarker); expect(serialized).not.toContain('remoteId');
    expect(serialized).not.toContain('SUPABASE_SERVICE_ROLE_KEY'); expect(serialized.length).toBeLessThan(10000);
  });
  it('fails stale preparation, profile and ledger checkpoints even if the schedule is enabled', async () => {
    const value = await input(), older = new Date(current.getTime() - 6 * 3600000 - 1);
    value.preparationReport.checkedAt = older.toISOString(); value.profile = await makeDailyApprovedPayload([], older);
    value.ledger = emptyDailyLedger(older);
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('failed');
    expect(report.failures).toEqual(expect.arrayContaining(['operations_preparation_stale', 'operations_profile_stale', 'operations_ledger_stale']));
  });
  it('treats a confirmed fresh draft cap as deferred while preserving unmet supply and delivery warnings', async () => {
    const value = await cappedDraftInput();
    value.pacingRow = { id: null, state: null }; value.supplyCandidateCount = 0;
    value.supply = { schemaVersion: 1, checkedAt: value.current.toISOString(), candidateCount: 0,
      readyNow: 0, readyByClose: 0, ambiguous: 0, ambiguousFingerprint: null, acknowledged: 0, inflight: 0, missing: 0, stale: 0 };
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.status).toBe('supply_degraded');
    expect(report.preparation).toMatchObject({ budgetDeferred: true, budgetDeferredReason: 'ai_daily_candidate_budget_exhausted',
      providerStop: null, quotaCooldown: false, admittedToday: 0, minimum: 8, minimumDeficit: 8 });
    expect(report.preparation.lastRunCounts).toMatchObject({ draftRequestsToday: 70, reservedAiCallsToday: 78, aiCalls: 0 });
    expect(report.warnings).toEqual(['operations_delivery_reserve_shortfall']);
    expect(report.telegram.reserve.status).toBe('shortfall');
    expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
  });
  it.each(['below_cap', 'string_cap', 'over_cap', 'ledger_below_cap', 'ledger_reserved_mismatch', 'missing_ledger_budget', 'reserved_below_drafts',
    'reserved_above_limit', 'unconfirmed_report', 'unconfirmed_attempt', 'invalid_report', 'future_report', 'missing_attempt', 'mismatched_reason',
    'mismatched_status', 'future_attempt', 'stale_attempt', 'unrelated_report', 'previous_day'])(
    'does not hide a claimed daily draft stop with %s evidence', async boundary => {
      const value = await cappedDraftInput();
      if (boundary === 'below_cap') value.preparationReport.draftRequestsToday = DAILY_NEWS_LIMITS.draftRequestsPerDay - 1;
      if (boundary === 'string_cap') value.preparationReport.draftRequestsToday = String(DAILY_NEWS_LIMITS.draftRequestsPerDay);
      if (boundary === 'over_cap') value.preparationReport.draftRequestsToday = DAILY_NEWS_LIMITS.draftRequestsPerDay + 1;
      if (boundary === 'ledger_below_cap') value.ledger.inferenceBudgets[0].draftRequests = DAILY_NEWS_LIMITS.draftRequestsPerDay - 1;
      if (boundary === 'ledger_reserved_mismatch') value.ledger.inferenceBudgets[0].reservedCalls++;
      if (boundary === 'missing_ledger_budget') value.ledger.inferenceBudgets = [];
      if (boundary === 'reserved_below_drafts') value.preparationReport.reservedAiCallsToday = DAILY_NEWS_LIMITS.draftRequestsPerDay - 1;
      if (boundary === 'reserved_above_limit') value.preparationReport.reservedAiCallsToday = 81;
      if (boundary === 'unconfirmed_report') value.preparationReport.publicationConfirmed = false;
      if (boundary === 'unconfirmed_attempt') value.preparationAttempt.publicationConfirmed = false;
      if (boundary === 'invalid_report') value.preparationReport.schemaVersion = 99;
      if (boundary === 'future_report') value.preparationReport.checkedAt = '2026-10-09T18:24:00Z';
      if (boundary === 'missing_attempt') value.preparationAttempt = null;
      if (boundary === 'mismatched_reason') value.preparationAttempt.reason = 'ai_request_unavailable';
      if (boundary === 'mismatched_status') value.preparationAttempt.status = 'degraded';
      if (boundary === 'future_attempt') value.preparationAttempt.finishedAt = '2026-10-09T18:24:00Z';
      if (boundary === 'stale_attempt') value.preparationAttempt.startedAt = value.preparationAttempt.finishedAt = '2026-10-09T16:00:00Z';
      if (boundary === 'unrelated_report') value.preparationReport.checkedAt = '2026-10-09T18:17:59Z';
      if (boundary === 'previous_day') { value.preparationReport.checkedAt = '2026-10-08T18:18:09.757Z';
        value.preparationAttempt.startedAt = '2026-10-08T18:18:00.579Z'; value.preparationAttempt.finishedAt = '2026-10-08T18:18:10.160Z'; }
      const report = await summarizeNewsOperations(value);
      expect(report.failures).toContain('operations_preparation_degraded');
      expect(report.preparation).toMatchObject({ budgetDeferred: false, budgetDeferredReason: null,
        providerStop: 'ai_daily_candidate_budget_exhausted' });
    });
  it('preserves genuine provider quota and delivery failures even at the daily draft cap', async () => {
    const value = await cappedDraftInput(); value.deliveryHeartbeat.status = 'blocked';
    const deliveryBlocked = await summarizeNewsOperations(value);
    expect(deliveryBlocked.preparation.budgetDeferred).toBe(true);
    expect(deliveryBlocked.failures).toEqual(['operations_delivery_blocked']);
    value.preparationReport.stoppedReason = 'ai_quota_exceeded';
    Object.assign(value.preparationAttempt, { status: 'provider_quota_cooldown', reason: 'ai_quota_exceeded',
      publicationConfirmed: false, retryAfterAt: '2026-10-10T00:00:00.000Z' });
    const quota = await summarizeNewsOperations(value);
    expect(quota.failures).toEqual(expect.arrayContaining(['operations_preparation_degraded', 'operations_delivery_blocked']));
    expect(quota.preparation).toMatchObject({ budgetDeferred: false, quotaCooldown: true, providerStop: 'ai_quota_exceeded' });
  });
  it.each([70, 75, 79])('recognizes a proven hard draft cap with %i reserved calls below the AI cap', async reservedCalls => {
    const value = await cappedDraftInput();
    value.ledger.inferenceBudgets[0].reservedCalls = value.preparationReport.reservedAiCallsToday = reservedCalls;
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.preparation.budgetDeferred).toBe(true);
    expect(report.preparation.inferenceBudget.nextEligibility.draft).toEqual({ allowed: false,
      reason: 'ai_daily_candidate_budget_exhausted', nextEligibleAt: null });
  });
  it('recognizes the confirmed hard 80-call stop independently of the draft cap', async () => {
    const value = await cappedDraftInput(), budget = value.ledger.inferenceBudgets[0];
    budget.draftRequests = value.preparationReport.draftRequestsToday = 55;
    budget.reservedCalls = value.preparationReport.reservedAiCallsToday = 80;
    value.preparationReport.stoppedReason = value.preparationAttempt.reason = 'ai_daily_budget_exhausted';
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]);
    expect(report.preparation).toMatchObject({ budgetDeferred: true, budgetDeferredReason: 'ai_daily_budget_exhausted',
      providerStop: null, quotaCooldown: false, retryAfterAt: null });
    expect(report.preparation.inferenceBudget.nextEligibility.review).toEqual({ allowed: false,
      reason: 'ai_daily_budget_exhausted', nextEligibleAt: null });
  });
  it.each([{ phase: 'draft', reservedCalls: 30 }, { phase: 'review', reservedCalls: 43 }])(
    'accepts a proven future $phase budget release while preserving supply status', async scenario => {
      const value = await deferredBudgetInput(scenario), report = await summarizeNewsOperations(value);
      expect(report.failures).toEqual([]); expect(report.status).toBe('supply_degraded');
      expect(report.preparation).toMatchObject({ budgetDeferred: true, budgetDeferredReason: value.preparationReport.stoppedReason,
        retryAfterAt: value.preparationReport.retryAfterAt, providerStop: null, quotaCooldown: false });
      expect(report.preparation.inferenceBudget).toMatchObject({ day: '2026-10-09', reservedCalls: scenario.reservedCalls,
        draftRequests: 24, releasedBudget: { aiCalls: 43, draftRequests: 24 } });
      expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
    });
  it('recomputes the still-blocking draft gate after the call release occurs first', async () => {
    const value = await deferredBudgetInput({ reservedCalls: 55, draftRequests: 40,
      reportAt: '2026-10-09T09:40:00.000Z', currentAt: '2026-10-09T09:50:00.000Z' });
    expect(value.preparationReport.stoppedReason).toBe('ai_daily_budget_deferred');
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.preparation.budgetDeferred).toBe(true);
    expect(report.preparation.inferenceBudget.nextEligibility.draft).toEqual({ allowed: false,
      reason: 'ai_daily_candidate_budget_deferred', nextEligibleAt: '2026-10-09T10:03:00.000Z' });
  });
  it.each(['missing_gate', 'malformed_gate', 'wrong_phase', 'gate_allowed', 'gate_release', 'gate_reason', 'gate_retry',
    'report_day', 'report_status', 'report_reason', 'report_retry', 'attempt_status', 'attempt_reason', 'attempt_retry',
    'ledger_calls', 'ledger_drafts', 'missing_budget', 'unconfirmed_report', 'unconfirmed_attempt', 'capture_failure',
    'future_report', 'unrelated_report', 'stale_attempt', 'stale_profile', 'stale_ledger', 'quota', 'http_429', 'provider_http',
    'ledger_read', 'profile_read', 'report_read', 'attempt_read'])(
    'keeps preparation failure for an unproven temporary budget stop: %s', async boundary => {
      const value = await deferredBudgetInput();
      if (boundary === 'missing_gate') delete value.preparationReport.inferenceBudget;
      if (boundary === 'malformed_gate') value.preparationReport.inferenceBudget = privateMarker;
      if (boundary === 'wrong_phase') value.preparationReport.inferenceBudget.phase = privateMarker;
      if (boundary === 'gate_allowed') value.preparationReport.inferenceBudget.allowed = true;
      if (boundary === 'gate_release') value.preparationReport.inferenceBudget.releasedCalls++;
      if (boundary === 'gate_reason') value.preparationReport.inferenceBudget.reason = privateMarker;
      if (boundary === 'gate_retry') value.preparationReport.inferenceBudget.nextEligibleAt = '2026-10-09T07:00:00.000Z';
      if (boundary === 'report_day') value.preparationReport.day = '2026-10-08';
      if (boundary === 'report_status') value.preparationReport.status = 'provider_degraded';
      if (boundary === 'report_reason') value.preparationReport.stoppedReason = null;
      if (boundary === 'report_retry') value.preparationReport.retryAfterAt = null;
      if (boundary === 'attempt_status') value.preparationAttempt.status = 'provider_degraded';
      if (boundary === 'attempt_reason') value.preparationAttempt.reason = 'ai_quota_exceeded';
      if (boundary === 'attempt_retry') value.preparationAttempt.retryAfterAt = '2026-10-09T07:00:00.000Z';
      if (boundary === 'ledger_calls') value.ledger.inferenceBudgets[0].reservedCalls++;
      if (boundary === 'ledger_drafts') value.ledger.inferenceBudgets[0].draftRequests++;
      if (boundary === 'missing_budget') value.ledger.inferenceBudgets = [];
      if (boundary === 'unconfirmed_report') value.preparationReport.publicationConfirmed = false;
      if (boundary === 'unconfirmed_attempt') value.preparationAttempt.publicationConfirmed = false;
      if (boundary === 'capture_failure') { value.feed = null; value.readFailures = ['operations_public_feed_read_failed'];
        value.preparationReport.publicationConfirmed = false; value.preparationAttempt.publicationConfirmed = false; }
      if (boundary === 'future_report') value.preparationReport.checkedAt = '2026-10-09T06:02:00.000Z';
      if (boundary === 'unrelated_report') value.preparationReport.checkedAt = '2026-10-09T05:59:59.999Z';
      if (boundary === 'stale_attempt') value.preparationAttempt.startedAt = value.preparationAttempt.finishedAt = '2026-10-09T04:00:00.000Z';
      if (boundary === 'stale_profile') value.profile = await makeDailyApprovedPayload([], new Date('2026-10-08T23:00:00.000Z'));
      if (boundary === 'stale_ledger') value.ledger.updatedAt = '2026-10-08T23:00:00.000Z';
      if (boundary === 'quota' || boundary === 'http_429') value.ledger.providerStop = {
        reason: boundary === 'quota' ? 'ai_quota_exceeded' : 'ai_http_429', retryAfterAt: '2026-10-10T00:00:00.000Z', httpStatus: 429 };
      if (boundary === 'provider_http') value.preparationReport.providerHttpStatus = 429;
      const failedReads = { ledger_read: 'operations_ledger_read_failed', profile_read: 'operations_profile_read_failed',
        report_read: 'operations_preparation_report_read_failed', attempt_read: 'operations_preparation_attempt_read_failed' };
      if (failedReads[boundary]) value.readFailures = [failedReads[boundary]];
      const report = await summarizeNewsOperations(value);
      expect(report.failures).toContain('operations_preparation_degraded');
      expect(report.preparation.budgetDeferred).toBe(false);
      if (boundary === 'capture_failure') expect(report.failures).toContain('operations_public_feed_read_failed');
      if (boundary === 'quota' || boundary === 'http_429') expect(report.preparation.providerStop).toBe(value.ledger.providerStop.reason);
      expect(JSON.stringify(report)).not.toContain(privateMarker);
    });
  it.each(['2026-10-09T06:12:00.000Z', '2026-10-09T06:13:00.000Z', '2026-10-09T06:57:00.000Z'])(
    'allows the next preparation schedule to resume after the confirmed release at %s', async currentAt => {
      const value = await deferredBudgetInput({ currentAt }), report = await summarizeNewsOperations(value);
      expect(report.preparation.budgetDeferred).toBe(true); expect(report.failures).toEqual([]);
      expect(report.preparation.retryAfterAt).toBe('2026-10-09T06:12:00.000Z');
      expect(report.preparation.inferenceBudget.nextEligibility.draft).toEqual({ allowed: true, reason: null, nextEligibleAt: null });
    });
  it.each(['2026-10-09T06:57:00.001Z', '2026-10-09T07:00:00.000Z'])(
    'alerts when preparation has not resumed more than 45 minutes after release at %s', async currentAt => {
      const value = await deferredBudgetInput({ currentAt }), report = await summarizeNewsOperations(value);
      expect(report.preparation.budgetDeferred).toBe(false);
      expect(report.failures).toEqual(['operations_preparation_retry_overdue', 'operations_preparation_degraded']);
      expect(report.preparation.inferenceBudget.nextEligibility.draft).toEqual({ allowed: true, reason: null, nextEligibleAt: null });
    });
  it('allows more requests after 14 MSK with the observed 40 drafts and 47 calls', async () => {
    const value = await input(new Date('2026-11-11T11:01:00.000Z')); value.dayStatus.editorialDay = '2026-11-11';
    value.ledger.inferenceBudgets = [{ day: '2026-11-11', reservedCalls: 47, draftRequests: 40 }];
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]);
    expect(report.preparation.inferenceBudget).toEqual({ day: '2026-11-11', reservedCalls: 47, draftRequests: 40,
      releasedBudget: { aiCalls: 60, draftRequests: 45 }, nextEligibility: {
        draft: { allowed: true, reason: null, nextEligibleAt: null }, review: { allowed: true, reason: null, nextEligibleAt: null } } });
  });
  it('accepts a UTC budget deferral only with a matching ledger reservation and reset', async () => {
    const value = await deferredBudgetInput({ reservedCalls: 47, draftRequests: 36,
      reportAt: '2026-10-09T09:00:00.000Z', currentAt: '2026-10-09T09:01:00.000Z' });
    const usage = { draft: { calls: 22, inputTokens: 1400, outputTokens: 600 },
      review: { calls: 12, inputTokens: 4200, outputTokens: 600 } };
    const retryAfterAt = '2026-10-10T00:00:00.000Z';
    value.ledger.utcInferenceBudgets = [{ day: '2026-10-09', reservedCalls: 80, usage }];
    Object.assign(value.preparationReport, { stoppedReason: 'ai_utc_budget_exhausted', retryAfterAt,
      utcBudgetObservedAt: value.preparationReport.checkedAt,
      utcInferenceBudget: { day: '2026-10-09', reservedCalls: 80, maximum: 80, remainingCalls: 0, nextEligibleAt: retryAfterAt } });
    Object.assign(value.preparationAttempt, { reason: 'ai_utc_budget_exhausted', retryAfterAt });
    const report = await summarizeNewsOperations(value);
    expect(report.preparation).toMatchObject({ budgetDeferred: true, quotaCooldown: false, retryAfterAt,
      utcInferenceBudget: { remainingCalls: 0, usage } });
    expect(report.failures).not.toContain('operations_preparation_degraded');
    value.preparationReport.utcInferenceBudget.reservedCalls = 79;
    const invalid = await summarizeNewsOperations(value);
    expect(invalid.preparation.budgetDeferred).toBe(false);
    expect(invalid.failures).toContain('operations_preparation_degraded');
  });
  it('retains a confirmed per-run request budget stop with its real provider_degraded attempt', async () => {
    const value = await input();
    Object.assign(value.preparationReport, { stoppedReason: 'ai_request_budget_exhausted', status: 'provider_degraded' });
    value.preparationAttempt = completedPreparationAttempt(current.toISOString(), { status: 'provider_degraded',
      reason: 'ai_request_budget_exhausted' });
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.status).toBe('supply_degraded');
    expect(report.preparation).toMatchObject({ budgetDeferred: false, quotaCooldown: false,
      providerStop: 'ai_request_budget_exhausted' });
  });
  it('keeps the observed cadence deficit actionable during a proven temporary budget wait', async () => {
    const value = await cadenceInput('2026-10-09T09:01:00.000Z', 0);
    const budget = await deferredBudgetInput({ reservedCalls: 47, draftRequests: 36,
      reportAt: '2026-10-09T09:00:00.000Z', currentAt: '2026-10-09T09:01:00.000Z' });
    Object.assign(value, { profile: budget.profile, ledger: budget.ledger,
      preparationReport: budget.preparationReport, preparationAttempt: budget.preparationAttempt });
    const report = await summarizeNewsOperations(value);
    expect(report.preparation.budgetDeferred).toBe(true);
    expect(report.failures).toEqual(['operations_delivery_cadence_deficit']);
    expect(report.telegram.cadence.status).toBe('deficit');
  });
  it('keeps empty reserve failure and shortfall warning during a proven temporary budget wait', async () => {
    const value = await overdueInput('2026-10-09T09:18:00.000Z'); value.dueRows = [];
    const budget = await deferredBudgetInput({ reservedCalls: 47, draftRequests: 37,
      reportAt: '2026-10-09T09:17:00.000Z', currentAt: '2026-10-09T09:18:00.000Z' });
    Object.assign(value, { profile: budget.profile, ledger: budget.ledger,
      preparationReport: budget.preparationReport, preparationAttempt: budget.preparationAttempt });
    Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 });
    const report = await summarizeNewsOperations(value);
    expect(report.preparation.budgetDeferred).toBe(true);
    expect(report.failures).toEqual(['operations_delivery_reserve_empty']);
    expect(report.warnings).toEqual(['operations_delivery_reserve_shortfall']);
    expect(report.telegram.reserve.status).toBe('empty');
  });
  it.each([[90 * 60000 - 1, false], [90 * 60000, false], [90 * 60000 + 1, true]])(
    'checks preparation attempts independently of fresh publication state at age %i ms', async (age, stale) => {
      const value = await input();
      value.preparationAttempt = completedPreparationAttempt(new Date(current.getTime() - age).toISOString());
      const report = await summarizeNewsOperations(value);
      expect(report.failures).toEqual(stale ? ['operations_preparation_attempt_stale'] : []);
      expect(report.preparation.lastRunAt).toBe(current.toISOString());
      expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
    });
  it.each([[6 * 3600000, false], [6 * 3600000 + 1, true]])(
    'retains the six-hour publication threshold with a fresh preparation attempt at age %i ms', async (age, stale) => {
      const value = await input(), older = new Date(current.getTime() - age);
      value.preparationReport.checkedAt = older.toISOString(); value.profile = await makeDailyApprovedPayload([], older);
      value.ledger = emptyDailyLedger(older); value.preparationAttempt = completedPreparationAttempt(current.toISOString());
      const report = await summarizeNewsOperations(value);
      expect(report.failures).toEqual(stale
        ? ['operations_preparation_stale', 'operations_profile_stale', 'operations_ledger_stale'] : []);
    });
  it.each(['provider_quota_cooldown', 'provider_degraded'])(
    'flags a stopped preparation heartbeat during %s while preserving quota publication semantics', async status => {
      const value = await input(), older = new Date(current.getTime() - 8 * 3600000);
      value.preparationReport.checkedAt = older.toISOString(); value.preparationReport.stoppedReason = 'ai_quota_exceeded';
      value.profile = await makeDailyApprovedPayload([], older); value.ledger = emptyDailyLedger(older);
      value.preparationAttempt = completedPreparationAttempt(new Date(current.getTime() - 100 * 60000).toISOString(), {
        status, reason: 'ai_quota_exceeded', publicationConfirmed: false,
        retryAfterAt: status === 'provider_quota_cooldown' ? '2026-10-02T00:00:00.000Z' : null });
      const report = await summarizeNewsOperations(value);
      expect(report.preparation.quotaCooldown).toBe(true);
      expect(report.preparation.retryAfterAt).toBe('2026-10-02T00:00:00.000Z');
      expect(report.failures).toEqual(['operations_preparation_attempt_stale', 'operations_preparation_degraded']);
    });
  it('does not require a new heartbeat from explicitly disabled preparation', async () => {
    const value = disablePreparation(await input());
    value.preparationAttempt = completedPreparationAttempt(new Date(current.getTime() - 2 * 3600000).toISOString());
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.status).toBe('preparation_disabled');
  });
  it.each([['2026-09-28T10:00:00Z', 'outside_authorized_window'], ['2027-09-30T10:00:00Z', 'delivery_only']])(
    'does not require preparation attempts outside the authorized admission window at %s', async (at, status) => {
      const value = await input(new Date(at)); value.dayStatus.editorialDay = at.slice(0, 10);
      value.preparationAttempt = completedPreparationAttempt(new Date(Date.parse(at) - 2 * 3600000).toISOString());
      const report = await summarizeNewsOperations(value);
      expect(report.failures).not.toContain('operations_preparation_attempt_stale');
      expect(report.status).toBe(status);
    });
  it.each([null, undefined])('retains legacy checkpoint compatibility when the optional attempt is %s', async preparationAttempt => {
    const report = await summarizeNewsOperations({ ...await input(), preparationAttempt });
    expect(report.failures).toEqual([]); expect(report.preparation.lastRunAt).toBe(current.toISOString());
  });
  it('uses a fresh quota attempt to distinguish an active cooldown from a stopped preparation schedule', async () => {
    const value = await input(), older = new Date(current.getTime() - 8 * 3600000);
    value.preparationReport.checkedAt = older.toISOString(); value.preparationReport.stoppedReason = 'ai_quota_exceeded';
    value.profile = await makeDailyApprovedPayload([], older); value.ledger = emptyDailyLedger(older);
    value.preparationAttempt = { schemaVersion: 1, startedAt: current.toISOString(), finishedAt: current.toISOString(),
      status: 'provider_quota_cooldown', reason: 'ai_quota_exceeded', publicationConfirmed: false, retryAfterAt: '2026-10-02T00:00:00.000Z' };
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('failed'); expect(report.failures).toEqual(['operations_preparation_degraded']);
    expect(report.preparation.quotaCooldown).toBe(true); expect(report.preparation.providerStop).toBe('ai_quota_exceeded');
    expect(report.preparation.retryAfterAt).toBe('2026-10-02T00:00:00.000Z');
    // The first completed run can record quota exhaustion before the later cooldown-only run.
    value.preparationAttempt.status = 'provider_degraded'; value.preparationAttempt.retryAfterAt = null;
    expect((await summarizeNewsOperations(value)).preparation.quotaCooldown).toBe(true);
  });
  it.each(['old', 'expired', 'extended', 'unrelated', 'invalid'])(
    'does not hide stale checkpoints behind a %s preparation attempt', async boundary => {
      const value = await input(), older = new Date(current.getTime() - 8 * 3600000);
      value.preparationReport.checkedAt = older.toISOString(); value.profile = await makeDailyApprovedPayload([], older);
      value.ledger = emptyDailyLedger(older);
      value.preparationAttempt = { schemaVersion: 1, startedAt: current.toISOString(), finishedAt: current.toISOString(),
        status: 'provider_quota_cooldown', reason: 'ai_quota_exceeded', publicationConfirmed: false, retryAfterAt: '2026-10-02T00:00:00.000Z' };
      if (boundary === 'old') value.preparationAttempt.startedAt = value.preparationAttempt.finishedAt = older.toISOString();
      if (boundary === 'expired') value.preparationAttempt.retryAfterAt = '2026-10-01T00:00:00.000Z';
      if (boundary === 'extended') value.preparationAttempt.retryAfterAt = '2026-10-03T00:00:00.000Z';
      if (boundary === 'unrelated') value.preparationAttempt.reason = 'daily_' + privateMarker.toLowerCase();
      if (boundary === 'invalid') value.preparationAttempt.finishedAt = privateMarker;
      const report = await summarizeNewsOperations(value);
      expect(report.preparation.quotaCooldown).toBe(false);
      expect(report.failures).toEqual(expect.arrayContaining(['operations_preparation_stale', 'operations_profile_stale', 'operations_ledger_stale']));
      if (boundary === 'expired') expect(report.failures).toContain('operations_preparation_retry_overdue');
      if (boundary === 'old') expect(report.failures).toContain('operations_preparation_attempt_stale');
      if (boundary === 'invalid') expect(report.failures).toContain('operations_preparation_attempt_invalid');
      expect(JSON.stringify(report).toLowerCase()).not.toContain(privateMarker.toLowerCase());
    });
  it('projects bounded candidate and AI counts with fixed held reason labels only', async () => {
    const value = await input();
    Object.assign(value.preparationReport, { newlyAccepted: 2, totalSourceDetails: 9, aiCalls: 8,
      reservedAiCallsToday: 40, draftRequestsToday: 25, heldCount: 4,
      held: [{ reason: 'daily_model_held', prompt: privateMarker }, { reason: 'daily_model_held' },
        { reason: 'daily_' + privateMarker.toLowerCase() }, { reason: privateMarker } ] });
    Object.assign(value.preparationReport.native, { maximumCandidateAttempts: 12, maximumAiCalls: 24,
      deterministicHeld: [{ reason: 'daily_existing_or_withdrawn', sourceId: privateMarker }] });
    const report = await summarizeNewsOperations(value);
    expect(report.preparation.lastRunCounts).toEqual({ newlyAccepted: 2, totalSourceDetails: 9, aiCalls: 8,
      reservedAiCallsToday: 40, draftRequestsToday: 25, heldCount: 4, maximumCandidateAttempts: 12,
      maximumAiCalls: 24, deterministicHeldCount: 1 });
    expect(report.preparation.heldReasons).toEqual({ daily_model_held: 2, other: 2 });
    expect(report.preparation.deterministicHeldReasons).toEqual({ daily_existing_or_withdrawn: 1 });
    expect(JSON.stringify(report).toLowerCase()).not.toContain(privateMarker.toLowerCase());
    value.preparationReport.aiCalls = 5000001; value.preparationReport.native.maximumAiCalls = privateMarker;
    value.preparationReport.held = Array(5001).fill({ reason: privateMarker });
    const invalid = await summarizeNewsOperations(value);
    expect(invalid.preparation.lastRunCounts.aiCalls).toBeNull();
    expect(invalid.preparation.lastRunCounts.maximumAiCalls).toBeNull(); expect(invalid.preparation.heldReasons).toBeNull();
  });
  it('projects validated cache status, daily reasons and repeated URL counts without private content', async () => {
    const value = await input(), draft = { text: privateMarker };
    value.ledger.reviewCache = [
      { key: '1'.repeat(64), sourceUrl: 'https://private.example/' + privateMarker, checkedAt: current.toISOString(),
        status: 'rejected', reason: 'daily_model_held', article: privateMarker },
      { key: '2'.repeat(64), sourceUrl: 'https://private.example/' + privateMarker + '?utm_source=private', checkedAt: current.toISOString(),
        status: 'draft', draft, draftSha256: await dailyNewsDigest(draft) },
      { key: '3'.repeat(64), sourceUrl: 'https://private.example/other', checkedAt: current.toISOString(),
        status: 'rejected', reason: 'daily_' + privateMarker.toLowerCase() },
      { key: '4'.repeat(64), sourceUrl: 'https://private.example/' + privateMarker, checkedAt: '2026-09-30T10:00:00.000Z',
        status: 'rejected', reason: 'daily_duplicate_topic' },
    ];
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]);
    expect(report.preparation.reviewCache).toEqual({ entries: 4, capacity: 120,
      statusCounts: { draft: 1, rejected: 3, accepted: 0 }, reasonCounts: { daily_model_held: 1, other: 1, daily_duplicate_topic: 1 },
      checkedTodayCount: 3, checkedTodayStatusCounts: { draft: 1, rejected: 2, accepted: 0 },
      checkedTodayReasonCounts: { daily_model_held: 1, other: 1 }, distinctSourceUrlCount: 2, repeatedUrlCount: 2,
      checkedTodayDistinctSourceUrlCount: 2, checkedTodayRepeatedUrlCount: 1,
      draftDiagnostics: { ungroundedDetailCounts: {}, protocolCounts: { legacy: 4 } },
      checkedTodayDraftDiagnostics: { ungroundedDetailCounts: {}, protocolCounts: { legacy: 3 } } });
    const serialized = JSON.stringify(report).toLowerCase();
    for (const secret of [privateMarker.toLowerCase(), 'private.example', '1'.repeat(64), '2'.repeat(64)])
      expect(serialized).not.toContain(secret);
    expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
  });
  it('retains the 120-entry cache boundary and refuses to summarize an invalid ledger', async () => {
    const value = await input();
    value.ledger.reviewCache = Array.from({ length: 120 }, (_, index) => ({ key: index.toString(16).padStart(64, '0'),
      sourceUrl: 'https://private.example/' + index, checkedAt: current.toISOString(), status: 'rejected', reason: privateMarker }));
    const valid = await summarizeNewsOperations(value);
    expect(valid.failures).toEqual([]); expect(valid.preparation.reviewCache.entries).toBe(120);
    expect(valid.preparation.reviewCache.reasonCounts).toEqual({ other: 120 });
    value.ledger.reviewCache.push({ ...value.ledger.reviewCache[0], key: 'f'.repeat(64) });
    const invalid = await summarizeNewsOperations(value);
    expect(invalid.failures).toContain('operations_checkpoint_missing_or_invalid');
    expect(invalid.preparation.reviewCache).toBeNull(); expect(invalid.preparation.inferenceBudget).toBeNull();
    expect(JSON.stringify(invalid)).not.toContain(privateMarker);
  });
  it.each(['schema', 'status', 'category', 'length', 'whitespace', 'language', 'identity', 'literal_evidence',
    'fact_shape', 'fact_total_length', 'evidence_reference', 'evidence_catalog', 'evidence_source_hash'])(
    'counts the fixed ungrounded detail %s without exposing any draft', async detailReason => {
      const value = await input(); value.preparationReport.draftProtocolVersion = 'literal-evidence-refs-v1';
      value.preparationReport.held = [{ reason: 'daily_draft_ungrounded', detailReason,
        protocolVersion: 'literal-evidence-refs-v1', draft: privateMarker, sourceUrl: privateMarker }];
      const report = await summarizeNewsOperations(value);
      expect(report.preparation.draftProtocolVersion).toBe('literal-evidence-refs-v1');
      expect(report.preparation.draftDiagnostics).toEqual({ ungroundedDetailCounts: { [detailReason]: 1 },
        protocolCounts: { 'literal-evidence-refs-v1': 1 } });
      expect(report.preparation.heldReasons).toEqual({ daily_draft_ungrounded: 1 });
      expect(JSON.stringify(report)).not.toContain(privateMarker);
    });
  it('keeps legacy ungrounded rows unspecified and excludes source preflight from AI protocol counts', async () => {
    const value = await input();
    value.preparationReport.held = [{ reason: 'daily_draft_ungrounded' }, { reason: 'daily_model_held' },
      { reason: 'daily_independent_review_rejected' }, { reason: 'daily_duplicate_topic' },
      { reason: 'daily_publication_date_unknown' }, { reason: 'daily_article_evidence_unavailable' }];
    value.preparationReport.native.deterministicHeld = [{ reason: 'daily_draft_ungrounded' },
      { reason: 'daily_source_not_approved' }];
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]); expect(report.preparation.draftProtocolVersion).toBe('legacy');
    expect(report.preparation.draftDiagnostics).toEqual({ ungroundedDetailCounts: { unspecified: 1 }, protocolCounts: { legacy: 4 } });
    expect(report.preparation.deterministicDraftDiagnostics).toEqual({ ungroundedDetailCounts: { unspecified: 1 },
      protocolCounts: { legacy: 1 } });
  });
  it('sanitizes attacker-controlled diagnostic labels in reports and fixed GitHub annotations', async () => {
    const value = await overdueInput('2026-10-09T19:50:00Z'); value.dueRows = [];
    Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 });
    value.preparationReport.draftProtocolVersion = { raw: privateMarker };
    value.preparationReport.held = [
      { reason: 'daily_draft_ungrounded', detailReason: privateMarker, protocolVersion: privateMarker, raw: privateMarker },
      { reason: 'daily_draft_ungrounded', detailReason: { text: privateMarker }, protocolVersion: [privateMarker] },
      { reason: 'daily_draft_ungrounded', detailReason: 'schema_' + privateMarker.toLowerCase() },
      { reason: 'daily_model_held', detailReason: 'identity', protocolVersion: 'literal-evidence-refs-v1' },
      { reason: 'daily_publication_date_unknown', detailReason: 'language' },
      { reason: privateMarker, detailReason: privateMarker, protocolVersion: 'literal-evidence-refs-v1' },
    ];
    value.preparationReport.native.deterministicHeld = [{ reason: 'daily_draft_ungrounded', detailReason: 'evidence_reference',
      protocolVersion: 'literal-evidence-refs-v1', sourceUrl: privateMarker },
    { reason: 'daily_draft_ungrounded', detailReason: null, protocolVersion: null }];
    const report = await summarizeNewsOperations(value), annotations = newsOperationsWorkflowWarnings(report, { GITHUB_ACTIONS: 'true' });
    expect(report.preparation.draftProtocolVersion).toBe('unspecified');
    expect(report.preparation.draftDiagnostics).toEqual({ ungroundedDetailCounts: { unspecified: 3 },
      protocolCounts: { unspecified: 2, legacy: 1, 'literal-evidence-refs-v1': 2 } });
    expect(report.preparation.deterministicDraftDiagnostics).toEqual({ ungroundedDetailCounts: { evidence_reference: 1, unspecified: 1 },
      protocolCounts: { 'literal-evidence-refs-v1': 1, unspecified: 1 } });
    expect(annotations).toHaveLength(1); expect(report.warnings).toEqual(['operations_delivery_reserve_shortfall']);
    expect(JSON.stringify({ report, annotations }).toLowerCase()).not.toContain(privateMarker.toLowerCase());
    expect(report.readonly).toBe(true); expect(report.externalWrites).toBe(0);
  });
  it('counts exact cache details separately for all retained rows and rows checked today', async () => {
    const value = await input();
    value.ledger.reviewCache = [
      { key: '1'.repeat(64), sourceUrl: 'https://private.example/one', checkedAt: current.toISOString(), status: 'rejected',
        reason: 'daily_draft_ungrounded', detailReason: 'identity', protocolVersion: 'literal-evidence-refs-v1' },
      { key: '2'.repeat(64), sourceUrl: 'https://private.example/two', checkedAt: current.toISOString(), status: 'rejected',
        reason: 'daily_draft_ungrounded', detailReason: 'length', protocolVersion: 'literal-evidence-refs-v1' },
      { key: '3'.repeat(64), sourceUrl: 'https://private.example/three', checkedAt: current.toISOString(), status: 'rejected',
        reason: 'daily_draft_ungrounded' },
      { key: '4'.repeat(64), sourceUrl: 'https://private.example/four', checkedAt: current.toISOString(), status: 'rejected',
        reason: 'daily_model_held', protocolVersion: 'literal-evidence-refs-v1' },
      { key: '5'.repeat(64), sourceUrl: 'https://private.example/five', checkedAt: '2026-09-30T10:00:00.000Z', status: 'rejected',
        reason: 'daily_draft_ungrounded', detailReason: 'literal_evidence', protocolVersion: 'literal-evidence-refs-v1' },
    ];
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual([]);
    expect(report.preparation.reviewCache.draftDiagnostics).toEqual({ ungroundedDetailCounts: {
      identity: 1, length: 1, unspecified: 1, literal_evidence: 1 }, protocolCounts: { 'literal-evidence-refs-v1': 4, legacy: 1 } });
    expect(report.preparation.reviewCache.checkedTodayDraftDiagnostics).toEqual({ ungroundedDetailCounts: {
      identity: 1, length: 1, unspecified: 1 }, protocolCounts: { 'literal-evidence-refs-v1': 3, legacy: 1 } });
    expect(JSON.stringify(report)).not.toContain('private.example');
  });
  it('handles malformed held rows without projecting labels or mistaking missing rows for AI attempts', async () => {
    const value = await input();
    value.preparationReport.held = [null, false, 0, privateMarker, [], {},
      { reason: 'daily_draft_ungrounded', detailReason: [], protocolVersion: {} },
      { reason: 'daily_article_evidence_unavailable' }];
    const report = await summarizeNewsOperations(value);
    expect(report.preparation.draftDiagnostics).toEqual({ ungroundedDetailCounts: { unspecified: 1 },
      protocolCounts: { unspecified: 1 } });
    expect(report.failures).toEqual([]); expect(JSON.stringify(report)).not.toContain(privateMarker);
  });
  it('bounds diagnostic arrays at the existing held-row limit and returns null for invalid shapes', async () => {
    const value = await input(), row = { reason: 'daily_draft_ungrounded', detailReason: 'schema', protocolVersion: 'literal-evidence-refs-v1' };
    value.preparationReport.held = Array(5000).fill(row);
    expect((await summarizeNewsOperations(value)).preparation.draftDiagnostics).toEqual({ ungroundedDetailCounts: { schema: 5000 },
      protocolCounts: { 'literal-evidence-refs-v1': 5000 } });
    for (const invalid of [Array(5001).fill(row), { raw: privateMarker }, null, privateMarker]) {
      value.preparationReport.held = invalid; value.preparationReport.native.deterministicHeld = invalid;
      const report = await summarizeNewsOperations(value);
      expect(report.preparation.draftDiagnostics).toBeNull(); expect(report.preparation.deterministicDraftDiagnostics).toBeNull();
      expect(JSON.stringify(report)).not.toContain(privateMarker);
    }
    disablePreparation(value); const disabled = await summarizeNewsOperations(value);
    expect(disabled.preparation.draftProtocolVersion).toBeNull(); expect(disabled.preparation.draftDiagnostics).toBeNull();
  });
  it.each(['quota', 'cadence', 'reserve', 'read_failed'])(
    'retains the existing %s signal when draft diagnostics are present', async scenario => {
      const value = scenario === 'cadence' ? await cadenceInput('2026-10-09T15:00:00Z', 3)
        : scenario === 'reserve' ? await overdueInput('2026-10-09T09:18:00Z') : await input();
      if (scenario === 'quota') value.preparationReport.stoppedReason = 'ai_quota_exceeded';
      if (scenario === 'reserve') { value.dueRows = []; Object.assign(value.supply, { readyNow: 0, readyByClose: 0, missing: 1 }); }
      if (scenario === 'read_failed') { value.dueRows = null; value.readFailures = ['operations_due_queue_read_failed']; }
      const baseline = await summarizeNewsOperations(value);
      value.preparationReport.draftProtocolVersion = 'literal-evidence-refs-v1';
      value.preparationReport.held = [{ reason: 'daily_draft_ungrounded', detailReason: 'evidence_reference',
        protocolVersion: 'literal-evidence-refs-v1', raw: privateMarker }];
      const report = await summarizeNewsOperations(value);
      expect(report.status).toBe('failed'); expect(report.failures).toEqual(baseline.failures); expect(report.warnings).toEqual(baseline.warnings);
      expect(report.preparation.draftDiagnostics.ungroundedDetailCounts).toEqual({ evidence_reference: 1 });
      expect(JSON.stringify(report)).not.toContain(privateMarker);
    });
  it('distinguishes a failed runtime read from a successfully read invalid queue or disabled destination', async () => {
    const value = await input(); value.dueRows = null; value.control = null;
    value.readFailures = ['operations_due_queue_read_failed', 'operations_destination_read_failed', privateMarker];
    const unavailable = await summarizeNewsOperations(value);
    expect(unavailable.failures).toEqual(['operations_destination_read_failed', 'operations_due_queue_read_failed']);
    expect(unavailable.status).toBe('failed'); expect(unavailable.telegram.dueJobs).toBeNull();
    expect(JSON.stringify(unavailable)).not.toContain(privateMarker);
    value.readFailures = [];
    const invalid = await summarizeNewsOperations(value);
    expect(invalid.failures).toEqual(expect.arrayContaining(['operations_due_queue_invalid', 'operations_destination_not_enabled']));
    expect(invalid.telegram.dueJobs).toBeNull();
  });
  it('fails absent checkpoints, a disabled worker and paused or unowned publication', async () => {
    const value = await input(); value.profile = null; value.ledger = null; value.preparationReport = null;
    value.workers.workers[0].flags.NEWS_AUTOMATION_ENABLED = 'false'; value.owner.nativeEnabled = false; value.control.paused = true;
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('failed'); expect(report.failures).toEqual(expect.arrayContaining([
      'operations_profile_missing_or_invalid', 'operations_checkpoint_missing_or_invalid', 'operations_preparation_checkpoint_missing',
      'operations_workers_not_enabled', 'operations_native_owner_not_enabled', 'operations_destination_not_enabled']));
  });
  it('excludes the night from delivery age both before and after the morning reopening', async () => {
    for (const at of [new Date('2026-10-01T04:00:00Z'), new Date('2026-10-01T05:01:00Z')]) {
      const value = await input(at); value.deliveryHeartbeat.finishedAt = '2026-09-30T19:00:00Z';
      const report = await summarizeNewsOperations(value); expect(report.failures).not.toContain('operations_delivery_stale');
    }
    expect(newsDeliveryCheckpointAge('2026-09-30T19:00:00Z', new Date('2026-10-01T10:00:00Z'))).toBe(6 * 3600000);
    const value = await input(new Date('2026-10-01T10:00:01Z')); value.deliveryHeartbeat.finishedAt = '2026-09-30T19:00:00Z';
    expect((await summarizeNewsOperations(value)).failures).toContain('operations_delivery_stale');
  });
  it('keeps checking Telegram delivery freshness after the former annual cutoff', async () => {
    const value = await input(new Date(DAILY_NEWS_WINDOW.endExclusive + 'T10:00:00Z'));
    value.preparationReport = null; value.profile = null; value.ledger = null;
    value.deliveryHeartbeat.finishedAt = '2027-09-29T18:59:59Z';
    value.dayStatus.editorialDay = DAILY_NEWS_WINDOW.endExclusive;
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual(['operations_delivery_stale']);
    expect(report.preparation).toMatchObject({ status: 'admission_window_ended', admittedToday: null, lastRunAt: null });
    expect(report.telegram.window).toMatchObject({ start: '2026-09-29T00:00:00+03:00', end: null });
  });
  it('checks empty supply and the previous day without current AI checkpoints after the annual cutoff', async () => {
    const value = await cadenceInput('2027-10-01T10:00:00Z', 2);
    Object.assign(value.dayStatus, { editorialDay: '2027-10-01' });
    value.deliveryHeartbeat.dayStatus.editorialDay = '2027-10-01';
    value.preparationReport = null; value.preparationAttempt = null; value.profile = null; value.ledger = null;
    value.recentDayStatuses = [{ at: '2027-09-30T10:00:00Z', status: { ...value.dayStatus, editorialDay: '2027-09-30' } }];
    value.pacingRow = { id: null, state: null };
    value.supplyCandidateCount = 0;
    value.supply = { schemaVersion: 1, checkedAt: value.current.toISOString(), candidateCount: 0, readyNow: 0, readyByClose: 0,
      ambiguous: 0, ambiguousFingerprint: null, acknowledged: 0, inflight: 0, missing: 0, stale: 0 };
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual(['operations_delivery_reserve_empty']);
    expect(report.warnings).toEqual(['operations_delivery_reserve_shortfall']);
    expect(report.telegram.reserve.status).toBe('empty');
    expect(report.telegram.previousFinalizedDay).toEqual({ day: '2027-09-30', status: 'below_minimum', minimum: 8, freshAcknowledgedCreates: 2 });
  });
  it('still reports a confirmed cadence gap after the yearly AI window', async () => {
    const value = await cadenceInput('2027-10-01T10:00:00Z');
    value.dayStatus.editorialDay = '2027-10-01';
    value.deliveryHeartbeat.dayStatus.editorialDay = '2027-10-01';
    value.preparationReport = null;
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual(['operations_delivery_cadence_deficit']);
    expect(report.telegram.cadence).toMatchObject({ status: 'deficit', minimumFreshCreatesByNow: 1 });
  });
  it('fails provider stops, blocked delivery and a different public release with safe fixed codes', async () => {
    const value = await input(); value.preparationReport.stoppedReason = 'ai_quota_exceeded'; value.deliveryHeartbeat.status = 'blocked';
    value.expectedHead = 'b'.repeat(40);
    const report = await summarizeNewsOperations(value);
    expect(report.failures).toEqual(expect.arrayContaining(['operations_preparation_degraded', 'operations_delivery_blocked', 'operations_public_release_mismatch']));
    expect(report.preparation.providerStop).toBe('ai_quota_exceeded');
  });
  it('projects only bounded confirmed daily create counts from historical read-only metrics', async () => {
    const value = await input(); value.recentDayStatuses = [{ at: '2026-09-30T10:00:00Z',
      status: { ...value.dayStatus, editorialDay: '2026-09-30', secret: privateMarker } }];
    const report = await summarizeNewsOperations(value);
    expect(report.telegram.acknowledgedPerDay).toEqual([
      { day: '2026-09-30', creates: 4, freshCreates: 3, photos: 2, freshPhotos: 2 },
      { day: '2026-10-01', creates: 4, freshCreates: 3, photos: 2, freshPhotos: 2 }]);
    expect(JSON.stringify(report)).not.toContain(privateMarker);
    value.recentDayStatuses.push(value.recentDayStatuses[0]);
    expect((await summarizeNewsOperations(value)).failures).toContain('operations_day_history_invalid');
  });
  it('retains a malformed historical metric even when a different historical read fails', async () => {
    const value = await input(); value.readFailures = ['operations_day_history_read_failed'];
    value.recentDayStatuses = [{ at: '2026-09-30T10:00:00Z', status: null, readFailed: true }];
    expect((await summarizeNewsOperations(value)).failures).toEqual(['operations_day_history_read_failed']);
    value.recentDayStatuses.push({ at: '2026-09-29T10:00:00Z', status: { invalid: privateMarker } });
    expect((await summarizeNewsOperations(value)).failures).toEqual(['operations_day_history_read_failed', 'operations_day_history_invalid']);
  });
  it('reports explicitly disabled preparation without fabricated checkpoints or zero admission counts', async () => {
    const value = disablePreparation(await input());
    value.profile = null; value.ledger = null; value.owner = null; value.preparationReport = null;
    value.recentDayStatuses = [{ at: '2026-09-30T10:00:00Z', status: { ...value.dayStatus, editorialDay: '2026-09-30' } }];
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('preparation_disabled'); expect(report.mode).toBe('delivery-only');
    expect(report.failures).toEqual([]); expect(report.enabledVerified).toBe(true);
    expect(report.preparation).toMatchObject({ enabled: false, status: 'preparation_disabled', reason: 'ai_quota_exceeded',
      lastRunAt: null, profileUpdatedAt: null, ledgerUpdatedAt: null, publishedHistorical: null, checkpointAccepted: null,
      admittedToday: null, minimumDeficit: null, acceptedPerDay: null, providerStop: 'ai_quota_exceeded' });
    expect(Object.values(report.preparation.sourceIntake)).toEqual([null, null, null, null, null]);
    expect(report.public.valid).toBe(true); expect(report.public.release).toBe(release);
    expect(report.telegram.freshAcknowledgedCreatesToday).toBe(3); expect(report.telegram.minimumDeficit).toBe(7);
    expect(report.telegram.acknowledgedPerDay).toHaveLength(2);
  });
  it('ignores stale private preparation reports and never infers quota exhaustion from them', async () => {
    const value = disablePreparation(await input(), privateMarker);
    value.preparationReport.stoppedReason = 'ai_quota_exceeded'; value.preparationReport.checkedAt = '2020-01-01T00:00:00Z';
    value.owner.nativeEnabled = false;
    const report = await summarizeNewsOperations(value);
    expect(report.status).toBe('preparation_disabled'); expect(report.failures).toEqual([]);
    expect(report.preparation.reason).toBe('disabled_by_configuration'); expect(report.preparation.providerStop).toBeNull();
    expect(JSON.stringify(report)).not.toContain(privateMarker); expect(JSON.stringify(report)).not.toContain('2020-01-01');
  });
  it.each(['destination', 'heartbeat', 'release', 'metrics', 'history', 'workers'])(
    'retains the %s failure while preparation is disabled', async boundary => {
      const value = disablePreparation(await input());
      const codes = { destination: 'operations_destination_not_enabled', heartbeat: 'operations_delivery_checkpoint_missing',
        release: 'operations_public_release_mismatch', metrics: 'operations_day_metrics_invalid',
        history: 'operations_day_history_invalid', workers: 'operations_workers_not_enabled' };
      if (boundary === 'destination') value.control.paused = true;
      if (boundary === 'heartbeat') value.deliveryHeartbeat = null;
      if (boundary === 'release') value.expectedHead = 'b'.repeat(40);
      if (boundary === 'metrics') value.dayStatus = null;
      if (boundary === 'history') value.recentDayStatuses = [{ at: current.toISOString(), status: value.dayStatus }];
      if (boundary === 'workers') value.workers.workers[0].flags.NEWS_AUTOMATION_BOOTSTRAP = 'true';
      const report = await summarizeNewsOperations(value);
      expect(report.status).toBe('failed'); expect(report.failures).toContain(codes[boundary]);
      expect(report.preparation.status).toBe('preparation_disabled');
    });
  it.each(['2026-10-03T00:00:00Z', '2026-10-03T03:00:00.000+03:00', '2026-02-30T00:00:00.000Z', privateMarker])(
    'does not expose a noncanonical resume timestamp: %s', async timestamp => {
      const value = disablePreparation(await input()); value.autoResumeEnabled = true; value.resumeScheduledAt = timestamp;
      const report = await summarizeNewsOperations(value);
      expect(report.resumeScheduledAt).toBeNull(); expect(JSON.stringify(report)).not.toContain(privateMarker);
    });
});

describe('read-only operations report network boundaries', () => {
  const runtimeOrigin = 'https://isolated-test.supabase.co';
  it('retries transient runtime GET/RPC reads with bounded backoff and preserves the final empty queue', async () => {
    for (const [path, method, first] of [
      ['/rest/v1/admin_audit_log', 'GET', async () => { throw new TypeError('fetch failed ' + privateMarker); }],
      ['/rest/v1/rpc/read_due_literary_news_runtime_posts', 'POST', async () => Response.json({ message: privateMarker }, { status: 503 })],
      ['/rest/v1/rpc/literary_news_operations_supply', 'POST', async () => Response.json({ message: privateMarker }, { status: 503 })],
      ['/rest/v1/rpc/literary_news_delivery_day_status', 'POST', async () => Response.json({ message: privateMarker }, { status: 429, headers: { 'retry-after': '1' } })],
    ]) {
      const fetchImpl = vi.fn().mockImplementationOnce(first).mockResolvedValueOnce(Response.json([])), sleep = vi.fn();
      const response = await createNewsOperationsRuntimeReadFetch(runtimeOrigin, fetchImpl, { sleep })(runtimeOrigin + path, { method });
      expect(await response.json()).toEqual([]); expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(path.endsWith('day_status') ? 1000 : 250);
      expect(fetchImpl.mock.calls.every(([url, options]) => url === runtimeOrigin + path && options.method === method
        && options.redirect === 'error')).toBe(true);
    }
  });
  it('stops after three transient attempts and does not retry longer server cooldowns', async () => {
    const sleep = vi.fn(), fetchImpl = vi.fn(async () => Response.json({ message: privateMarker }, { status: 503 }));
    const response = await createNewsOperationsRuntimeReadFetch(runtimeOrigin, fetchImpl, { sleep })(runtimeOrigin + '/rest/v1/admin_audit_log');
    expect(response.status).toBe(503); expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[250], [500]]);
    const cooldown = vi.fn(async () => Response.json({}, { status: 429, headers: { 'retry-after': '60' } }));
    await createNewsOperationsRuntimeReadFetch(runtimeOrigin, cooldown, { sleep })(runtimeOrigin + '/rest/v1/admin_audit_log');
    expect(cooldown).toHaveBeenCalledTimes(1);
  });
  it.each([200, 400, 401, 403, 404, 402])('does not retry invalid shapes or permanent HTTP %s failures', async status => {
    const fetchImpl = vi.fn(async () => Response.json({ invalid: privateMarker }, { status })), sleep = vi.fn();
    await createNewsOperationsRuntimeReadFetch(runtimeOrigin, fetchImpl, { sleep })(runtimeOrigin + '/rest/v1/rpc/read_due_literary_news_runtime_posts', { method: 'POST' });
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(sleep).not.toHaveBeenCalled();
  });
  it('preserves quota and endpoint fences and never retries a mutation', async () => {
    const fetchImpl = vi.fn(async () => Response.json({}, { status: 503 })), sleep = vi.fn();
    const read = createNewsOperationsRuntimeReadFetch(runtimeOrigin, fetchImpl, { sleep });
    await read(runtimeOrigin + '/rest/v1/rpc/compare_append_literary_news_runtime', { method: 'POST' });
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(sleep).not.toHaveBeenCalled();
    await expect(read('https://untrusted.example/rest/v1/admin_audit_log')).rejects.toThrow('delivery_network_rejected');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const quotaFetch = vi.fn(async () => Response.json({}, { status: 402 }));
    const quotaRead = createNewsOperationsRuntimeReadFetch(runtimeOrigin, quotaFetch, { sleep });
    await quotaRead(runtimeOrigin + '/rest/v1/admin_audit_log');
    await expect(quotaRead(runtimeOrigin + '/rest/v1/admin_audit_log')).rejects.toThrow('runtime_quota_exceeded');
    expect(quotaFetch).toHaveBeenCalledTimes(1);
  });
  it('reads only the fixed KV checkpoint with GET and rejects body overflow', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ checkedAt: current.toISOString() }));
    const read = createNewsOperationsReportReader({ accountId: 'a'.repeat(32), apiToken: 'isolated-token', fetchImpl });
    await read(); expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(new URL(url).origin).toBe('https://api.cloudflare.com');
    expect(new URL(url).pathname.endsWith('/values/literary-news%3Av1%3Adaily-automation%3Anative-report')).toBe(true);
    expect(options.method).toBe('GET'); expect(options.redirect).toBe('error');
    await createNewsOperationsReportReader({ accountId: 'a'.repeat(32), apiToken: 'isolated-token', fetchImpl, kind: 'attempt' })();
    expect(new URL(fetchImpl.mock.calls[1][0]).pathname.endsWith('/values/literary-news%3Av1%3Adaily-automation%3Anative-attempt')).toBe(true);
    expect(() => createNewsOperationsReportReader({ accountId: 'a'.repeat(32), apiToken: 'isolated-token', fetchImpl, kind: privateMarker }))
      .toThrow('operations_endpoint_rejected');
    await expect(createNewsOperationsReportReader({ accountId: 'a'.repeat(32), apiToken: 'isolated-token',
      fetchImpl: async () => new Response('x'.repeat(65537)) })()).rejects.toThrow('operations_report_too_large');
  });
  it.each([
    { label: 'default full mode' },
    { label: 'auto-resume without an explicit preparation false flag', autoResume: 'true' },
    { label: 'explicit full mode with auto-resume', preparation: 'true', autoResume: 'true' },
  ])('keeps $label strict before private KV or Supabase reads', async scenario => {
    const fetchImpl = vi.fn(async () => Response.json({ success: true, result: { bindings: [
      { name: 'NEWS_AUTOMATION_ENABLED', type: 'plain_text', text: 'false' },
      { name: 'NEWS_AUTOMATION_BOOTSTRAP', type: 'plain_text', text: 'false' },
      { name: 'NEWS_AUTOMATION_WRITER', type: 'plain_text', text: 'native' }] } }));
    await expect(checkNewsOperations({ env: { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'isolated-token',
      LITERARY_NEWS_NATIVE_PREPARATION_ENABLED: scenario.preparation,
      LITERARY_NEWS_NATIVE_PREPARATION_AUTO_RESUME: scenario.autoResume }, fetchImpl }))
      .rejects.toThrow('native_check_flag_mismatch');
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(fetchImpl.mock.calls[0][1].method).toBe('GET');
  });
  it('accepts missing report only with Cloudflare JSON error10009, rejecting ambiguous 404s', async () => {
    const options = { accountId: 'a'.repeat(32), apiToken: 'isolated-token' };
    await expect(createNewsOperationsReportReader({ ...options,
      fetchImpl: async () => Response.json({ errors: [{ code: 10009 }] }, { status: 404 }) })()).resolves.toBeNull();
    await expect(createNewsOperationsReportReader({ ...options,
      fetchImpl: async () => Response.json({ errors: [{ code: 10000, message: privateMarker }] }, { status: 404 }) })())
      .rejects.toThrow('operations_report_missing_unconfirmed');
  });
  it.each([
    { label: 'explicit delivery-only', autoResume: false, actualPreparation: false },
    { label: 'auto-resume before preparation starts', autoResume: true, actualPreparation: false },
    { label: 'auto-resume after preparation starts despite the original false repository flag', autoResume: true, actualPreparation: true },
    { label: 'auto-resume with missing actual preparation checkpoints', autoResume: true, actualPreparation: true, missingPreparation: true },
    { label: 'auto-resume with an actual preparation quota failure', autoResume: true, actualPreparation: true, providerStop: 'ai_quota_exceeded' },
    { label: 'permanent delivery after the AI window with old preparation flags still enabled',
      autoResume: true, actualPreparation: true, preparationWindowEnded: true },
    { label: 'transient queue read recovers', actualPreparation: false, dueFailures: 1 },
    { label: 'queue read remains unavailable', actualPreparation: false, dueFailures: 3, readFailure: 'operations_due_queue_read_failed' },
    { label: 'invalid queue is not a transport failure', actualPreparation: false, invalidQueue: true },
    { label: 'destination read is unauthorized', actualPreparation: false, unauthorizedDestination: true, readFailure: 'operations_destination_read_failed' },
    { label: 'bounded daily reads preserve all seven days', actualPreparation: false, delayedDayReads: true },
    { label: 'a failed current day preserves every historical read', actualPreparation: false, delayedDayReads: true, failedDayOffsets: [0] },
    { label: 'failed historical days release the remaining reads', actualPreparation: false, delayedDayReads: true, failedDayOffsets: [2, 4] },
    { label: 'current and historical failures remain distinct', actualPreparation: false, delayedDayReads: true, failedDayOffsets: [0, 2] },
    { label: 'public reader wait expires with HTTP503', actualPreparation: false, publicFeedStatus: 503, publicReaderStatus: 'wait_expired',
      readFailure: 'operations_public_feed_read_failed', publicReadFailure: { httpStatus: 503, readerStatus: 'wait_expired' } },
    { label: 'public reader injected reason stays private', actualPreparation: false, publicFeedStatus: 503, publicReaderStatus: privateMarker,
      readFailure: 'operations_public_feed_read_failed', publicReadFailure: { httpStatus: 503, readerStatus: null } },
    { label: 'public feed network error stays private', actualPreparation: false, publicFeedNetworkError: true,
      readFailure: 'operations_public_feed_read_failed', publicReadFailure: { httpStatus: null, readerStatus: null } },
  ])('checks $label through four real Worker GETs and keeps actual read-only metrics', async scenario => {
    const reportAt = scenario.preparationWindowEnded ? new Date('2027-10-01T10:00:00Z') : current;
    const value = await input(reportAt), calls = [], origin = 'https://isolated-test.supabase.co';
    if (scenario.preparationWindowEnded)
      Object.assign(value.dayStatus, { editorialDay: '2027-10-01', minimum: 8, maximum: 10, deficitToMinimum: 5 });
    let dueAttempts = 0, activeDayReads = 0, maximumDayReads = 0;
    if (scenario.providerStop) value.preparationReport.stoppedReason = scenario.providerStop;
    const fetchImpl = vi.fn(async (request, options = {}) => {
      const url = new URL(request instanceof URL ? request.href : typeof request === 'string' ? request : request.url);
      const method = options.method || 'GET'; calls.push({ url, method, body: options.body });
      if (url.origin === 'https://api.cloudflare.com') {
        if (url.pathname.endsWith('/settings')) {
          const preparation = url.pathname.includes('/probpera-literary-news-preparation/');
          return Response.json({ success: true, result: { bindings: preparation ? [
            { name: 'NEWS_AUTOMATION_ENABLED', type: 'plain_text', text: String(scenario.actualPreparation) },
            { name: 'NEWS_AUTOMATION_BOOTSTRAP', type: 'plain_text', text: String(scenario.actualPreparation) },
            { name: 'NEWS_AUTOMATION_WRITER', type: 'plain_text', text: 'native' }]
            : [{ name: 'NEWS_DELIVERY_ENABLED', type: 'plain_text', text: 'true' },
              { name: 'NEWS_PREPARATION_RECOVERY', type: 'durable_object_namespace',
                class_name: 'DailyNewsPreparationCoordinator', script_name: 'probpera-literary-news-preparation' }] } });
        }
        if (url.pathname.endsWith('/schedules')) return Response.json({ success: true, result: { schedules: [{
          cron: url.pathname.includes('/probpera-literary-news-preparation/') ? '17,47 * * * *' : '*/5 5-19 * * *' }] } });
        if (scenario.actualPreparation && url.pathname.includes('/storage/kv/')) {
          const documents = new Map([[DAILY_NEWS_PROFILE_KEY, value.profile], [DAILY_NEWS_LEDGER_KEY, value.ledger],
            [DAILY_NEWS_OWNER_KEY, value.owner], ['literary-news:v1:daily-automation:native-report', value.preparationReport]]);
          const key = decodeURIComponent(url.pathname.split('/').at(-1));
          if (key === 'literary-news:v1:daily-automation:native-attempt') return Response.json({ errors: [{ code: 10009 }] }, { status: 404 });
          if (documents.has(key)) return scenario.missingPreparation
            ? Response.json({ errors: [{ code: 10009 }] }, { status: 404 }) : Response.json(documents.get(key));
        }
        throw Error('Unexpected private Cloudflare request');
      }
      if (url.origin === 'https://news.probpera.ru') {
        if (scenario.publicFeedNetworkError) throw new TypeError(privateMarker);
        const response = scenario.publicFeedStatus ? Response.json({ privateDetail: privateMarker }, { status: scenario.publicFeedStatus,
          headers: { 'x-probpera-news-reader-status': scenario.publicReaderStatus } })
          : Response.json(value.feed, { headers: { 'x-probpera-news-release': release } });
        Object.defineProperty(response, 'url', { value: url.href }); return response;
      }
      if (url.origin === origin && url.pathname === '/rest/v1/admin_audit_log' && method === 'GET') {
        const key = url.searchParams.get('entity_id');
        if (key?.startsWith('eq.destination:telegram:')) return scenario.unauthorizedDestination
          ? Response.json({ message: privateMarker }, { status: 401 }) : Response.json([{ id: 1, metadata: value.control }]);
        if (key === 'eq.heartbeat:native-delivery') return Response.json([{ id: 2, metadata: value.deliveryHeartbeat }]);
        if (key?.startsWith('eq.history:pacing:telegram:')) return Response.json([]);
      }
      if (url.origin === origin && url.pathname === '/rest/v1/rpc/literary_news_delivery_day_status' && method === 'POST') {
        const args = JSON.parse(options.body);
        const offset = (reportAt.getTime() - Date.parse(args.p_now)) / 86400000;
        activeDayReads++; maximumDayReads = Math.max(maximumDayReads, activeDayReads);
        try {
          if (scenario.delayedDayReads) await new Promise(resolve => setTimeout(resolve, 10));
          if (scenario.failedDayOffsets?.includes(offset)) return Response.json({ message: privateMarker }, { status: 400 });
          return Response.json({ ...value.dayStatus, editorialDay: args.p_now.slice(0, 10),
            ...(scenario.delayedDayReads ? { acknowledgedCreates: 4 + offset, freshCreates: 3 + offset,
              deficitToMinimum: 7 - offset } : {}) });
        } finally { activeDayReads--; }
      }
      if (url.origin === origin && url.pathname === '/rest/v1/rpc/read_due_literary_news_runtime_posts' && method === 'POST') {
        if (++dueAttempts <= (scenario.dueFailures || 0)) return Response.json({ message: privateMarker }, { status: 503 });
        return Response.json(scenario.invalidQueue ? { invalid: privateMarker } : []);
      }
      if (url.origin === origin && url.pathname === '/rest/v1/rpc/literary_news_operations_supply' && method === 'POST') {
        const args = JSON.parse(options.body);
        expect(args.p_candidates).toEqual([]);
        return Response.json({ schemaVersion: 1, checkedAt: args.p_now, candidateCount: 0, readyNow: 0, readyByClose: 0,
          ambiguous: 0, ambiguousFingerprint: null, acknowledged: 0, inflight: 0, missing: 0, stale: 0 });
      }
      throw Error('Unexpected network request');
    });
    const report = await checkNewsOperations({ fetchImpl, now: () => reportAt, expectedHead: release,
      env: { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'isolated-token',
        SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: 'isolated-service-key',
        LITERARY_NEWS_NATIVE_PREPARATION_ENABLED: 'false', LITERARY_NEWS_NATIVE_PREPARATION_BLOCK_REASON: 'ai_quota_exceeded',
        LITERARY_NEWS_NATIVE_PREPARATION_AUTO_RESUME: String(Boolean(scenario.autoResume)),
        LITERARY_NEWS_NATIVE_PREPARATION_RESUME_AFTER: '2026-10-03T00:00:00.000Z' } });
    expect(report.mode).toBe(scenario.actualPreparation ? 'enabled' : 'delivery-only');
    expect(report.requestedMode).toBe(scenario.autoResume ? 'auto-resume' : 'delivery-only');
    expect(report.resumeScheduledAt).toBe(scenario.autoResume ? '2026-10-03T00:00:00.000Z' : null);
    if (scenario.readFailure || scenario.invalidQueue || scenario.failedDayOffsets?.length) {
      const dailyFailures = [scenario.failedDayOffsets?.includes(0) ? 'operations_day_metrics_read_failed' : null,
        scenario.failedDayOffsets?.some(offset => offset > 0) ? 'operations_day_history_read_failed' : null].filter(Boolean);
      expect(report.status).toBe('failed'); expect(report.failures).toEqual(dailyFailures.length
        ? dailyFailures : [scenario.readFailure || 'operations_due_queue_invalid']);
      if (scenario.readFailure === 'operations_due_queue_read_failed' || scenario.invalidQueue) expect(report.telegram.dueJobs).toBeNull();
    } else if (scenario.missingPreparation || scenario.providerStop) {
      expect(report.status).toBe('failed'); expect(report.preparation.enabled).toBe(true); expect(report.preparation.reason).toBeNull();
      expect(report.failures).toContain(scenario.providerStop ? 'operations_preparation_degraded' : 'operations_preparation_checkpoint_missing');
    } else if (scenario.preparationWindowEnded) {
      expect(report.status).toBe('delivery_only'); expect(report.failures).toEqual([]);
      expect(report.preparation).toMatchObject({ status: 'admission_window_ended', lastRunAt: null, admittedToday: null });
      expect(report.telegram.previousFinalizedDay).toMatchObject({ day: '2027-09-30', status: 'below_minimum' });
    } else {
      expect(report.status).toBe(scenario.actualPreparation ? 'supply_degraded' : 'preparation_disabled'); expect(report.failures).toEqual([]);
    }
    const cloudflare = calls.filter(row => row.url.origin === 'https://api.cloudflare.com' && row.url.pathname.includes('/workers/scripts/'));
    expect(cloudflare).toHaveLength(4); expect(cloudflare.every(row => row.method === 'GET')).toBe(true);
    expect(cloudflare.map(row => row.url.pathname.split('/').at(-1))).toEqual(['settings', 'schedules', 'settings', 'schedules']);
    const privateKv = calls.filter(row => row.url.pathname.includes('/storage/kv/'));
    expect(privateKv).toHaveLength(scenario.actualPreparation && !scenario.preparationWindowEnded ? 5 : 0);
    expect(privateKv.every(row => row.method === 'GET')).toBe(true);
    const rpcs = calls.filter(row => row.method === 'POST');
    const publicReadFailed = Boolean(scenario.publicFeedStatus || scenario.publicFeedNetworkError);
    expect(rpcs).toHaveLength(9 - Number(publicReadFailed) + Math.min(scenario.dueFailures || 0, 2)); expect(rpcs.filter(row => row.url.pathname.endsWith('/literary_news_delivery_day_status'))).toHaveLength(7);
    expect(rpcs.every(row => ['/rest/v1/rpc/literary_news_delivery_day_status', '/rest/v1/rpc/read_due_literary_news_runtime_posts',
      '/rest/v1/rpc/literary_news_operations_supply'].includes(row.url.pathname))).toBe(true);
    expect(report.public.release).toBe(publicReadFailed ? null : release);
    expect(report.public.readFailure).toEqual(scenario.publicReadFailure || null);
    expect(report.telegram.lastRunAt).toBe(reportAt.toISOString());
    if (scenario.delayedDayReads) {
      expect(maximumDayReads).toBe(2); expect(activeDayReads).toBe(0);
      const days = rpcs.filter(row => row.url.pathname.endsWith('/literary_news_delivery_day_status')).map(row => JSON.parse(row.body));
      expect(days.map(row => row.p_now).sort()).toEqual(Array.from({ length: 7 }, (_, index) =>
        new Date(current.getTime() - index * 86400000).toISOString()).sort());
      expect(new Set(days.map(row => row.p_destination_id)).size).toBe(1);
      expect(report.telegram.acknowledgedPerDay).toEqual(Array.from({ length: 7 }, (_, index) => index)
        .filter(offset => !scenario.failedDayOffsets?.includes(offset)).reverse().map(offset => ({
          day: new Date(current.getTime() - offset * 86400000).toISOString().slice(0, 10),
          creates: 4 + offset, freshCreates: 3 + offset, photos: 2, freshPhotos: 2 })));
    } else expect(report.telegram.acknowledgedPerDay).toHaveLength(7);
    expect(report.telegram.freshAcknowledgedCreatesToday).toBe(scenario.failedDayOffsets?.includes(0) ? null : 3);
    if (!scenario.actualPreparation) {
      expect(report.preparation.lastRunAt).toBeNull(); expect(report.preparation.admittedToday).toBeNull();
    } else if (!scenario.missingPreparation && !scenario.preparationWindowEnded) {
      expect(report.preparation.lastRunAt).toBe(current.toISOString()); expect(report.preparation.admittedToday).toBe(0);
      expect(report.preparation.reason).toBeNull(); expect(report.preparation.providerStop).toBe(scenario.providerStop || null);
    }
    expect(JSON.stringify(report)).not.toContain(privateMarker); expect(JSON.stringify(report)).not.toContain('isolated-service-key');
  });
  it.each(['LITERARY_NEWS_NATIVE_PREPARATION_ENABLED', 'LITERARY_NEWS_NATIVE_PREPARATION_AUTO_RESUME'])(
    'rejects an unknown literal %s flag before any network request', async flag => {
    const fetchImpl = vi.fn();
    await expect(checkNewsOperations({ env: { [flag]: 'False' }, fetchImpl }))
      .rejects.toThrow('operations_configuration_invalid');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('checks every half hour after preparation without adding deployment or mutation commands', () => {
    const workflow = parse(readFileSync(new URL('../.github/workflows/check-literary-news-operations.yml', import.meta.url), 'utf8'));
    expect(workflow.on).toEqual({ workflow_dispatch: null, schedule: [{ cron: '27,57 * * * *' }] });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.concurrency).toEqual({ group: 'literary-news-operations-check', 'cancel-in-progress': false });
    expect(Object.keys(workflow.jobs)).toEqual(['status']);
    const job = workflow.jobs.status;
    expect(job.if).toBe("github.ref == 'refs/heads/main' && vars.LITERARY_NEWS_NATIVE_DELIVERY_ENABLED == 'true'");
    expect(job.steps.filter(step => step.run).map(step => step.run)).toEqual([
      'npm ci', 'npx vitest run scripts/check-literary-news-operations.test.mjs',
      'node scripts/check-literary-news-operations.mjs --expect-enabled --expected-head "$GITHUB_SHA" --output .tmp/news-operations/status.json',
    ]);
    expect(job.steps.filter(step => step.uses).map(step => step.uses)).toEqual([
      'actions/checkout@v7', 'actions/setup-node@v7', 'actions/upload-artifact@v7',
    ]);
    expect(job.steps.at(-1).with).toMatchObject({ path: '.tmp/news-operations/status.json', 'retention-days': 14 });
  });
});
