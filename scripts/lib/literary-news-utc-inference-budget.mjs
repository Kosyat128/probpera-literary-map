import { DAILY_NEWS_LIMITS } from './literary-news-daily-profile.mjs';
import { validDate } from './literary-news-reviewed.mjs';

export const DAILY_NEWS_UTC_CALL_LIMIT = DAILY_NEWS_LIMITS.aiCallsPerDay;
const DAY = 86400000, RETAINED_DAYS = 8, MAX_USAGE_TOKENS = 1000000;
const phases = ['draft', 'review'], counters = ['calls', 'inputTokens', 'outputTokens'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const fail = () => { throw Error('daily_utc_inference_budget_invalid'); };
const dayFor = current => {
  if (!(current instanceof Date) || !Number.isFinite(current.getTime())) fail();
  return current.toISOString().slice(0, 10);
};
const emptyUsage = () => Object.fromEntries(phases.map(phase => [phase, { calls: 0, inputTokens: 0, outputTokens: 0 }]));
const copyRow = row => ({ ...row, usage: Object.fromEntries(phases.map(phase => [phase, { ...row.usage[phase] }])) });

/** Optional for legacy ledgers. These are invocation reservations, not a claim
 * that 80 mixed-model requests fit the provider's neuron allocation. */
export function checkedUtcInferenceBudgets(rows, current) {
  const today = dayFor(current);
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || rows.length > RETAINED_DAYS
    || new Set(rows.map(row => row?.day)).size !== rows.length) fail();
  for (const row of rows) {
    if (!object(row) || Object.keys(row).some(key => !['day', 'reservedCalls', 'usage'].includes(key))
      || !validDate(row.day) || row.day > today || !count(row.reservedCalls)
      || row.reservedCalls > DAILY_NEWS_UTC_CALL_LIMIT || !object(row.usage)
      || Object.keys(row.usage).some(key => !phases.includes(key))) fail();
    for (const phase of phases) {
      const usage = row.usage[phase];
      if (!object(usage) || Object.keys(usage).some(key => !counters.includes(key))
        || counters.some(key => !count(usage[key])) || usage.calls > row.reservedCalls
        || usage.inputTokens > usage.calls * MAX_USAGE_TOKENS
        || usage.outputTokens > usage.calls * MAX_USAGE_TOKENS) fail();
    }
    if (row.usage.draft.calls + row.usage.review.calls > row.reservedCalls) fail();
  }
  return rows;
}

export function copyUtcInferenceBudgets(rows) { return rows.map(copyRow); }

// A legacy Moscow day overlaps UTC D or D-1. On upgrade, count all known
// Moscow D and D+1 calls against UTC D, including the uncertain earlier three
// hours. Saturation denies further calls without inventing an exact UTC count.
function legacyReservation(budgets, day) {
  const next = dayFor(new Date(Date.parse(day + 'T00:00:00Z') + DAY));
  return Math.min(DAILY_NEWS_UTC_CALL_LIMIT,
    (budgets || []).filter(row => row.day === day || row.day === next)
      .reduce((total, row) => total + row.reservedCalls, 0));
}

export function ensureUtcInferenceBudget(state, current) {
  const day = dayFor(current), legacy = state.utcInferenceBudgets === undefined;
  checkedUtcInferenceBudgets(state.utcInferenceBudgets, current);
  const oldest = dayFor(new Date(current.getTime() - (RETAINED_DAYS - 1) * DAY));
  state.utcInferenceBudgets = (state.utcInferenceBudgets || []).filter(row => row.day >= oldest);
  let row = state.utcInferenceBudgets.find(row => row.day === day);
  if (!row) {
    row = { day, reservedCalls: legacy ? legacyReservation(state.inferenceBudgets, day) : 0, usage: emptyUsage() };
    state.utcInferenceBudgets.push(row);
  }
  return row;
}

export function mergeUtcInferenceBudgets(previous, local, current) {
  if (previous?.utcInferenceBudgets === undefined && local?.utcInferenceBudgets === undefined) return undefined;
  const rows = new Map();
  for (const ledger of [previous, local]) for (const row of ledger?.utcInferenceBudgets || []) {
    const old = rows.get(row.day);
    if (!old) rows.set(row.day, copyRow(row));
    else {
      old.reservedCalls = Math.max(old.reservedCalls, row.reservedCalls);
      for (const phase of phases) for (const key of counters)
        old.usage[phase][key] = Math.max(old.usage[phase][key], row.usage[phase][key]);
    }
  }
  // A recovered pre-upgrade checkpoint may contain reservations missing from
  // the new side. Reconcile its known overlap before treating today as empty.
  const today = dayFor(current);
  if ([previous, local].some(ledger => ledger && ledger.utcInferenceBudgets === undefined)) {
    const knownMoscow = new Map();
    for (const ledger of [previous, local]) for (const row of ledger?.inferenceBudgets || [])
      knownMoscow.set(row.day, { day: row.day,
        reservedCalls: Math.max(row.reservedCalls, knownMoscow.get(row.day)?.reservedCalls || 0) });
    const used = legacyReservation([...knownMoscow.values()], today);
    const row = rows.get(today) || { day: today, reservedCalls: 0, usage: emptyUsage() };
    row.reservedCalls = Math.max(row.reservedCalls, used); rows.set(today, row);
  }
  const merged = [...rows.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, RETAINED_DAYS);
  return checkedUtcInferenceBudgets(merged, current);
}

export function utcInferenceBudgetStatus(state, current) {
  const day = dayFor(current), row = state.utcInferenceBudgets?.find(row => row.day === day);
  const reservedCalls = row?.reservedCalls ?? (state.utcInferenceBudgets === undefined
    ? legacyReservation(state.inferenceBudgets, day) : 0);
  return { day, reservedCalls, maximum: DAILY_NEWS_UTC_CALL_LIMIT,
    remainingCalls: Math.max(0, DAILY_NEWS_UTC_CALL_LIMIT - reservedCalls),
    nextEligibleAt: reservedCalls >= DAILY_NEWS_UTC_CALL_LIMIT
      ? new Date(Date.parse(day + 'T00:00:00Z') + DAY).toISOString() : null,
    usage: row ? copyRow(row).usage : emptyUsage() };
}

/** Numeric observations only. Missing, inconsistent or malformed usage never
 * changes the model result or admission. No raw provider metadata is retained. */
export function checkedDailyNewsAiUsage(value) {
  if (!object(value)) return null;
  const inputTokens = value.input_tokens ?? value.prompt_tokens;
  const outputTokens = value.output_tokens ?? value.completion_tokens;
  if (!count(inputTokens) || !count(outputTokens) || inputTokens > MAX_USAGE_TOKENS || outputTokens > MAX_USAGE_TOKENS
    || value.input_tokens !== undefined && value.prompt_tokens !== undefined && value.input_tokens !== value.prompt_tokens
    || value.output_tokens !== undefined && value.completion_tokens !== undefined && value.output_tokens !== value.completion_tokens
    || value.total_tokens !== undefined && value.total_tokens !== inputTokens + outputTokens) return null;
  return { inputTokens, outputTokens };
}

export function observeDailyNewsAiUsage(result, observer) {
  const usage = checkedDailyNewsAiUsage(result?.usage);
  if (usage && typeof observer === 'function') {
    try { observer(usage); } catch { /* Optional observation cannot alter inference semantics. */ }
  }
}

export function addUtcInferenceUsage(row, phase, usage) {
  if (!phases.includes(phase) || !usage || !count(usage.inputTokens) || !count(usage.outputTokens)
    || usage.inputTokens > MAX_USAGE_TOKENS || usage.outputTokens > MAX_USAGE_TOKENS) return;
  const selected = row.usage[phase];
  selected.calls++; selected.inputTokens += usage.inputTokens; selected.outputTokens += usage.outputTokens;
}
