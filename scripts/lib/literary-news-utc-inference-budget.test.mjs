import { describe, expect, it, vi } from 'vitest';
import { checkedUtcInferenceBudgets, copyUtcInferenceBudgets, ensureUtcInferenceBudget,
  mergeUtcInferenceBudgets, utcInferenceBudgetStatus, checkedDailyNewsAiUsage,
  observeDailyNewsAiUsage, addUtcInferenceUsage } from './literary-news-utc-inference-budget.mjs';
import { emptyDailyLedger, copyDailyLedger, mergeDailyLedgers, validateDailyLedger } from './literary-news-daily-automation.mjs';
import { newsJsonStream, newsJsonDigest } from './literary-news-json.mjs';
import { readNewsJsonArray } from './literary-news-json-reader.mjs';

const current = new Date('2026-12-10T22:00:00Z');
const legacy = () => ({ inferenceBudgets: [
  { day: '2026-12-10', reservedCalls: 60, draftRequests: 40 },
  { day: '2026-12-11', reservedCalls: 30, draftRequests: 20 },
] });

describe('Provider-day reservations and optional numeric usage', () => {
  it('saturates known overlapping Moscow counters without granting a new upgrade budget', () => {
    const state = legacy(), row = ensureUtcInferenceBudget(state, current);
    expect(row).toMatchObject({ day: '2026-12-10', reservedCalls: 80 });
    expect(utcInferenceBudgetStatus(state, current)).toMatchObject({ remainingCalls: 0,
      nextEligibleAt: '2026-12-11T00:00:00.000Z' });
    state.inferenceBudgets = [];
    expect(ensureUtcInferenceBudget(state, current).reservedCalls).toBe(80);
    expect(ensureUtcInferenceBudget(state, new Date('2026-12-11T00:00:00Z')).reservedCalls).toBe(0);
  });
  it('copies nested usage and preserves every UTC field and digest through the native JSON reader', async () => {
    const state = emptyDailyLedger(current), row = ensureUtcInferenceBudget(state, current);
    row.reservedCalls = 2; addUtcInferenceUsage(row, 'draft', { inputTokens: 123, outputTokens: 45 });
    const copied = copyDailyLedger(state), smaller = copyUtcInferenceBudgets(state.utcInferenceBudgets);
    addUtcInferenceUsage(row, 'review', { inputTokens: 456, outputTokens: 67 });
    expect(copied.utcInferenceBudgets[0].usage.review.calls).toBe(0);
    expect(smaller[0].usage.review.calls).toBe(0);
    const read = await readNewsJsonArray(newsJsonStream(state), { arrayKey: 'accepted', maxBytes: 100000 });
    expect(read).toEqual(state); expect(await newsJsonDigest(read)).toBe(await newsJsonDigest(state));
    await expect(validateDailyLedger(read, current)).resolves.toBe(read);
  });
  it('retains only eight provider days without recycling the current day', () => {
    const state = { inferenceBudgets: [] };
    for (let day = 1; day <= 20; day++) ensureUtcInferenceBudget(state, new Date(`2026-12-${String(day).padStart(2, '0')}T12:00:00Z`)).reservedCalls++;
    expect(state.utcInferenceBudgets.map(row => row.day)).toEqual(Array.from({ length: 8 }, (_, n) => `2026-12-${n + 13}`));
    expect(ensureUtcInferenceBudget(state, new Date('2026-12-20T23:00:00Z')).reservedCalls).toBe(1);
  });
  it('merges legacy and new checkpoints conservatively across both overlapping Moscow dates', async () => {
    const previous = { ...emptyDailyLedger(current), inferenceBudgets: legacy().inferenceBudgets.slice(0, 1) };
    const local = emptyDailyLedger(current);
    const row = ensureUtcInferenceBudget(local, current); row.reservedCalls = 10;
    local.inferenceBudgets = legacy().inferenceBudgets.slice(1);
    const merged = await mergeDailyLedgers(previous, null, local, current);
    expect(merged.utcInferenceBudgets[0].reservedCalls).toBe(80);
    expect(previous).not.toHaveProperty('utcInferenceBudgets');
    expect(local.utcInferenceBudgets[0].reservedCalls).toBe(10);
    expect(mergeUtcInferenceBudgets(previous, null, current)).toBeUndefined();
  });
  it('merges cumulative observations monotonically and fails closed on divergent phase histories', () => {
    const left = { inferenceBudgets: [] }, first = ensureUtcInferenceBudget(left, current); first.reservedCalls = 2;
    addUtcInferenceUsage(first, 'draft', { inputTokens: 50, outputTokens: 10 });
    const right = { utcInferenceBudgets: copyUtcInferenceBudgets(left.utcInferenceBudgets) };
    right.utcInferenceBudgets[0].reservedCalls = 3;
    addUtcInferenceUsage(right.utcInferenceBudgets[0], 'review', { inputTokens: 60, outputTokens: 20 });
    expect(mergeUtcInferenceBudgets(left, right, current)).toEqual(right.utcInferenceBudgets);
    left.utcInferenceBudgets[0].reservedCalls = 1;
    right.utcInferenceBudgets[0].reservedCalls = 1;
    right.utcInferenceBudgets[0].usage.draft = { calls: 0, inputTokens: 0, outputTokens: 0 };
    expect(() => mergeUtcInferenceBudgets(left, right, current)).toThrow('daily_utc_inference_budget_invalid');
  });
  it.each([
    row => { row.reservedCalls = 81; }, row => { row.reservedCalls = -1; },
    row => { row.day = '2026-12-12'; }, row => { row.usage.review.calls = 1; },
    row => { row.usage.draft.outputTokens = 1; }, row => { row.usage.private = 'private'; },
  ])('rejects corrupt persisted UTC counters', mutate => {
    const state = { inferenceBudgets: [] }, row = ensureUtcInferenceBudget(state, current); mutate(row);
    expect(() => checkedUtcInferenceBudgets(state.utcInferenceBudgets, current)).toThrow('daily_utc_inference_budget_invalid');
  });
  it.each([
    { input_tokens: 100, output_tokens: 20, total_tokens: 120, output_tokens_details: { reasoning_tokens: 10 } },
    { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  ])('accepts known model usage without double counting reasoning or retaining metadata', usage => {
    expect(checkedDailyNewsAiUsage(usage)).toEqual({ inputTokens: 100, outputTokens: 20 });
    const observer = vi.fn(); observeDailyNewsAiUsage({ usage, requestId: 'private', response: 'private' }, observer);
    expect(observer).toHaveBeenCalledExactlyOnceWith({ inputTokens: 100, outputTokens: 20 });
  });
  it.each([undefined, null, {}, { input_tokens: '100', output_tokens: 20 },
    { input_tokens: 100, output_tokens: 20, total_tokens: 121 },
    { input_tokens: 100, prompt_tokens: 101, output_tokens: 20 },
    { input_tokens: 100, output_tokens: NaN }, { input_tokens: Infinity, output_tokens: 20 },
    { input_tokens: 1.5, output_tokens: 20 }, { input_tokens: -1, output_tokens: 20 },
    { input_tokens: 1000001, output_tokens: 20 }, { prompt_tokens: 100 },
  ])('treats unavailable or invalid usage as unknown without creating zero-cost observations', usage => {
    const observer = vi.fn(); observeDailyNewsAiUsage({ usage }, observer);
    expect(checkedDailyNewsAiUsage(usage)).toBeNull(); expect(observer).not.toHaveBeenCalled();
  });
});
