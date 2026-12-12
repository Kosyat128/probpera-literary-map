import { Buffer } from 'node:buffer';
import limits from '../../data/news/contract.json' with { type: 'json' };
import { verifyPublishedNewsSnapshot } from './literary-news-publication.mjs';
import { dailyNewsDay, dailyPublicationEpoch } from './literary-news-daily-profile.mjs';
import { newsAnnouncementEligible } from './literary-news-reviewed.mjs';
import { newsSemanticRevision } from './literary-news-social.mjs';
import { fetchNewsFeedWithTransientRetry } from './literary-news-feed-request.mjs';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';
import { NEWS_DELIVERY_HOURS } from './literary-news-pacing.mjs';

export const NATIVE_NEWS_ADMISSION_FEED_URL = 'https://news.probpera.ru/api/literary-news/feed?contract=2&timeZone=Europe%2FMoscow';
export const NATIVE_NEWS_ADMISSION_MAX_ITEMS = 24;
export const NATIVE_NEWS_RESERVE_MAX_ITEMS = 8;
const fail = code => { throw Error(code); };
const transientTransportCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const feedTransportInterrupted = (error, signal) => error?.name === 'TimeoutError'
  || (error?.name === 'AbortError' && signal.reason?.name === 'TimeoutError')
  || transientTransportCodes.has(error?.cause?.code ?? error?.code);
const reserveId = /^reserve-(?:standard-ebooks|gutenberg|librivox)-[a-f0-9]{32}$/u;
export const isAutomaticNewsReserveId = id => typeof id === 'string' && reserveId.test(id);
const byOldest = (left, right) => left.published - right.published || left.index - right.index;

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

function rotateAutomaticReserve(rows, count, current) {
  if (rows.length <= count) return rows;
  const { start, endExclusive } = NEWS_DELIVERY_HOURS;
  const moscowHour = Math.floor((current.getTime() + 3 * 3600000) / 3600000);
  const hourOfDay = moscowHour % 24;
  // Capture is inactive overnight. Advance only through its open hours so a
  // burst that spans several rounds cannot be stuck in the closed interval.
  const round = Math.floor(moscowHour / 24) * (endExclusive - start)
    + Math.min(Math.max(hourOfDay - start, 0), endExclusive - start - 1);
  const offset = (round % Math.ceil(rows.length / count)) * count;
  const selected = rows.slice(offset, offset + count);
  return selected.concat(rows.slice(0, count - selected.length));
}

/** Capture and operations can share one eligibility pass over the full proof. */
export function selectNativeNewsAdmissionLanes(feed, current = new Date()) {
  const eligible = eligibleNativeNewsAdmissionRows(feed, current);
  const ordinary = eligible.filter(({item}) => !isAutomaticNewsReserveId(item.id));
  const automatic = eligible.filter(({item}) => isAutomaticNewsReserveId(item.id));
  const primary = ordinary.slice(0, NATIVE_NEWS_ADMISSION_MAX_ITEMS);
  const spare = NATIVE_NEWS_ADMISSION_MAX_ITEMS - primary.length;
  const tail = ordinary.slice(NATIVE_NEWS_ADMISSION_MAX_ITEMS).sort(byOldest);
  const automaticTail = automatic.slice(spare).sort(byOldest);
  const ordinarySeats = NATIVE_NEWS_RESERVE_MAX_ITEMS - Math.min(automaticTail.length, NATIVE_NEWS_RESERVE_MAX_ITEMS / 2);
  const ordinaryReserve = tail.slice(0, ordinarySeats);
  const automaticReserve = rotateAutomaticReserve(automaticTail, NATIVE_NEWS_RESERVE_MAX_ITEMS - ordinaryReserve.length, current);
  const reserve = ordinaryReserve.concat(automaticReserve);
  return {
    primary: primary.concat(automatic.slice(0, spare)).map(({item}) => item.id),
    reserve: reserve.map(({item}) => item.id),
  };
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
