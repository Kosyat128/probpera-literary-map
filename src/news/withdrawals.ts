import type { NewsFeed } from "./types";
import type { NewsUpdatesState } from "./updates";
import { isNewsDate } from "./feed";
import bundledWithdrawals from "../../data/news/withdrawals.json";

export const NEWS_WITHDRAWAL_STORAGE_KEY = "probpera-literary-news-withdrawals-v1";
export const NEWS_WITHDRAWAL_MAX_ROWS = 25_000;
export const NEWS_WITHDRAWAL_MAX_BYTES = 2_000_000;
const LEGACY_MAX_CHARS = 6_000_000;
export const NEWS_WITHDRAWAL_JOURNAL_PREFIX = `${NEWS_WITHDRAWAL_STORAGE_KEY}:tombstone:`;
export const NEWS_WITHDRAWAL_FAILURE_KEY = `${NEWS_WITHDRAWAL_STORAGE_KEY}:unreliable`;
type Withdrawals = NonNullable<NewsFeed["withdrawals"]>;
type StoragePort = Pick<Storage, "getItem" | "setItem" | "key" | "length">;
export type NewsWithdrawalHistory = { rows: Withdrawals; reliable: boolean; complete: boolean };
const unavailable = (): NewsWithdrawalHistory => ({ rows: [], reliable: false, complete: false });
const storageFor = (storage?: StoragePort) => storage ?? window.localStorage;

function journalEntry(row: Withdrawals[number]) {
  const time = new Date(Date.parse(row.withdrawnAt)).toISOString();
  return { key: `${NEWS_WITHDRAWAL_JOURNAL_PREFIX}${encodeURIComponent(row.id)}:${Date.parse(time)}`,
    value: JSON.stringify([row.id, time]) };
}

function journalRow(key: string, value: string, now: number): Withdrawals[number] {
  if (key.length > 1600 || value.length > 1000) throw new Error("withdrawal_journal_invalid");
  const row = compactRows([JSON.parse(value)], now)[0];
  const expected = journalEntry(row);
  if (key !== expected.key || value !== expected.value) throw new Error("withdrawal_journal_invalid");
  return row;
}

/** This code-owned release baseline also protects a first visit from an older
 * static fallback. Future-dated withdrawals take effect at their declared time. */
export function bundledNewsWithdrawals(now = Date.now()): Withdrawals {
  return compactRows(bundledWithdrawals, Infinity).filter(row => Date.parse(row.withdrawnAt) <= now);
}

function compactRows(values: unknown, now: number): Withdrawals {
  if (!Array.isArray(values) || values.length > NEWS_WITHDRAWAL_MAX_ROWS * 3) throw new Error("withdrawal_history_limit");
  const unique = new Map<string, Withdrawals[number]>();
  for (const value of values) {
    const id: unknown = Array.isArray(value) ? value[0] : value?.id;
    const time: unknown = Array.isArray(value) ? value[1] : value?.withdrawnAt;
    if (typeof id !== "string" || !id.trim() || id.length > 120 || typeof time !== "string" || time.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(time)
      || !isNewsDate(time.slice(0, 10)) || !Number.isFinite(Date.parse(time)) || Date.parse(time) > now) throw new Error("withdrawal_history_invalid");
    const previous = unique.get(id);
    if (!previous || Date.parse(time) > Date.parse(previous.withdrawnAt)) unique.set(id, { id, withdrawnAt: time, reason: "" });
    if (unique.size > NEWS_WITHDRAWAL_MAX_ROWS) throw new Error("withdrawal_history_limit");
  }
  return [...unique.values()];
}

/** Missing or damaged history is explicitly untrusted for offline publication. */
export function readKnownNewsWithdrawals(storage?: StoragePort, now = Date.now()): NewsWithdrawalHistory {
  try {
    const target = storageFor(storage), raw = target.getItem(NEWS_WITHDRAWAL_STORAGE_KEY);
    const rows: Withdrawals = [...bundledNewsWithdrawals(now)]; let reliable = false, complete = true;
    if (raw !== null) {
      if (raw.length > LEGACY_MAX_CHARS) return unavailable();
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value)) { rows.push(...compactRows(value, now)); reliable = true; }
      else {
        if (!value || typeof value !== "object" || !("schemaVersion" in value) || value.schemaVersion !== 2
          || !("reliable" in value) || typeof value.reliable !== "boolean" || !("rows" in value)
          || new TextEncoder().encode(raw).byteLength > NEWS_WITHDRAWAL_MAX_BYTES) return unavailable();
        rows.push(...compactRows(value.rows, now)); reliable = value.reliable; complete = value.reliable;
      }
    }
    const length = target.length; let entries = 0, bytes = 0;
    // Keys are append-only. A changed size means another tab wrote during this
    // bounded read; retry on its storage event instead of trusting a partial scan.
    for (let index = 0; index < length; index++) {
      const key = target.key(index);
      if (!key?.startsWith(NEWS_WITHDRAWAL_JOURNAL_PREFIX)) continue;
      const value = target.getItem(key);
      if (value === null || ++entries > NEWS_WITHDRAWAL_MAX_ROWS) return unavailable();
      bytes += new TextEncoder().encode(key + value).byteLength;
      if (bytes > NEWS_WITHDRAWAL_MAX_BYTES) return unavailable();
      rows.push(journalRow(key, value, now));
    }
    if (length !== target.length) return unavailable();
    const merged = compactRows(rows, now);
    if (target.getItem(NEWS_WITHDRAWAL_FAILURE_KEY) !== null) return { rows: merged, reliable: false, complete: false };
    return { rows: merged, reliable, complete };
  } catch { return unavailable(); }
}

/** Establish a durable fail-closed marker BEFORE fetching potentially new withdrawals. */
export function beginNewsWithdrawalUpdate(storage?: StoragePort): boolean {
  try {
    const target = storageFor(storage);
    const history = readKnownNewsWithdrawals(target);
    const marker = JSON.stringify({ schemaVersion: 2, reliable: false, rows: history.rows.map(row => [row.id, row.withdrawnAt]) });
    target.setItem(NEWS_WITHDRAWAL_STORAGE_KEY, marker);
    return target.getItem(NEWS_WITHDRAWAL_STORAGE_KEY) === marker;
  } catch { return false; }
}

/** Persist only IDs/times, never long reasons. A lost/overflowed history cannot heal itself on reload. */
export function saveKnownNewsWithdrawals(rows: Withdrawals, history: NewsWithdrawalHistory, storage?: StoragePort): NewsWithdrawalHistory {
  let merged: Withdrawals = history.rows;
  try {
    const target = storageFor(storage), persisted = readKnownNewsWithdrawals(target);
    const unique = new Map(compactRows([...history.rows, ...persisted.rows], Date.now()).map(row => [row.id, row]));
    for (const row of [...bundledNewsWithdrawals(), ...rows]) {
      const old = unique.get(row.id);
      if (!old || Date.parse(row.withdrawnAt) > Date.parse(old.withdrawnAt)) unique.set(row.id, row);
    }
    merged = compactRows([...unique.values()], Date.now());
    if (!beginNewsWithdrawalUpdate(target)) throw new Error("withdrawal_history_unwritable");
    // Only immutable individual facts are journalled. Concurrent tabs cannot
    // overwrite one another's IDs or a newer timestamp with an older snapshot.
    for (const row of merged) {
      const entry = journalEntry(row), previous = target.getItem(entry.key);
      if (previous !== null && previous !== entry.value) throw new Error("withdrawal_journal_invalid");
      if (previous === null) target.setItem(entry.key, entry.value);
      if (target.getItem(entry.key) !== entry.value) throw new Error("withdrawal_history_unwritable");
    }
    const raw = JSON.stringify({ schemaVersion: 2, reliable: history.complete, rows: merged.map(row => [row.id, row.withdrawnAt]) });
    if (new TextEncoder().encode(raw).byteLength > NEWS_WITHDRAWAL_MAX_BYTES) throw new Error("withdrawal_history_limit");
    target.setItem(NEWS_WITHDRAWAL_STORAGE_KEY, raw);
    if (target.getItem(NEWS_WITHDRAWAL_STORAGE_KEY) !== raw) throw new Error("withdrawal_history_unwritable");
    const saved = readKnownNewsWithdrawals(target);
    return { rows: compactRows([...merged, ...saved.rows], Date.now()), reliable: history.complete && saved.reliable,
      complete: history.complete && saved.complete };
  } catch {
    try { storageFor(storage).setItem(NEWS_WITHDRAWAL_FAILURE_KEY, "1"); } catch { /* The dirty checkpoint still blocks reloads. */ }
    return { rows: merged, reliable: false, complete: false };
  }
}

/** Withdrawal-only updates never replace current metadata, order or pending arrivals. */
export function applyKnownNewsWithdrawals(state: NewsUpdatesState, rows: Withdrawals): NewsUpdatesState {
  const known = compactRows([...state.knownWithdrawals, ...rows], Date.now()), removed = new Set(known.map(row => row.id));
  const filter = (feed: NewsFeed | null) => feed ? { ...feed, items: feed.items.filter(item => !removed.has(item.id)) } : null;
  return { ...state, knownWithdrawals: known, feed: filter(state.feed), latestFeed: filter(state.latestFeed),
    pendingItems: state.pendingItems.filter(item => !removed.has(item.id)) };
}

/** Storage events carry one new journal fact; avoid rescanning the full journal
 * for every row when another tab migrates a large legacy checkpoint. */
export function newsWithdrawalStorageRows(key: string | null, value: string | null): Withdrawals | null {
  if (key?.startsWith(NEWS_WITHDRAWAL_JOURNAL_PREFIX) && value !== null) return [journalRow(key, value, Date.now())];
  if (key !== NEWS_WITHDRAWAL_STORAGE_KEY || value === null) return null;
  if (value.length > LEGACY_MAX_CHARS) throw new Error("withdrawal_history_limit");
  const parsed: unknown = JSON.parse(value);
  if (Array.isArray(parsed)) return compactRows(parsed, Date.now());
  if (!parsed || typeof parsed !== "object" || !("rows" in parsed) || !("schemaVersion" in parsed)
    || parsed.schemaVersion !== 2 || !("reliable" in parsed) || typeof parsed.reliable !== "boolean") throw new Error("withdrawal_history_invalid");
  return compactRows(parsed.rows, Date.now());
}
