import { checkAiCapability } from './lib-literary-news-ai-capability-probe.mjs';

try {
  if (process.env.GITHUB_ACTIONS !== 'true') throw Error('github_actions_required');
  process.env.WRANGLER_LOG = 'none';
  const report = await checkAiCapability({ accountId: process.env.CLOUDFLARE_ACCOUNT_ID, apiToken: process.env.CLOUDFLARE_API_TOKEN });
  console.log(JSON.stringify(report));
  if (report.status !== 'accepted') process.exitCode = 1;
} catch (error) {
  const safe = /^(?:github_actions_required|credentials_missing|ai_capability_(?:remote_session|runtime_init|probe|cleanup)_unconfirmed)$/u;
  console.error(JSON.stringify({ code: safe.test(error?.message ?? '') ? error.message : 'ai_capability_unavailable' }));
  process.exitCode = 1;
}
