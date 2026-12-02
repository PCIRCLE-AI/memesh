import { describe, expect, it } from 'vitest';
import { isOnlyMissingTagFailure, selectFailedMainCiRun } from '../scripts/lib/retry-release-ci.mjs';

const sha = 'a'.repeat(40);

describe('selectFailedMainCiRun', () => {
  it('reruns only the failed main push for the released candidate', () => {
    expect(selectFailedMainCiRun([
      { databaseId: 17, status: 'completed', conclusion: 'failure', headSha: sha, headBranch: 'main', event: 'push' },
      { databaseId: 18, status: 'completed', conclusion: 'failure', headSha: sha, headBranch: 'v4.13.1', event: 'release' },
      { databaseId: 19, status: 'completed', conclusion: 'failure', headSha: 'b'.repeat(40), headBranch: 'main', event: 'push' },
    ], sha)).toEqual({ action: 'rerun-failed', databaseId: 17 });
  });

  it('does not duplicate a candidate that is still running', () => {
    expect(selectFailedMainCiRun([
      { databaseId: 17, status: 'in_progress', conclusion: null, headSha: sha, headBranch: 'main', event: 'push' },
    ], sha)).toEqual({ action: 'await', databaseId: 17 });
  });

  it('does not rerun a successful, cancelled, malformed, or ambiguous candidate', () => {
    expect(selectFailedMainCiRun([
      { databaseId: 17, status: 'completed', conclusion: 'success', headSha: sha, headBranch: 'main', event: 'push' },
    ], sha)).toEqual({ action: 'none' });
    expect(selectFailedMainCiRun([
      { databaseId: 17, status: 'completed', conclusion: 'cancelled', headSha: sha, headBranch: 'main', event: 'push' },
      { databaseId: 18, status: 'completed', conclusion: 'failure', headSha: sha, headBranch: 'main', event: 'push' },
      { databaseId: 19, status: 'completed', conclusion: 'failure', headSha: sha, headBranch: 'main', event: 'push' },
    ], sha)).toEqual({ action: 'ambiguous' });
    expect(selectFailedMainCiRun([
      { databaseId: 17, status: 'completed', conclusion: 'failure', headSha: sha, headBranch: 'main', event: 'push' },
      { databaseId: 18, status: 'in_progress', conclusion: null, headSha: sha, headBranch: 'main', event: 'push' },
    ], sha)).toEqual({ action: 'ambiguous' });
    expect(selectFailedMainCiRun([{ databaseId: '17', status: 'completed', conclusion: 'failure', headSha: sha, headBranch: 'main', event: 'push' }], sha)).toEqual({ action: 'none' });
  });
});

describe('isOnlyMissingTagFailure', () => {
  const marker = 'main declares 4.13.1 and no `v4.13.1` tag exists';
  const releaseGateJob = { conclusion: 'failure', steps: [{ name: 'Release gates (the same ones the publish path runs)', conclusion: 'failure' }] };

  it('allows a retry only when every failed job has the missing-tag evidence', () => {
    expect(isOnlyMissingTagFailure([{ job: releaseGateJob, log: marker }, { job: releaseGateJob, log: marker }], '4.13.1')).toBe(true);
  });

  it('refuses an unrelated or mixed failure', () => {
    expect(isOnlyMissingTagFailure([], '4.13.1')).toBe(false);
    expect(isOnlyMissingTagFailure([{ job: releaseGateJob, log: 'npm test failed' }], '4.13.1')).toBe(false);
    const mixed = { ...releaseGateJob, steps: [...releaseGateJob.steps, { name: 'Windows native boundaries', conclusion: 'failure' }] };
    expect(isOnlyMissingTagFailure([{ job: mixed, log: marker }], '4.13.1')).toBe(false);
    // Two copies in one job do not authorize an unrelated second failed job.
    expect(isOnlyMissingTagFailure([{ job: releaseGateJob, log: `${marker}\n${marker}` }, { job: { conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }, log: 'npm test failed' }], '4.13.1')).toBe(false);
  });
});
