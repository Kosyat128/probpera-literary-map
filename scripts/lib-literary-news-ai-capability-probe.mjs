import { fileURLToPath } from 'node:url';
import { nativeAiProbeRuntimeOptions, startNativeAiProbeSession } from './check-literary-news-native-ai-binding.mjs';
import { AI_CAPABILITY_MISMATCHES, AI_CAPABILITY_PROBE_MODELS, AI_CAPABILITY_PROBE_URL }
  from './workers/literary-news-ai-capability-probe-worker.mjs';

const fail = code => { throw Error(code); };
const outcomeStatuses = new Set(['confirmed', 'upstream_rejected', 'binding_rejected', 'response_invalid',
  'fixture_unconfirmed', 'request_timeout']);
const expectedReport = { transport: 'native-ai-remote-binding', calls: AI_CAPABILITY_PROBE_MODELS.length,
  published: false, publicationBindings: 0, oauthFallback: false };

export function validateAiCapabilityReport(report) {
  if (!report || Object.keys(report).length !== Object.keys(expectedReport).length + 1
    || !Object.hasOwn(report, 'outcomes') || !Object.entries(expectedReport).every(([key, value]) => report[key] === value)
    || !Array.isArray(report.outcomes) || report.outcomes.length !== expectedReport.calls) fail('report_unconfirmed');
  const outcomes = report.outcomes.map((row, index) => {
    const { phase, model } = AI_CAPABILITY_PROBE_MODELS[index];
    if (!row || row.phase !== phase || row.model !== model || row.published !== false || !outcomeStatuses.has(row.status)
      || !Object.keys(row).every(key => ['phase', 'model', 'status', 'published', 'upstreamStatus', 'upstreamCode', 'mismatches'].includes(key))
      || (Object.hasOwn(row, 'mismatches') && (!Array.isArray(row.mismatches) || row.mismatches.length === 0
        || row.mismatches.length > AI_CAPABILITY_MISMATCHES.length || new Set(row.mismatches).size !== row.mismatches.length
        || !row.mismatches.every(code => AI_CAPABILITY_MISMATCHES.includes(code))))
      || (Object.hasOwn(row, 'mismatches') !== (row.status === 'fixture_unconfirmed'))
      || (Object.hasOwn(row, 'upstreamStatus') && (!Number.isInteger(row.upstreamStatus) || row.upstreamStatus < 100 || row.upstreamStatus > 599))
      || (Object.hasOwn(row, 'upstreamCode') && (!Number.isInteger(row.upstreamCode) || row.upstreamCode < 1 || row.upstreamCode > 10_000_000)))
      fail('report_unconfirmed');
    return row;
  });
  return { ...expectedReport, outcomes };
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
