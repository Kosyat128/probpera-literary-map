import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../', import.meta.url));
export const crossSpawnSecurityBinding = Object.freeze({
  path: 'package-lock.json',
  baselineCommit: 'd17d9f914a7ab5f230bfa52e086e4872af76ab31',
  beforeSha256: 'e609cfd890b1fe292dda33c4576d9cea6fff591e2c72a4041215d8b017db2dea',
  afterSha256: '902f0593cce977df6a59ea95e2d4659cc2f29be630c41d33377c64a2f28a97e9',
});
export const crossSpawnSecuritySha256 = source => createHash('sha256')
  .update(source.replace(/\r\n?/gu, '\n')).digest('hex');

/** Project only the exact three-field security update; unknown drift remains visible. */
export function projectReviewedCrossSpawnSecurity(relativePath, source) {
  const binding = crossSpawnSecurityBinding;
  if (relativePath !== binding.path || crossSpawnSecuritySha256(source) !== binding.afterSha256) return source;
  const previous = execFileSync('git', ['show', `${binding.baselineCommit}:${binding.path}`], {
    cwd: repository, encoding: 'utf8', maxBuffer: 5 * 1024 * 1024,
  }).replace(/\r\n?/gu, '\n');
  if (crossSpawnSecuritySha256(previous) !== binding.beforeSha256)
    throw new Error('Historical cross-spawn security source has changed');
  return previous;
}
