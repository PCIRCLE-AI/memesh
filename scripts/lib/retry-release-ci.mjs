/**
 * Select the one main-push CI run that a just-created release can repair.
 * Release events run on their tag, while the failing run was on main before
 * the tag existed; anything else must not be restarted from release tooling.
 *
 * @param {unknown} runs
 * @param {string|null} headSha
 * @returns {{action: 'rerun-failed', databaseId: number} | {action: 'await', databaseId: number} | {action: 'ambiguous'} | {action: 'none'}}
 */
export function selectFailedMainCiRun(runs, headSha) {
  if (!Array.isArray(runs) || typeof headSha !== 'string') return { action: 'none' };
  const candidates = runs.filter(run =>
    run &&
    typeof run === 'object' &&
    Number.isInteger(run.databaseId) &&
    run.headSha === headSha &&
    run.headBranch === 'main' &&
    run.event === 'push'
  );
  if (candidates.length !== 1) return candidates.length > 1 ? { action: 'ambiguous' } : { action: 'none' };
  const [candidate] = candidates;
  if (candidate.status === 'completed' && candidate.conclusion === 'failure') {
    return { action: 'rerun-failed', databaseId: candidate.databaseId };
  }
  if (candidate.status !== 'completed') return { action: 'await', databaseId: candidate.databaseId };
  return { action: 'none' };
}

/**
 * A rerun is safe only when every failed job stopped at the missing-tag gate.
 * It must not turn a release helper into a retry button for unrelated CI
 * failures on the same commit.
 *
 * @param {unknown} failedJobs
 * @param {unknown} pkgVersion
 */
export function isOnlyMissingTagFailure(failedJobs, pkgVersion) {
  if (!Array.isArray(failedJobs) || failedJobs.length < 1 || typeof pkgVersion !== 'string') return false;
  const marker = `main declares ${pkgVersion} and no \`v${pkgVersion}\` tag exists`;
  return failedJobs.every(({ job, log }) => {
    if (job?.conclusion !== 'failure' || !Array.isArray(job.steps)) return false;
    const failures = job.steps.filter(step => step?.conclusion === 'failure');
    return failures.length === 1 &&
      failures[0].name === 'Release gates (the same ones the publish path runs)' &&
      typeof log === 'string' && log.includes(marker);
  });
}
