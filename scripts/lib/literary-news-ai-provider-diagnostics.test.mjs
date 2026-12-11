import { describe, expect, it } from 'vitest';
import { NEWS_AI_PROVIDER_HTTP_STATUS, sanitizeProviderDiagnosticCode,
  sanitizeProviderErrorClass, checkedNewsAiDiagnostics } from './literary-news-ai-provider-diagnostics.mjs';

describe('bounded provider diagnostics without provider text', () => {
  it.each(Object.keys(NEWS_AI_PROVIDER_HTTP_STATUS).map(Number).filter(code => code !== 8005))('retains the official diagnostic code %s', code => {
    expect(sanitizeProviderDiagnosticCode(code)).toBe(code);
    expect(sanitizeProviderDiagnosticCode(String(code))).toBe(code);
    expect(NEWS_AI_PROVIDER_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
    expect(NEWS_AI_PROVIDER_HTTP_STATUS[code]).toBeLessThan(500);
  });
  it('maps only the independently observed runtime code8005 to HTTP500', () => {
    expect(sanitizeProviderDiagnosticCode(8005)).toBe(8005);
    expect(sanitizeProviderDiagnosticCode('8005')).toBe(8005);
    expect(NEWS_AI_PROVIDER_HTTP_STATUS[8005]).toBe(500);
    expect(checkedNewsAiDiagnostics({ providerDiagnosticCode: 8005, providerErrorClass: 'Error', message: 'private' }))
      .toEqual({ providerDiagnosticCode: 8005, providerErrorClass: 'Error' });
  });
  it.each([undefined, null, false, {}, [], 0, -5035, 5035.1, '05035', ' 5035', '5035: private',
    'private-5035-request', 9999, 8004, 8006, 'private-8005-request', 3036, 4006, 402, 3040])('does not broaden the diagnostic allowlist with %j', value => {
    expect(sanitizeProviderDiagnosticCode(value)).toBeNull();
  });
  it.each(['TimeoutError', 'AbortError', 'InferenceUpstreamError', 'AiInternalError', 'SyntaxError', 'TypeError', 'Error'])(
    'retains only the known class %s', value => expect(sanitizeProviderErrorClass(value)).toBe(value));
  it('projects only two explicit fields and never copies messages, causes or credentials', () => {
    const marker = 'PRIVATE_PROVIDER_URL_TOKEN_AND_PROMPT';
    const error = Object.assign(Error(marker), { providerDiagnosticCode: '5035', providerErrorClass: 'InferenceUpstreamError',
      cause: { code: 3006, message: marker }, stack: marker, body: marker, code: 5007, token: marker });
    expect(checkedNewsAiDiagnostics(error)).toEqual({ providerDiagnosticCode: 5035, providerErrorClass: 'InferenceUpstreamError' });
    expect(JSON.stringify(checkedNewsAiDiagnostics(error))).not.toContain(marker);
    expect(checkedNewsAiDiagnostics({ providerDiagnosticCode: marker, providerErrorClass: marker }))
      .toEqual({ providerErrorClass: 'unknown' });
    expect(checkedNewsAiDiagnostics({ code: 5035, name: 'Error', message: marker })).toEqual({});
    expect(checkedNewsAiDiagnostics(null)).toEqual({});
    expect(checkedNewsAiDiagnostics(undefined)).toEqual({});
    expect(Object.isFrozen(NEWS_AI_PROVIDER_HTTP_STATUS)).toBe(true);
  });
});
