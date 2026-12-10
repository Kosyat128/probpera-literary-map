import { Buffer } from 'node:buffer';
import limits from '../../data/news/contract.json' with { type: 'json' };
import { verifyPublishedNewsSnapshot } from './literary-news-publication.mjs';
import { dailyNewsDay, dailyPublicationEpoch } from './literary-news-daily-profile.mjs';
import { newsAnnouncementEligible } from './literary-news-reviewed.mjs';
import { newsSemanticRevision } from './literary-news-social.mjs';
import { fetchNewsFeedWithTransientRetry } from './literary-news-feed-request.mjs';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';

export const NATIVE_NEWS_ADMISSION_FEED_URL = 'https://news.probpera.ru/api/literary-news/feed?contract=2&timeZone=Europe%2FMoscow';
export const NATIVE_NEWS_ADMISSION_MAX_ITEMS = 24;
export const NATIVE_NEWS_RESERVE_MAX_ITEMS = 8;
const fail = code => { throw Error(code); };
const transientTransportCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const feedTransportInterrupted = (error, signal) => error?.name === 'TimeoutError'
  || (error?.name === 'AbortError' && signal.reason?.name === 'TimeoutError')
  || transientTransportCodes.has(error?.cause?.code ?? error?.code);

/** One fixed, complete public representation; its original proof is never replaced by a subset proof. */
export async function fetchNativeNewsAdmissionFeed({ fetchImpl = fetch, waitImpl, current = new Date() } = {}) {
  if (!Number.isFinite(current.getTime())) fail('delivery_public_feed_invalid');
  const signal = AbortSignal.timeout(20000);
  let response;
  try { response = await fetchNewsFeedWithTransientRetry(NATIVE_NEWS_ADMISSION_FEED_URL, { method: 'GET', redirect: 'error', cache: 'no-store',
    signal, headers: { Accept: 'application/json' } }, { fetchImpl, waitImpl }); }
  catch (error) {
    if (['delivery_request_budget_exhausted', 'runtime_quota_exceeded'].includes(error?.message)) throw error;
    fail(feedTransportInterrupted(error, signal) ? 'delivery_public_feed_transient' : 'delivery_public_feed_unavailable');
  }
  if (response.url !== NATIVE_NEWS_ADMISSION_FEED_URL || response.redirected) {
    await response.body?.cancel().catch(() => {}); fail('delivery_public_feed_origin_invalid');
  }
  if (!response.ok || !response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel().catch(() => {}); fail('delivery_public_feed_unavailable');
  }
  if (Number(response.headers.get('content-length')) > limits.maxFeedBytes) {
    await response.body.cancel(); fail('delivery_public_feed_too_large');
  }
  const reader = response.body.getReader(), chunks = []; let length = 0, feed;
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break;
      length += value.byteLength; if (length > limits.maxFeedBytes) fail('delivery_public_feed_too_large');
      chunks.push(Buffer.from(value)); }
    try { feed = JSON.parse(Buffer.concat(chunks, length).toString('utf8')); }
    catch { fail('delivery_public_feed_invalid'); }
  } catch (error) {
    if (feedTransportInterrupted(error, signal)) fail('delivery_public_feed_transient');
    throw error;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  try { await verifyPublishedNewsSnapshot(feed); } catch { fail('delivery_public_feed_invalid'); }
  if (response.headers.get('x-probpera-news-release') !== feed.snapshot.release) fail('delivery_public_feed_release_mismatch');
  if (feed.timeZone !== 'Europe/Moscow' || feed.fallbackCapturedAt
    || Math.abs(current.getTime() - Date.parse(feed.generatedAt)) > 300000) fail('delivery_public_feed_not_current');
  return feed;
}

function eligibleNativeNewsAdmissionRows(feed, current) {
  const today = dailyNewsDay(current);
  const withdrawn = new Set((feed.withdrawals || []).map(row => row.id));
  return feed.items.map((item, index) => ({ item, index, published: dailyPublicationEpoch(item.publishedAt) }))
    .filter(({ item, published }) => ['news', 'announcement'].includes(item.kind) && Number.isFinite(published)
      && published <= current.getTime() && current.getTime() - published <= 7 * 86400000
      && !withdrawn.has(item.id) && !newsEditorialExclusion(item) && newsAnnouncementEligible(item, today, 'Europe/Moscow'))
    .sort((left, right) => right.published - left.published || left.index - right.index);
}

/** Stable explicit-publication ordering. Calendar, unknown dates and expired announcements never establish creates. */
export function selectNativeNewsAdmissionIds(feed, current = new Date()) {
  return selectNativeNewsAdmissionLanes(feed, current).primary;
}

/** A separate finite tail uses the same current public proof and freshness
 * rules. Older eligible records get a chance before their source dates expire;
 * the original feed order resolves ties without inventing relevance scores. */
export function selectNativeNewsReserveIds(feed, current = new Date()) {
  return selectNativeNewsAdmissionLanes(feed, current).reserve;
}

/** Capture and operations can share one eligibility pass over the full proof. */
export function selectNativeNewsAdmissionLanes(feed, current = new Date()) {
  const eligible = eligibleNativeNewsAdmissionRows(feed, current);
  return { primary: eligible.slice(0, NATIVE_NEWS_ADMISSION_MAX_ITEMS).map(({ item }) => item.id),
    reserve: eligible.slice(NATIVE_NEWS_ADMISSION_MAX_ITEMS)
      .sort((left, right) => left.published - right.published || left.index - right.index)
      .slice(0, NATIVE_NEWS_RESERVE_MAX_ITEMS).map(({ item }) => item.id) };
}

/** A current full feed authorizes creates, while remote corrections retain their existing durable identities. */
export async function currentNativeNewsDueRows(rows, feed) {
  const byId = new Map(feed.items.map(item => [item.id, item])), withdrawn = new Set(feed.withdrawals.map(row => row.id));
  const selected = [], revisions = new Map();
  for (const row of rows) {
    const job = row.state;
    const current = byId.get(job.newsId);
    if (withdrawn.has(job.newsId) || (current && newsEditorialExclusion(current))) {
      if (job.remoteId && job.withdrawal && withdrawn.has(job.newsId)) selected.push(row);
      continue;
    }
    if (job.remoteId) { selected.push(row); continue; }
    if (!current) continue;
    if (!revisions.has(job.newsId)) revisions.set(job.newsId, await newsSemanticRevision(current));
    if (job.prepared?.textRevision === revisions.get(job.newsId)) selected.push(row);
  }
  return selected;
}
