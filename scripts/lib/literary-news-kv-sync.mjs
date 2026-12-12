import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import limits from "../../data/news/contract.json" with { type: "json" };
import { DAILY_NEWS_PROFILE_KEY, DAILY_NEWS_LIMITS } from "./literary-news-daily-profile.mjs";
import { AUTOMATIC_NEWS_RESERVE_KEY, AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY, AUTOMATIC_NEWS_RESERVE_MAX_BYTES } from './literary-news-automatic-reserve.mjs';
export const NEWS_STATE_KEY = "literary-news:v1:source-state";
export const NEWS_QUEUE_KEY = "literary-news:v1:held-queue";
export const NEWS_GENERATION_KEY = "literary-news:v2:ingestion";
export const NEWS_APPROVED_PROFILE_KEY = "literary-news:v1:approved-profile:nobel-literature";
const NAMESPACE_ID = "f3ae59fd55ee4c0cac8ff1613db81680";
const MAX_BYTES = limits.maxHeldBytes + limits.maxSourceStateBytes + 4096;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function makeNewsGeneration(entries) {
  validateNewsBulk(entries);
  const payload = { state: JSON.parse(entries.find((entry) => entry.key === NEWS_STATE_KEY).value),
    queue: JSON.parse(entries.find((entry) => entry.key === NEWS_QUEUE_KEY).value) };
  const value = { schemaVersion: 2, sha256: digest(payload), ...payload };
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) throw new Error("News generation exceeds its limit");
  return value;
}
export function parseNewsGeneration(text) {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("News generation exceeds its limit");
  const value = JSON.parse(text);
  if (value?.schemaVersion !== 2 || value.sha256 !== digest({state:value.state,queue:value.queue}))
    throw new Error("News generation is incomplete or corrupted");
  const entries = [{key:NEWS_STATE_KEY,value:JSON.stringify(value.state)}, {key:NEWS_QUEUE_KEY,value:JSON.stringify(value.queue)}];
  validateNewsBulk(entries);
  return {previousState:entries[0].value,previousQueue:entries[1].value};
}

async function boundedText(response, maxBytes = MAX_BYTES) {
  if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("News storage response exceeds its limit");
  if (!response.body) throw new Error("News storage returned an empty response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error("News storage response exceeds its limit");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** CLI-only account API client. The reader Worker uses its native KV binding. */
export function createNewsStorageClient({ accountId, apiToken, fetchImpl = fetch, waitImpl = delay }) {
  if (!/^[a-f0-9]{32}$/i.test(accountId || "") || !apiToken?.trim()) {
    throw new Error("News storage credentials are not configured");
  }
  async function request(path, options = {}, maxBytes = MAX_BYTES) {
    // Credentials are sent only to the literal Cloudflare host. Account and key
    // values can change the path, never the destination, scheme or authority.
    const endpoint = new URL("https://api.cloudflare.com");
    endpoint.pathname = `/client/v4/accounts/${accountId}/storage/kv/namespaces/${NAMESPACE_ID}${path}`;
    const response = await fetchImpl(endpoint, {
      ...options, redirect: "manual", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${apiToken}`, ...options.headers },
    });
    return { response, text: await boundedText(response, maxBytes) };
  }
  const client = {
    async read(key) {
      if (![NEWS_STATE_KEY, NEWS_QUEUE_KEY, NEWS_GENERATION_KEY, NEWS_APPROVED_PROFILE_KEY, DAILY_NEWS_PROFILE_KEY,
        AUTOMATIC_NEWS_RESERVE_KEY, AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY].includes(key)) throw new Error("Unexpected news storage key");
      const max = key === DAILY_NEWS_PROFILE_KEY ? DAILY_NEWS_LIMITS.profileBytes
        : key === AUTOMATIC_NEWS_RESERVE_KEY ? AUTOMATIC_NEWS_RESERVE_MAX_BYTES
        : key === AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY ? 4096 : MAX_BYTES;
      const { response, text } = await request(`/values/${encodeURIComponent(key)}`, {}, max);
      if (response.status === 404) {
        let payload;
        try { payload = JSON.parse(text); } catch { /* Invalid errors must fail closed. */ }
        if (payload?.errors?.some(error => error.code === 10009)) return null;
      }
      if (!response.ok) throw new Error(`News storage read failed (HTTP ${response.status})`);
      return text;
    },
    async write(entries) {
      validateNewsBulk(entries);
      const body = JSON.stringify(entries);
      // KV bulk writes can report partial success. Retry the same immutable
      // snapshot, never a new collection with different timestamps or contents.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // KV permits one write per key per second. A partial response must not
        // turn the retry itself into a rate-limit failure during bootstrap.
        if (attempt) await waitImpl(1200 * attempt);
        const { response, text } = await request("/bulk", {
          method: "PUT", headers: { "Content-Type": "application/json" }, body,
        });
        if (!response.ok) throw new Error(`News storage write failed (HTTP ${response.status})`);
        const result = JSON.parse(text);
        const unsuccessful = result.result?.unsuccessful_keys;
        const successful = result.result?.successful_key_count;
        if (result.success === true
          && (unsuccessful === undefined || (Array.isArray(unsuccessful) && unsuccessful.length === 0))
          && (successful === undefined || successful === entries.length)) return;
      }
      throw new Error("News storage did not confirm both updated keys after three attempts");
    },
    async readGeneration() {
      const text = await client.read(NEWS_GENERATION_KEY);
      return text === null ? null : parseNewsGeneration(text);
    },
    async commitGeneration(entries) {
      // One bounded KV value contains both data and cursor/state. A failed legacy
      // projection cannot corrupt this committed generation or erase pending finds.
      const {response,text} = await request(`/values/${encodeURIComponent(NEWS_GENERATION_KEY)}`, {
        method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(makeNewsGeneration(entries)),
      });
      if (!response.ok || JSON.parse(text)?.success !== true) throw new Error("News generation commit unconfirmed");
    },
    async readApprovedProfile() { return client.read(NEWS_APPROVED_PROFILE_KEY); },
    async readAutomaticNewsReserve() { return client.read(AUTOMATIC_NEWS_RESERVE_KEY); },
    async readAutomaticNewsReserveHeartbeat() { return client.read(AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY); },
    // Read-only: the collector cannot commit a daily profile or its private ledger.
    async readDailyApprovedProfile() { return client.read(DAILY_NEWS_PROFILE_KEY); },
    async writeApprovedProfile(value) {
      const {validateNobelApprovedPayload} = await import("./literary-news-nobel-profile.mjs");
      const body = JSON.stringify(await validateNobelApprovedPayload(value));
      if (!value || typeof value !== "object" || Array.isArray(value) || Buffer.byteLength(body) > 262144)
        throw new Error("Approved news profile exceeds its contract");
      const {response,text} = await request(`/values/${encodeURIComponent(NEWS_APPROVED_PROFILE_KEY)}`,{
        method:"PUT",headers:{"Content-Type":"application/json"},body,
      });
      if (!response.ok || JSON.parse(text)?.success !== true) throw new Error("Approved news profile commit unconfirmed");
    },
  };
  return client;
}

export function validateNewsBulk(entries) {
  if (!Array.isArray(entries) || entries.length !== 2
    || entries.some(entry => ![NEWS_STATE_KEY, NEWS_QUEUE_KEY].includes(entry?.key)
      || typeof entry.value !== "string" || Object.keys(entry).some(key => !["key", "value"].includes(key)))
    || new Set(entries.map(entry => entry.key)).size !== 2) {
    throw new Error("The collector may update only the two literary news keys");
  }
  const state = JSON.parse(entries.find(entry => entry.key === NEWS_STATE_KEY).value);
  const queue = JSON.parse(entries.find(entry => entry.key === NEWS_QUEUE_KEY).value);
  if (state.schemaVersion !== 1 || queue.schemaVersion !== 1 || queue.verification !== "held"
    || !Array.isArray(state.sources) || !Array.isArray(queue.items)
    || queue.items.some(item => item.verification !== "held")
    || state.pendingCount !== queue.items.length
    || !Number.isFinite(Date.parse(state.lastCheckedAt)) || state.lastCheckedAt !== queue.lastCheckedAt) {
    throw new Error("The collector returned an invalid source state or editorial queue");
  }
  return state;
}

export async function syncNewsStorage({ storage, collect }) {
  // A failed read never becomes an empty snapshot. Only a genuine missing-key
  // response for both keys permits the first bootstrap.
  const generation = storage.readGeneration ? await storage.readGeneration() : null;
  const [previousState, previousQueue] = generation ? [generation.previousState,generation.previousQueue] : await Promise.all([
    storage.read(NEWS_STATE_KEY), storage.read(NEWS_QUEUE_KEY),
  ]);
  if ((previousState === null) !== (previousQueue === null)) {
    throw new Error("News storage contains an incomplete snapshot; refusing to overwrite it");
  }
  const entries = await collect({ previousState, previousQueue });
  const state = validateNewsBulk(entries);
  if (storage.commitGeneration) await storage.commitGeneration(entries);
  await storage.write(entries);
  return state;
}
