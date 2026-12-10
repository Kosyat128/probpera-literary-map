import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crossSpawnSecurityBinding as binding, crossSpawnSecuritySha256 as sha,
  projectReviewedCrossSpawnSecurity as project } from './reviewed-cross-spawn-security.mjs';
import { projectPublicationImageFix } from './reviewed-publication-image-fix.mjs';
import { projectReviewedAdminWorkerCompatibility } from './reviewed-admin-worker-compatibility.mjs';
import { projectReviewedNewsRuntimeDependencySecurity } from './reviewed-news-runtime-dependency-security.mjs';

const read = path => readFileSync(path, 'utf8').replace(/\r\n?/gu, '\n');
const historical = path => execFileSync('git', ['show', `${binding.baselineCommit}:${path}`], {
  encoding: 'utf8', maxBuffer: 5 * 1024 * 1024,
}).replace(/\r\n?/gu, '\n');
const helper = 'scripts/lib/reviewed-cross-spawn-security.mjs';
const outer = 'scripts/lib/reviewed-publication-image-fix.mjs';

describe('Exact cross-spawn security update preserves historical dependency authority', () => {
  it('pins the complete current lockfile independently of historical projection', () => {
    expect(binding).toEqual({ path: 'package-lock.json',
      baselineCommit: 'd17d9f914a7ab5f230bfa52e086e4872af76ab31',
      beforeSha256: 'e609cfd890b1fe292dda33c4576d9cea6fff591e2c72a4041215d8b017db2dea',
      afterSha256: '902f0593cce977df6a59ea95e2d4659cc2f29be630c41d33377c64a2f28a97e9' });
    expect(sha(read(binding.path))).toBe(binding.afterSha256);
    expect(sha(historical(binding.path))).toBe(binding.beforeSha256);
    expect(binding.afterSha256).not.toBe(binding.beforeSha256);
  });

  it('changes only version, registry URL and integrity for cross-spawn 7.1.2', () => {
    const current = JSON.parse(read(binding.path)), before = JSON.parse(historical(binding.path));
    const key = 'node_modules/cross-spawn';
    const changed = [...new Set([...Object.keys(before.packages), ...Object.keys(current.packages)])]
      .filter(path => JSON.stringify(before.packages[path]) !== JSON.stringify(current.packages[path]));
    expect(changed).toEqual([key]);
    expect(before.packages[key].version).toBe('7.0.6');
    expect(current.packages[key]).toEqual({ ...before.packages[key], version: '7.1.2',
      resolved: 'https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.1.2.tgz',
      integrity: 'sha512-8BPK2r+sKWC8sDinRwLwrFMq2lXTBBwzYYEB9LiCznfMurOi4FOvQflq3XOLGG+HPdMSVpe+k/s96+AtDEOgPg==' });
    expect({ ...current, packages: null }).toEqual({ ...before, packages: null });
    for (const path of ['package.json', 'apps/admin/package.json']) expect(read(path)).toBe(historical(path));
    expect(read('.github/workflows/quality.yml').split('run: npm audit --omit=dev --audit-level=high')).toHaveLength(2);
  });

  it('restores the immutable predecessor through the existing outer read boundary', () => {
    const current = read(binding.path), before = historical(binding.path);
    for (const source of [current, current.replaceAll('\n', '\r\n')]) {
      expect(project(binding.path, source)).toBe(before);
      expect(projectPublicationImageFix(binding.path, source)).toBe(before);
    }
    expect(project(binding.path, before)).toBe(before);
    expect(projectReviewedNewsRuntimeDependencySecurity(binding.path, current))
      .toBe(projectReviewedNewsRuntimeDependencySecurity(binding.path, before));
    // Old security tests still receive their exact historical view, with their pins intact.
    expect(sha(projectReviewedAdminWorkerCompatibility(binding.path, current)))
      .toBe('738226d3dcb3f908dafd0007d72763543479dd9bfff4497404f38eab87d27908');
  });

  it.each(['version', 'resolved', 'integrity', 'duplicate', 'appended', 'unrelated', 'rollback'])(
    'never approves or conceals %s drift', mode => {
      const source = read(binding.path), before = historical(binding.path);
      const current = JSON.parse(source), previous = JSON.parse(before);
      const key = 'node_modules/cross-spawn';
      let changed;
      if (['version', 'resolved', 'integrity'].includes(mode)) {
        current.packages[key][mode] = previous.packages[key][mode];
        changed = JSON.stringify(current, null, 2) + '\n';
      } else if (mode === 'duplicate') changed = source + source;
      else if (mode === 'appended') changed = source + '\n/* Unknown bytes stay visible. */\n';
      else if (mode === 'unrelated') {
        current.packages['node_modules/next'].version = '999.0.0';
        changed = JSON.stringify(current, null, 2) + '\n';
      } else changed = before;
      expect(changed).not.toBe(source);
      expect(sha(changed)).not.toBe(binding.afterSha256);
      expect(project(binding.path, changed)).toBe(changed);
      expect(projectPublicationImageFix(binding.path, changed)).toBe(changed);
    });

  it('leaves unknown paths and content untouched', () => {
    const current = read(binding.path);
    expect(project('unknown.json', current)).toBe(current);
    expect(project('package.json', current)).toBe(current);
    expect(project(binding.path, 'unknown source\r\n')).toBe('unknown source\r\n');
  });

  it('keeps the prior outer helper byte-identical after reversing only its new hook', () => {
    const source = read(outer);
    expect(sha(read(helper))).toBe('097bbbfeb27c025dbc7cdd79769957805383384f7b3f2809fa6135288bad1f9b');
    expect(sha(source)).toBe('0a2c536697b9e03dac5e94dbd1423db5cf2ee9de7588a4a10d4d7b46a1a5deb3');
    const addedImport = 'import { projectReviewedCrossSpawnSecurity } from "./reviewed-cross-spawn-security.mjs";\n';
    const addedCall = '  let projected = projectReviewedCrossSpawnSecurity(relativePath, source);';
    expect(source.split(addedImport)).toHaveLength(2);
    expect(source.split(addedCall)).toHaveLength(2);
    const previous = source.replace(addedImport, '').replace(addedCall, '  let projected = source;');
    expect(previous).toBe(historical(outer));
    expect(sha(previous)).toBe('ff208e3ab3c98c04307544640b843c18401a96a19da6a5372364e226f450650b');
    expect(read(helper)).toContain("relativePath !== binding.path || crossSpawnSecuritySha256(source) !== binding.afterSha256");
  });
});
