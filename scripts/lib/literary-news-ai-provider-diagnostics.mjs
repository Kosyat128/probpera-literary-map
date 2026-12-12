// Workers AI error codes reviewed against the provider's table or the explicit
// isolated runtime evidence identified below.
// Diagnostic only: quota/capacity state and retry policy use their existing fields.
// https://developers.cloudflare.com/workers-ai/platform/errors/
export const NEWS_AI_PROVIDER_HTTP_STATUS = Object.freeze({
  5007: 400, 5004: 400, 3039: 400, 3003: 400,
  5018: 403, 5016: 403, 3023: 403, 3041: 403, 5035: 403,
  5019: 405, 5005: 405, 3042: 404, 5028: 410,
  3006: 413, 3007: 408, 3008: 408,
  // GPT-OSS-120B returned HTTP500/code8005 on the unchanged tiny fixture:
  // https://github.com/Kosyat128/probpera-literary-map/actions/runs/48755151240
  8005: 500,
});
const ERROR_CLASSES = new Set(['TimeoutError', 'AbortError', 'InferenceUpstreamError', 'AiInternalError',
  'SyntaxError', 'TypeError', 'Error']);

/** A completed native call returned an output the local parser could not admit. */
export class DailyNewsAiResponseFormatError extends Error {}

export function sanitizeProviderDiagnosticCode(value) {
  const code = typeof value === 'string' && /^[1-9]\d{3}$/u.test(value) ? Number(value) : value;
  return Number.isInteger(code) && Object.hasOwn(NEWS_AI_PROVIDER_HTTP_STATUS, code) ? code : null;
}

export function sanitizeProviderErrorClass(value) {
  return ERROR_CLASSES.has(value) ? value : 'unknown';
}

/** Fixed projection only; never enumerate an Error or copy a provider message. */
export function checkedNewsAiDiagnostics(value) {
  const code = sanitizeProviderDiagnosticCode(value?.providerDiagnosticCode);
  return { ...(code === null ? {} : { providerDiagnosticCode: code }),
    ...(value?.providerErrorClass === undefined ? {} : { providerErrorClass: sanitizeProviderErrorClass(value.providerErrorClass) }) };
}
