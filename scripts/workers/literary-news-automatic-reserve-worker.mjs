import { AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY, AUTOMATIC_NEWS_RESERVE_KEY, AUTOMATIC_NEWS_RESERVE_MAX_ROWS, validateAutomaticNewsReserve }
  from '../lib/literary-news-automatic-reserve.mjs';
import { syncAutomaticNewsReserve } from '../lib/literary-news-automatic-reserve-sync.mjs';
import { automaticReserveSourceReaders } from '../lib/literary-news-automatic-reserve-sources.mjs';

export const AUTOMATIC_NEWS_RESERVE_CRON = '11,26,41,56 * * * *';
export const AUTOMATIC_NEWS_RESERVE_COORDINATOR = 'literary-news-automatic-reserve';
export const AUTOMATIC_NEWS_RESERVE_STATE_KEY = 'automatic-news-reserve:v1:refill';
export { AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY };
export const AUTOMATIC_NEWS_RESERVE_REFILL_URL = 'https://coordinator.internal/refill';
const SIX_HOURS = 6 * 60 * 60 * 1000;
const RETRY_DELAY = 30 * 60 * 1000;
const fail = code => { throw Error(code); };
const silent = () => new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});

function safeCounts(result) {
  const counts = {};
  for (const key of ['newRows','retained']) {
    if (Number.isSafeInteger(result?.[key]) && result[key] >= 0 && result[key] <= AUTOMATIC_NEWS_RESERVE_MAX_ROWS)
      counts[key] = result[key];
  }
  if (typeof result?.written === 'boolean') counts.written = result.written;
  return counts;
}

function nativeReserveStorage(binding, current) {
  if (typeof binding?.get !== 'function' || typeof binding?.put !== 'function') fail('automatic_news_reserve_storage_missing');
  return {
    readAutomaticNewsReserve: () => binding.get(AUTOMATIC_NEWS_RESERVE_KEY,'text'),
    async writeAutomaticNewsReserve(value) {
      await validateAutomaticNewsReserve(value,current);
      await binding.put(AUTOMATIC_NEWS_RESERVE_KEY,JSON.stringify(value));
    },
  };
}

/** The private singleton serializes source collection and all writes for this key. */
export class LiteraryNewsAutomaticReserveCoordinator {
  constructor(state, env, { now = () => new Date(), synchronize = syncAutomaticNewsReserve,
    sources = automaticReserveSourceReaders } = {}) {
    this.storage = state.storage;
    this.env = env;
    this.now = now;
    this.synchronize = synchronize;
    this.sources = sources;
    this.inFlight = null;
  }

  async refill() {
    const current = this.now(), timestamp = current.getTime();
    if (!Number.isFinite(timestamp) || timestamp < 0) fail('automatic_news_reserve_clock_invalid');
    const slot = Math.floor(timestamp / SIX_HOURS);
    const prior = await this.storage.get(AUTOMATIC_NEWS_RESERVE_STATE_KEY);
    if (prior !== undefined && (!Number.isSafeInteger(prior.slot) || prior.slot < 0
      || !Number.isSafeInteger(prior.startedAt) || prior.startedAt < 0
      || Math.floor(prior.startedAt / SIX_HOURS) !== prior.slot || typeof prior.completed !== 'boolean'))
      fail('automatic_news_reserve_checkpoint_invalid');
    if (prior?.startedAt > timestamp || prior?.completed && prior.slot >= slot) return {status:'not_due'};
    if (prior && !prior.completed && timestamp - prior.startedAt < RETRY_DELAY) return {status:'retry_deferred'};

    // Record the attempt first to bound retries even if the isolate terminates.
    // A failed attempt can recover after a short cooldown; it never completes the slot.
    const checkpoint = {slot,startedAt:timestamp,completed:false};
    await this.storage.put(AUTOMATIC_NEWS_RESERVE_STATE_KEY,checkpoint);
    let summary = {status:'automatic_news_reserve_sync_failed'};
    try {
      const result = await this.synchronize({storage:nativeReserveStorage(this.env.NEWS_STATE,current),
        sources:this.sources,current});
      if (result.status === 'sources_unavailable') {
        summary = {status:result.status};
      } else {
        if (!['ok','partial'].includes(result.status)) fail('automatic_news_reserve_result_invalid');
        await this.storage.put(AUTOMATIC_NEWS_RESERVE_STATE_KEY,{...checkpoint,completed:true});
        summary = {status:result.status,...safeCounts(result)};
      }
      return summary;
    } finally {
      // Separate best-effort public-safe statistics. They never authorize a
      // record, change the limiter, or replace a failed profile write.
      try {
        await this.env.NEWS_STATE.put(AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY,
          JSON.stringify({schemaVersion:1,checkedAt:current.toISOString(),slot,...summary}));
      } catch { /* The DO checkpoint remains the scheduling authority. */ }
    }
  }

  async fetch(request) {
    if (request.url !== AUTOMATIC_NEWS_RESERVE_REFILL_URL || request.method !== 'POST'
      || this.env.NEWS_AUTOMATIC_RESERVE_ENABLED !== 'true') return silent();
    this.inFlight ??= this.refill().finally(() => { this.inFlight = null; });
    try {
      const result = await this.inFlight;
      return Response.json(result,{status:result.status === 'sources_unavailable' ? 503 : 200,
        headers:{'Cache-Control':'no-store'}});
    } catch {
      return Response.json({status:'automatic_news_reserve_sync_failed'},{status:503,headers:{'Cache-Control':'no-store'}});
    }
  }
}

export async function scheduleAutomaticNewsReserve(controller, env, { log = console.log } = {}) {
  if (env.NEWS_AUTOMATIC_RESERVE_ENABLED !== 'true' || controller.cron !== AUTOMATIC_NEWS_RESERVE_CRON) return;
  const namespace = env.RESERVE_COORDINATOR;
  if (typeof namespace?.get !== 'function' || typeof namespace?.idFromName !== 'function')
    fail('automatic_news_reserve_coordinator_missing');
  const response = await namespace.get(namespace.idFromName(AUTOMATIC_NEWS_RESERVE_COORDINATOR))
    .fetch(AUTOMATIC_NEWS_RESERVE_REFILL_URL,{method:'POST'});
  const result = await response.json();
  const status = ['ok','partial','not_due','retry_deferred','sources_unavailable','automatic_news_reserve_sync_failed']
    .includes(result?.status) ? result.status : 'unavailable';
  // Counts only. Never log downloaded content/provider text or invocation URLs.
  if (status !== 'not_due') {
    log(JSON.stringify({component:'literary-news-automatic-reserve',status,...safeCounts(result)}));
  }
  if (!response.ok || status === 'unavailable') fail('automatic_news_reserve_sync_failed');
  return status;
}

export default { fetch:silent, scheduled:scheduleAutomaticNewsReserve };
