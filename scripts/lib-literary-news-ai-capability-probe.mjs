import { fileURLToPath } from 'node:url';
import { nativeAiProbeRuntimeOptions, startNativeAiProbeSession } from './check-literary-news-native-ai-binding.mjs';
import { AI_CANARY_DETAILS, AI_CANARY_STATUSES, AI_CAPABILITY_PROBE_MODELS, AI_CAPABILITY_PROBE_URL }
  from './workers/literary-news-ai-capability-probe-worker.mjs';

const fail = code => { throw Error(code); };
const expectedReport = { transport: 'native-ai-remote-binding', mode: 'production-path-positive-canary', fixture: 'synthetic',
  published: false, publicationBindings: 0, oauthFallback: false };

export function validateAiCapabilityReport(report) {
  const keys = [...Object.keys(expectedReport), 'calls', 'models', 'status', 'detail', 'accepted', 'evidenceConfirmed', 'providerStatus', 'providerCode'];
  if (!report || !Object.keys(report).every(key => keys.includes(key))
    || !Object.entries(expectedReport).every(([key, value]) => report[key] === value)
    || !Number.isInteger(report.calls) || report.calls < 0 || report.calls > 2 || !Array.isArray(report.models)
    || report.models.length !== report.calls || !report.models.every((model, index) => model === AI_CAPABILITY_PROBE_MODELS[index].model)
    || !AI_CANARY_STATUSES.includes(report.status) || (report.detail !== null && !AI_CANARY_DETAILS.includes(report.detail))
    || report.accepted !== (report.status === 'accepted' ? 1 : 0) || report.evidenceConfirmed !== (report.accepted === 1)
    || (report.status === 'accepted' && (report.calls !== 2 || report.detail !== null))
    || (Object.hasOwn(report, 'providerStatus') && (!Number.isInteger(report.providerStatus) || report.providerStatus < 100 || report.providerStatus > 599))
    || (Object.hasOwn(report, 'providerCode') && (!Number.isInteger(report.providerCode) || report.providerCode < 1 || report.providerCode > 10_000_000)))
    fail('report_unconfirmed');
  return report;
}

export async function buildAiCapabilityProbeWorker() {
  const { build } = await import('esbuild');
  const bundle = await build({ stdin: { contents: "export { default } from './workers/literary-news-ai-capability-probe-worker.mjs';",
    resolveDir: fileURLToPath(new URL('.', import.meta.url)), sourcefile: 'ai-capability-probe-entry.mjs' },
    bundle: true, write: false, format: 'esm',
    platform: 'browser', target: 'es2022', external: ['node:*'], logLevel: 'silent' });
  if (bundle.outputFiles.length !== 1) fail('bundle_unconfirmed');
  return bundle.outputFiles[0].text;
}

async function defaultRuntime(connection) {
  const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import('miniflare');
  return new Miniflare(convertV4MiniflareOptions({ ...nativeAiProbeRuntimeOptions(connection, await buildAiCapabilityProbeWorker()),
    log: new Log(LogLevel.NONE), logRequests: false }));
}

async function readReport(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    fail('report_unconfirmed');
  }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2048) fail('report_unconfirmed');
      text += decoder.decode(value, { stream: true });
    }
    return validateAiCapabilityReport(JSON.parse(text + decoder.decode()));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function checkAiCapability({ accountId, apiToken, startSession = startNativeAiProbeSession,
  createRuntime = defaultRuntime } = {}) {
  if (typeof accountId !== 'string' || !/^[a-f0-9]{32}$/iu.test(accountId) || typeof apiToken !== 'string'
    || !apiToken || apiToken.trim() !== apiToken || /[\r\n]/u.test(apiToken)) fail('credentials_missing');
  let session, runtime, timer, report, failedStage;
  let stage = 'remote_session';
  try {
    session = await startSession({ accountId, apiToken });
    await session.ready;
    stage = 'runtime_init';
    runtime = await createRuntime(session.remoteProxyConnectionString);
    stage = 'probe';
    report = await Promise.race([runtime.dispatchFetch(AI_CAPABILITY_PROBE_URL, { method: 'POST' }).then(readReport),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('probe_timeout')), 100_000); })]);
  } catch { failedStage = stage; }
  finally {
    clearTimeout(timer);
    for (const resource of [runtime, session]) {
      if (resource) {
        try { await resource.dispose(); } catch { failedStage ||= 'cleanup'; }
      }
    }
  }
  if (failedStage) fail(`ai_capability_${failedStage}_unconfirmed`);
  return report;
}
