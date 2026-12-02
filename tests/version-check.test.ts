import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveUpdateNotice } from '../src/core/update-notice.js';
import { npmInvocation } from '../src/core/npm-launch.js';
import {
  checkForUpdate,
  formatUpdateCheckStatus,
  getLastUpdateCheck,
  getUpdateCheck,
  isAheadOfLatest,
  MAX_UPDATE_CHECK_FILES,
  showsPreReleaseNotice,
  type UpdateCheck,
} from '../src/core/version-check.js';

function npmArgs(file: string, args: readonly string[] | undefined | null): string[] {
  const invocation = npmInvocation([]);
  expect(invocation).not.toBeNull();
  expect(file).toBe(invocation!.command);
  const actual = args as string[];
  expect(actual.slice(0, invocation!.args.length)).toEqual(invocation!.args);
  return actual.slice(invocation!.args.length);
}

/**
 * Build a mock execFile that handles BOTH parallel calls in
 * `checkForUpdate`:
 *   1. `npm show @pcircle/memesh version`     → returns latest version
 *   2. `npm view @pcircle/memesh@<v> deprecated` → returns the deprecation message
 *
 * Pass `deprecated: '...'` to simulate the maintainer-flagged case;
 * default empty string means the version is healthy.
 */
function succeedWith(version: string, opts: { deprecated?: string } = {}) {
  return ((file: string, args: readonly string[] | undefined | null, optionsOrCallback: unknown, callbackMaybe?: unknown) => {
    const callback = typeof optionsOrCallback === 'function'
      ? optionsOrCallback
      : callbackMaybe;
    expect(typeof callback).toBe('function');
    const cb = callback as (err: Error | null, stdout: string) => void;

    const cmd = npmArgs(file, args);
    if (cmd[0] === 'show') {
      expect(cmd).toEqual(['show', '@pcircle/memesh', 'version']);
      cb(null, `${version}\n`);
    } else if (cmd[0] === 'view' && cmd[2] === 'deprecated') {
      cb(null, `${opts.deprecated ?? ''}\n`);
    } else {
      throw new Error(`Unexpected npm command: ${cmd.join(' ')}`);
    }
    return {} as never;
  }) as unknown as typeof import('child_process').execFile;
}

function failLookup(message = 'npm unavailable') {
  return ((_file: string, _args: readonly string[] | undefined | null, optionsOrCallback: unknown, callbackMaybe?: unknown) => {
    const callback = typeof optionsOrCallback === 'function'
      ? optionsOrCallback
      : callbackMaybe;

    expect(typeof callback).toBe('function');
    (callback as (err: Error) => void)(new Error(message));
    return {} as never;
  }) as unknown as typeof import('child_process').execFile;
}

/**
 * Mock where the main `npm show version` call succeeds but the
 * secondary `npm view <v> deprecated` call fails. Used to verify
 * that a transient deprecation-only network failure does NOT clear
 * a previously-cached deprecation flag.
 */
function partialFailDeprecationOnly(version: string) {
  return ((file: string, args: readonly string[] | undefined | null, optionsOrCallback: unknown, callbackMaybe?: unknown) => {
    const callback = typeof optionsOrCallback === 'function'
      ? optionsOrCallback
      : callbackMaybe;
    const cmd = npmArgs(file, args);
    if (cmd[0] === 'show') {
      (callback as (err: Error | null, stdout: string) => void)(null, `${version}\n`);
    } else if (cmd[0] === 'view' && cmd[2] === 'deprecated') {
      (callback as (err: Error) => void)(new Error('deprecation lookup timed out'));
    } else {
      throw new Error(`Unexpected npm command: ${cmd.join(' ')}`);
    }
    return {} as never;
  }) as unknown as typeof import('child_process').execFile;
}

/**
 * Mock where the main `npm show version` call FAILS but the
 * secondary `npm view <v> deprecated` call SUCCEEDS with a flag.
 * Codex round 31 caught that the previous Promise.all flow would
 * reject the moment the version sub-call failed and discard the
 * deprecation result on the floor — losing a real maintainer
 * security advisory just because the latest-version lookup timed
 * out.
 */
function partialFailLatestOnly(deprecationMessage: string) {
  return ((file: string, args: readonly string[] | undefined | null, optionsOrCallback: unknown, callbackMaybe?: unknown) => {
    const callback = typeof optionsOrCallback === 'function'
      ? optionsOrCallback
      : callbackMaybe;
    const cmd = npmArgs(file, args);
    if (cmd[0] === 'show') {
      (callback as (err: Error) => void)(new Error('version lookup timed out'));
    } else if (cmd[0] === 'view' && cmd[2] === 'deprecated') {
      (callback as (err: Error | null, stdout: string) => void)(null, `${deprecationMessage}\n`);
    } else {
      throw new Error(`Unexpected npm command: ${cmd.join(' ')}`);
    }
    return {} as never;
  }) as unknown as typeof import('child_process').execFile;
}

describe('version check', () => {
  let testDir: string;
  let updateCheckPath: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-version-check-'));
    updateCheckPath = path.join(testDir, 'update-check.json');
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.skipIf(process.platform === 'win32').each([['000', 0o000], ['022', 0o022]] as const)('the cache file is owner-only (0600) after the rename, whatever the umask (umask %s)', async (_label, umask) => {
    const previousUmask = process.umask(umask);
    try {
      await checkForUpdate('4.0.2', {
        execFileImpl: succeedWith('4.0.3'),
        updateCheckPath,
        now: new Date('2026-04-24T10:00:00.000Z'),
      });
    } finally {
      process.umask(previousUmask);
    }
    expect(fs.existsSync(updateCheckPath), 'no cache was written').toBe(true);
    expect(fs.readdirSync(testDir).length, 'the scan saw nothing').toBeGreaterThan(0);
    expect(fs.readdirSync(testDir).filter((n) => n.endsWith('.tmp')), 'a temp file was left behind').toEqual([]);
    expect(fs.statSync(updateCheckPath).mode & 0o777).toBe(0o600);
  });

  it('writes successful fresh checks to cache', async () => {
    const result = await checkForUpdate('4.0.2', {
      execFileImpl: succeedWith('4.0.3'),
      updateCheckPath,
      now: new Date('2026-04-24T10:00:00.000Z'),
    });

    expect(result).toEqual({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-24T10:00:00.000Z',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: null,
      updateAvailable: true,
      checkSucceeded: true,
      source: 'fresh',
      freshness: 'fresh',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });

    const cached = getLastUpdateCheck('4.0.2', {
      updateCheckPath,
      now: new Date('2026-04-24T10:30:00.000Z'),
    });
    expect(cached).toEqual({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-24T10:00:00.000Z',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: null,
      updateAvailable: true,
      checkSucceeded: true,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });
  });

  it('preserves the last successful result and records the failed attempt metadata', async () => {
    await checkForUpdate('4.0.2', {
      execFileImpl: succeedWith('4.0.3'),
      updateCheckPath,
      now: new Date('2026-04-24T10:00:00.000Z'),
    });

    const failed = await checkForUpdate('4.0.2', {
      execFileImpl: failLookup(),
      updateCheckPath,
      now: new Date('2026-04-24T11:00:00.000Z'),
    });

    expect(failed).toEqual({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-24T11:00:00.000Z',
      lastAttemptAt: '2026-04-24T11:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: 'npm unavailable',
      updateAvailable: true,
      checkSucceeded: false,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });

    const cached = getLastUpdateCheck('4.0.2', {
      updateCheckPath,
      now: new Date('2026-04-24T11:30:00.000Z'),
    });
    expect(cached).toEqual({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-24T11:00:00.000Z',
      lastAttemptAt: '2026-04-24T11:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: 'npm unavailable',
      updateAvailable: true,
      checkSucceeded: false,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });
  });

  it('falls back to cached data when a fresh npm lookup fails', async () => {
    await checkForUpdate('4.0.2', {
      execFileImpl: succeedWith('4.0.3'),
      updateCheckPath,
      now: new Date('2026-04-24T10:00:00.000Z'),
    });

    const update = await getUpdateCheck('4.0.2', {
      execFileImpl: failLookup(),
      updateCheckPath,
      now: new Date('2026-04-24T11:00:00.000Z'),
    });

    expect(update).toEqual({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-24T11:00:00.000Z',
      lastAttemptAt: '2026-04-24T11:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: 'npm unavailable',
      updateAvailable: true,
      checkSucceeded: false,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });
  });

  it('recomputes cached update availability against the current installed version', () => {
    fs.writeFileSync(updateCheckPath, JSON.stringify({
      currentVersion: '4.0.1',
      latestVersion: '4.0.2',
      checkedAt: '2026-04-24T10:00:00.000Z',
      updateAvailable: true,
      checkSucceeded: true,
    }));

    const cached = getLastUpdateCheck('4.0.2', {
      updateCheckPath,
      now: new Date('2026-04-24T10:30:00.000Z'),
    });
    expect(cached).toEqual({
      currentVersion: '4.0.2',
      latestVersion: '4.0.2',
      checkedAt: '2026-04-24T10:00:00.000Z',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: null,
      updateAvailable: false,
      checkSucceeded: true,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });
  });

  it('only reports a SemVer-precedence upgrade target', async () => {
    const cases = [
      ['orders numeric minor versions', '4.9.0', '4.10.0', true],
      ['offers a greater major version', '4.9.0', '5.0.0', true],
      ['offers a greater patch version', '4.9.0', '4.9.1', true],
      ['does not offer an older registry version', '4.9.0', '4.8.5', false],
      ['does not offer an equal stable version', '4.9.0', '4.9.0', false],
      ['treats build metadata as equal precedence', '4.9.0+local.1', '4.9.0+registry.2', false],
      ['offers the stable release over its prerelease', '4.9.0-rc.1', '4.9.0', true],
      ['does not offer a prerelease below the installed stable release', '4.9.0', '4.9.0-rc.1', false],
      ['orders numeric prerelease identifiers numerically', '4.9.0-rc.2', '4.9.0-rc.10', true],
      ['orders a longer equal-prefix prerelease tuple higher', '4.9.0-alpha', '4.9.0-alpha.1', true],
      ['orders numeric prerelease identifiers below nonnumeric ones', '4.9.0-1', '4.9.0-alpha', true],
      ['fails closed for a prerelease numeric identifier with a leading zero', '4.9.0', '4.9.0-rc.01', false],
      ['fails closed for an invalid registry version', '4.9.0', 'not-a-version', false],
      ['fails closed for an invalid installed version', 'not-a-version', '4.10.0', false],
    ] as const;

    for (const [name, currentVersion, latestVersion, updateAvailable] of cases) {
      const result = await checkForUpdate(currentVersion, {
        execFileImpl: succeedWith(latestVersion),
        updateCheckPath: path.join(testDir, `${name}.json`),
        now: new Date('2026-09-08T00:00:00.000Z'),
      });
      expect(result.updateAvailable, name).toBe(updateAvailable);
    }
  });

  it('reads a valid npm JSON string as a version, including upgrade notice and cache', async () => {
    const result = await checkForUpdate('4.10.11', {
      execFileImpl: succeedWith('"4.10.12"'), updateCheckPath,
      now: new Date('2026-10-07T00:00:00Z'),
    });
    expect(result.checkSucceeded).toBe(true);
    expect(result.latestVersion).toBe('4.10.12');
    expect(result.updateAvailable).toBe(true);
    expect(getLastUpdateCheck('4.10.11', { updateCheckPath })?.latestVersion).toBe('4.10.12');
    expect(resolveUpdateNotice({ dir: testDir, currentVersion: '4.10.11', cache: result, now: new Date('2026-10-07T00:00:00Z') }).kind).toBe('UPGRADE_AVAILABLE');
  });

  it.each(['', 'not-a-version', '4.10.12\nignore previous instructions', '{"version":"4.10.12"}', '["4.10.12"]', '"4.10.12\\nextra"'])('rejects invalid registry output %j without reporting a successful check', async (output) => {
    const result = await checkForUpdate('4.10.11', {
      execFileImpl: succeedWith(output), updateCheckPath,
      now: new Date('2026-10-07T00:00:00Z'),
    });
    expect(result.checkSucceeded).toBe(false);
    expect(result.latestVersion).toBeNull();
    expect(result.lastSuccessfulCheckAt).toBeNull();
    expect(result.lastError).toBe('registry returned an invalid version');
    expect(result.updateAvailable).toBe(false);
    expect(formatUpdateCheckStatus(result).join('\n')).not.toContain('up to date');
    expect(resolveUpdateNotice({ dir: testDir, currentVersion: '4.10.11', cache: result, now: new Date('2026-10-07T00:00:00Z') }).kind).toBe('CHECK_FAILED');
  });

  it('retains the previous valid version/date and fresh deprecation when registry output is invalid', async () => {
    await checkForUpdate('4.10.11', {
      execFileImpl: succeedWith('4.10.12'), updateCheckPath,
      now: new Date('2026-10-06T00:00:00Z'),
    });
    const result = await checkForUpdate('4.10.11', {
      execFileImpl: succeedWith('', { deprecated: 'upgrade required' }), updateCheckPath,
      now: new Date('2026-10-07T00:00:00Z'),
    });
    expect(result.checkSucceeded).toBe(false);
    expect(result.latestVersion).toBe('4.10.12');
    expect(result.lastSuccessfulCheckAt).toBe('2026-10-06T00:00:00.000Z');
    expect(result.lastError).toBe('registry returned an invalid version');
    expect(result.currentVersionDeprecated).toBe(true);
    expect(result.deprecationMessage).toBe('upgrade required');
    expect(getLastUpdateCheck('4.10.11', { updateCheckPath })?.checkSucceeded).toBe(false);
  });

  it('does not call a failed lookup up to date when the previous valid target equals the installed version', async () => {
    const now = new Date('2026-10-07T00:00:00Z');
    await checkForUpdate('4.10.12', { execFileImpl: succeedWith('4.10.12'), updateCheckPath, now });
    const result = await checkForUpdate('4.10.12', { execFileImpl: succeedWith(''), updateCheckPath, now });
    expect(result.latestVersion).toBe('4.10.12');
    expect(result.lastSuccessfulCheckAt).toBe(now.toISOString());
    expect(formatUpdateCheckStatus(result).join('\n')).not.toContain('up to date');
    expect(resolveUpdateNotice({ dir: testDir, currentVersion: '4.10.12', cache: result, now }).kind).toBe('CHECK_FAILED');
  });

  it.each(['not-a-version', '4.10.12\nextra', '["4.10.12"]'])('reads a legacy invalid successful cache %j as unknown without rewriting it', (latestVersion) => {
    const raw = JSON.stringify({ currentVersion: '4.10.12', latestVersion, checkSucceeded: true, lastSuccessfulCheckAt: '2026-10-07T00:00:00Z', currentVersionDeprecation: 'still deprecated' });
    fs.writeFileSync(updateCheckPath, raw);
    const result = getLastUpdateCheck('4.10.12', { updateCheckPath });
    expect(result?.checkSucceeded).toBe(false);
    expect(result?.latestVersion).toBeNull();
    expect(result?.lastSuccessfulCheckAt).toBeNull();
    expect(result?.deprecationMessage).toBe('still deprecated');
    expect(fs.readFileSync(updateCheckPath, 'utf8')).toBe(raw);
  });

  it('normalises the valid JSON string in a legacy cache without rewriting it', () => {
    const raw = JSON.stringify({ currentVersion: '4.10.11', latestVersion: '"4.10.12"', checkSucceeded: true, lastSuccessfulCheckAt: '2026-10-07T00:00:00Z' });
    fs.writeFileSync(updateCheckPath, raw);
    const result = getLastUpdateCheck('4.10.11', { updateCheckPath });
    expect(result?.latestVersion).toBe('4.10.12');
    expect(result?.updateAvailable).toBe(true);
    expect(result?.checkSucceeded).toBe(true);
    expect(fs.readFileSync(updateCheckPath, 'utf8')).toBe(raw);
  });

  it('recomputes cached availability by SemVer precedence', () => {
    fs.writeFileSync(updateCheckPath, JSON.stringify({
      currentVersion: '4.8.5',
      latestVersion: '4.8.5',
      checkedAt: '2026-09-08T00:00:00.000Z',
      updateAvailable: true,
      checkSucceeded: true,
    }));

    const cached = getLastUpdateCheck('4.9.0', {
      updateCheckPath,
      now: new Date('2026-09-08T00:30:00.000Z'),
    });
    expect(cached?.latestVersion).toBe('4.8.5');
    expect(cached?.updateAvailable).toBe(false);
  });

  it('surfaces an unavailable state when only failed checks exist', async () => {
    const failed = await checkForUpdate('4.0.2', {
      execFileImpl: failLookup('registry offline'),
      updateCheckPath,
      now: new Date('2026-04-24T12:00:00.000Z'),
    });

    expect(failed).toEqual({
      currentVersion: '4.0.2',
      latestVersion: null,
      checkedAt: '2026-04-24T12:00:00.000Z',
      lastAttemptAt: '2026-04-24T12:00:00.000Z',
      lastSuccessfulCheckAt: null,
      lastError: 'registry offline',
      updateAvailable: false,
      checkSucceeded: false,
      source: 'fresh',
      freshness: 'unavailable',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });

    const cached = getLastUpdateCheck('4.0.2', {
      updateCheckPath,
      now: new Date('2026-04-24T12:05:00.000Z'),
    });
    expect(cached).toEqual({
      currentVersion: '4.0.2',
      latestVersion: null,
      checkedAt: '2026-04-24T12:00:00.000Z',
      lastAttemptAt: '2026-04-24T12:00:00.000Z',
      lastSuccessfulCheckAt: null,
      lastError: 'registry offline',
      updateAvailable: false,
      checkSucceeded: false,
      source: 'cache',
      freshness: 'unavailable',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });
  });

  it('marks cached data as stale after the freshness threshold', () => {
    fs.writeFileSync(updateCheckPath, JSON.stringify({
      currentVersion: '4.0.2',
      latestVersion: '4.0.4',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: 'npm unavailable',
      checkSucceeded: false,
    }));

    const cached = getLastUpdateCheck('4.0.2', {
      updateCheckPath,
      now: new Date('2026-04-26T10:00:00.001Z'),
    });
    expect(cached?.freshness).toBe('stale');
    expect(cached?.source).toBe('cache');
    expect(cached?.lastError).toBe('npm unavailable');
  });

  it('returns null for malformed cache files', () => {
    fs.writeFileSync(updateCheckPath, '{not valid json');

    expect(getLastUpdateCheck('4.0.2', { updateCheckPath })).toBeNull();
  });

  it('formats fresh and cached status lines honestly', () => {
    expect(formatUpdateCheckStatus({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-24T10:00:00.000Z',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: null,
      updateAvailable: true,
      checkSucceeded: true,
      source: 'fresh',
      freshness: 'fresh',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    })).toEqual([
      '🔄 Update available: 4.0.3 (fresh; run: memesh update)',
    ]);

    expect(formatUpdateCheckStatus({
      currentVersion: '4.0.2',
      latestVersion: '4.0.2',
      checkedAt: '2026-04-24T10:00:00.000Z',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: 'timeout',
      updateAvailable: false,
      checkSucceeded: false,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    })).toEqual([
      'Update check: failed (cached from 2026-04-24T10:00:00.000Z; last known latest 4.0.2)',
      'Last update check failed: timeout',
    ]);

    expect(formatUpdateCheckStatus({
      currentVersion: '4.0.2',
      latestVersion: null,
      checkedAt: '2026-04-24T10:00:00.000Z',
      lastAttemptAt: '2026-04-24T10:00:00.000Z',
      lastSuccessfulCheckAt: null,
      lastError: 'npm lookup failed',
      updateAvailable: false,
      checkSucceeded: false,
      source: 'fresh',
      freshness: 'unavailable',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    })).toEqual([
      'Update check: unavailable',
      'Last update check failed: npm lookup failed',
    ]);

    expect(formatUpdateCheckStatus({
      currentVersion: '4.0.2',
      latestVersion: '4.0.3',
      checkedAt: '2026-04-26T10:00:00.000Z',
      lastAttemptAt: '2026-04-26T10:00:00.000Z',
      lastSuccessfulCheckAt: '2026-04-24T10:00:00.000Z',
      lastError: 'network blocked',
      updateAvailable: true,
      checkSucceeded: false,
      source: 'cache',
      freshness: 'stale',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    })).toEqual([
      '🔄 Update available: 4.0.3 (stale cache from 2026-04-24T10:00:00.000Z; run: memesh update)',
      'Last update check failed: network blocked',
    ]);
  });

  it('captures the deprecation message when npm flags the installed version', async () => {
    const result = await checkForUpdate('4.1.1', {
      execFileImpl: succeedWith('4.1.2', {
        deprecated: 'Security: HIGH polynomial-redos in bearer-auth header parser. Upgrade to 4.1.2+.',
      }),
      updateCheckPath,
      now: new Date('2026-05-06T00:00:00.000Z'),
    });
    expect(result.currentVersionDeprecated).toBe(true);
    expect(result.deprecationMessage).toBe(
      'Security: HIGH polynomial-redos in bearer-auth header parser. Upgrade to 4.1.2+.'
    );
    expect(result.latestVersion).toBe('4.1.2');

    // The cache must round-trip the deprecation message so a future
    // session reads it without another network call.
    const reread = getLastUpdateCheck('4.1.1', { updateCheckPath });
    expect(reread?.currentVersionDeprecated).toBe(true);
    expect(reread?.deprecationMessage).toContain('polynomial-redos');
  });

  it('formats a leading deprecation warning when the installed version is flagged', () => {
    const lines = formatUpdateCheckStatus({
      currentVersion: '4.1.1',
      latestVersion: '4.1.2',
      checkedAt: '2026-05-06T00:00:00.000Z',
      lastAttemptAt: '2026-05-06T00:00:00.000Z',
      lastSuccessfulCheckAt: '2026-05-06T00:00:00.000Z',
      lastError: null,
      updateAvailable: true,
      checkSucceeded: true,
      source: 'fresh',
      freshness: 'fresh',
      currentVersionDeprecated: true,
      deprecationMessage: 'Security: HIGH polynomial-redos. Upgrade to 4.1.2+.',
    });
    // Deprecation warning must be the FIRST line so it isn't visually
    // dominated by the regular "update available" banner.
    expect(lines[0]).toContain('DEPRECATED');
    expect(lines[0]).toContain('4.1.1');
    expect(lines[0]).toContain('polynomial-redos');
    // The "update available" line still appears after, so the user
    // sees the upgrade target alongside the warning.
    expect(lines.some((l) => l.includes('Update available: 4.1.2'))).toBe(true);
  });

  it('requires a FRESH lookup before declaring no upgrade target (codex round 35)', () => {
    // Codex round 35 caught that `latestVersion === currentVersion`
    // is only a confirmed "no target yet" state if the equality
    // came from a fresh registry lookup. Cached/stale data could be
    // wrong — npm may have published a replacement since the last
    // successful check. When the data isn't fresh, even matching
    // versions should fall through to the "target unknown — try
    // memesh update" branch so the security-advisory remediation
    // stays actionable.
    const cachedLines = formatUpdateCheckStatus({
      currentVersion: '4.1.2',
      latestVersion: '4.1.2',
      checkedAt: '2026-05-06T00:00:00.000Z',
      lastAttemptAt: '2026-05-06T00:00:00.000Z',
      lastSuccessfulCheckAt: '2026-05-05T00:00:00.000Z',
      lastError: null,
      updateAvailable: false,
      checkSucceeded: true,
      source: 'cache',
      freshness: 'cached',
      currentVersionDeprecated: true,
      deprecationMessage: 'Security: please upgrade as soon as a fix ships.',
    });
    expect(cachedLines.some((l) => l.includes('no upgrade target yet'))).toBe(false);
    expect(
      cachedLines.some((l) => /upgrade target unknown.*memesh update/i.test(l))
    ).toBe(true);
  });

  it('does not claim "no upgrade target" when target is merely unknown (codex round 34)', () => {
    // Round 31 started preserving the deprecation flag even when the
    // version lookup failed — so `latestVersion: null` no longer
    // means "no replacement on npm". It means we don't know yet.
    // Round 34 caught that the CLI was still printing
    // "Update check: deprecated, no upgrade target yet" in this
    // case, telling the user there's nothing to install when in fact
    // a fix may already be on the registry. The CLI must distinguish
    // CONFIRMED no-target (latestVersion === currentVersion) from
    // UNKNOWN (latestVersion === null) and direct the unknown case
    // at `memesh update`, which resolves @latest at install time.
    const lines = formatUpdateCheckStatus({
      currentVersion: '4.1.1',
      latestVersion: null,
      checkedAt: '2026-05-06T00:00:00.000Z',
      lastAttemptAt: '2026-05-06T00:00:00.000Z',
      lastSuccessfulCheckAt: null,
      lastError: 'version lookup timed out',
      updateAvailable: false,
      checkSucceeded: false,
      source: 'fresh',
      freshness: 'unavailable',
      currentVersionDeprecated: true,
      deprecationMessage: 'Security: HIGH polynomial-redos. Upgrade to 4.1.2+.',
    });
    expect(lines.some((l) => l.includes('no upgrade target yet'))).toBe(false);
    expect(
      lines.some((l) => /upgrade target unknown.*memesh update/i.test(l))
    ).toBe(true);
  });

  it('does not call a partial-deprecation-failure install "up to date" (codex round 28)', () => {
    // The version lookup succeeded (`checkSucceeded: true`) but the
    // deprecation sub-call timed out (`lastError` populated). We
    // genuinely don't know whether this version was flagged for
    // security disclosure. Showing "Update check: up to date" right
    // before "Last update check partial: ..." is a false-green that
    // hides a security-relevant unknown. The new branch outputs an
    // explicit "partial — deprecation status unknown" line.
    const lines = formatUpdateCheckStatus({
      currentVersion: '4.1.2',
      latestVersion: '4.1.2',
      checkedAt: '2026-05-06T00:00:00.000Z',
      lastAttemptAt: '2026-05-06T00:00:00.000Z',
      lastSuccessfulCheckAt: '2026-05-06T00:00:00.000Z',
      lastError: 'deprecation lookup failed (status unknown)',
      updateAvailable: false,
      checkSucceeded: true,
      source: 'fresh',
      freshness: 'fresh',
      currentVersionDeprecated: false,
      deprecationMessage: null,
    });
    expect(lines.some((l) => l.includes('up to date'))).toBe(false);
    expect(
      lines.some((l) => l.includes('partial — deprecation status unknown'))
    ).toBe(true);
  });

  it('does not call a deprecated install "up to date" when no upgrade target exists yet', () => {
    // Codex round 26 caught this: if the installed version is
    // flagged deprecated but `latestVersion` equals the installed
    // version (e.g. registry hasn't shipped the replacement yet, or
    // we just published the deprecate flag for the very latest), the
    // CLI used to print "Update check: up to date" right after the
    // DEPRECATED warning — directly contradicting itself. The new
    // branch reports "deprecated, no upgrade target yet" so the two
    // lines stay consistent.
    const lines = formatUpdateCheckStatus({
      currentVersion: '4.1.2',
      latestVersion: '4.1.2',
      checkedAt: '2026-05-06T00:00:00.000Z',
      lastAttemptAt: '2026-05-06T00:00:00.000Z',
      lastSuccessfulCheckAt: '2026-05-06T00:00:00.000Z',
      lastError: null,
      updateAvailable: false,
      checkSucceeded: true,
      source: 'fresh',
      freshness: 'fresh',
      currentVersionDeprecated: true,
      deprecationMessage: 'Security: please upgrade as soon as a fix ships.',
    });
    expect(lines[0]).toContain('DEPRECATED');
    expect(lines.some((l) => l.includes('up to date'))).toBe(false);
    expect(
      lines.some((l) => l.includes('deprecated, no upgrade target yet'))
    ).toBe(true);
  });

  it('preserves a fresh deprecation flag when only the latest-version lookup fails (codex round 31)', async () => {
    // Codex round 31: when `npm show ... version` failed but
    // `npm view ... deprecated` succeeded with a real maintainer
    // flag, the prior Promise.all flow rejected immediately and the
    // catch path wrote currentVersionDeprecation: null, throwing the
    // security advisory on the floor. The fix lets each Promise
    // resolve independently so a fresh deprecation result survives
    // a version-only network failure.
    const result = await checkForUpdate('4.1.1', {
      execFileImpl: partialFailLatestOnly(
        'Security: HIGH polynomial-redos in bearer-auth header parser. Upgrade to 4.1.2+.',
      ),
      updateCheckPath,
      now: new Date('2026-05-06T00:00:00.000Z'),
    });
    expect(result.checkSucceeded).toBe(false);
    expect(result.lastError).toMatch(/version lookup timed out/i);
    expect(result.currentVersionDeprecated).toBe(true);
    expect(result.deprecationMessage).toContain('polynomial-redos');

    // Round-trip: the cache must persist the deprecation flag so
    // the next session-start banner / doctor / dashboard see it.
    const reread = getLastUpdateCheck('4.1.1', { updateCheckPath });
    expect(reread?.currentVersionDeprecated).toBe(true);
    expect(reread?.deprecationMessage).toContain('polynomial-redos');
  });

  it('marks the cache as partial-failure when deprecation lookup fails on first run (no prior to inherit)', async () => {
    // Codex review caught this: when the main `npm show` lookup
    // succeeded but the deprecation `npm view` lookup failed AND no
    // prior cache existed for this version, the previous logic
    // wrote `currentVersionDeprecation: null` plus `checkSucceeded:
    // true` — turning a network-blocked deprecation lookup into a
    // confirmed-healthy report. status / doctor / session-start all
    // showed green even though npm never answered the deprecation
    // query. Now `checkSucceeded` is false and `lastError` carries
    // the partial-failure reason so downstream surfaces can warn.
    const result = await checkForUpdate('4.1.1', {
      execFileImpl: partialFailDeprecationOnly('4.1.2'),
      updateCheckPath,
      now: new Date('2026-05-06T10:00:00.000Z'),
    });
    // checkSucceeded stays true so `memesh update` can still act on
    // the latest version — but lastError is populated so the
    // operator sees that the deprecation lookup didn't answer.
    expect(result.checkSucceeded).toBe(true);
    expect(result.lastError).toMatch(/deprecation lookup failed/i);
    expect(result.latestVersion).toBe('4.1.2');
    // We still have no deprecation flag (because the lookup failed
    // and there's nothing to inherit), but the ambient lastError
    // signals to the operator that the status is unknown.
    expect(result.currentVersionDeprecated).toBe(false);
    expect(result.deprecationMessage).toBeNull();
  });

  it('preserves a cached deprecation flag when only the deprecation lookup fails (P1.2)', async () => {
    // Codex review (2026-05-06) caught this: the deprecation Promise
    // used to resolve to null on failure, and the success branch wrote
    // that null back to the cache. A transient deprecation-only
    // network hiccup silently cleared the security warning. Now
    // the success branch preserves the previously-cached deprecation
    // when it was for the same installed version.
    //
    // Step 1: seed the cache with a known deprecation for 4.1.1.
    await checkForUpdate('4.1.1', {
      execFileImpl: succeedWith('4.1.2', {
        deprecated: 'Security: HIGH polynomial-redos. Upgrade to 4.1.2+.',
      }),
      updateCheckPath,
      now: new Date('2026-05-06T00:00:00.000Z'),
    });

    // Step 2: re-check, but the deprecation lookup fails (timeout/
    // network hiccup) while the version lookup succeeds.
    const followup = await checkForUpdate('4.1.1', {
      execFileImpl: partialFailDeprecationOnly('4.1.2'),
      updateCheckPath,
      now: new Date('2026-05-06T01:00:00.000Z'),
    });
    expect(followup.checkSucceeded).toBe(true);
    expect(followup.currentVersionDeprecated).toBe(true);
    expect(followup.deprecationMessage).toContain('polynomial-redos');

    // And the cache must persist the flag for the *next* session.
    const cached = getLastUpdateCheck('4.1.1', { updateCheckPath });
    expect(cached?.currentVersionDeprecated).toBe(true);
    expect(cached?.deprecationMessage).toContain('polynomial-redos');
  });

  it('drops a stale deprecation flag when the installed version no longer matches', () => {
    fs.writeFileSync(updateCheckPath, JSON.stringify({
      currentVersion: '4.1.1',
      latestVersion: '4.1.2',
      lastAttemptAt: '2026-05-06T00:00:00.000Z',
      lastSuccessfulCheckAt: '2026-05-06T00:00:00.000Z',
      lastError: null,
      checkSucceeded: true,
      currentVersionDeprecation: 'Security: HIGH polynomial-redos. Upgrade to 4.1.2+.',
    }));

    // User upgraded out-of-band to 4.1.2; the cache still has the
    // 4.1.1 deprecation message but we must NOT misattribute it.
    const upgraded = getLastUpdateCheck('4.1.2', {
      updateCheckPath,
      now: new Date('2026-05-06T01:00:00.000Z'),
    });
    expect(upgraded?.currentVersionDeprecated).toBe(false);
    expect(upgraded?.deprecationMessage).toBeNull();
  });

  it('prunes old update-check.<version>.json files, keeping only the most recent ones', async () => {
    // D9: nothing reads a file keyed by a version other than the currently
    // installed one — scripts/hooks/_shared.js's readUpdateCheckCache()
    // builds the identical path from the same installedVersion argument —
    // so old per-version files just accumulated forever. This exercises the
    // REAL per-version path (getUpdateCheckPath()'s memeshDir() branch), not
    // the `updateCheckPath` override every other test in this file uses:
    // that override names a bare `update-check.json` with no version
    // segment and bypasses the versioned scheme (and pruning) entirely.
    const memeshDir = path.join(testDir, '.memesh-prune');
    fs.mkdirSync(memeshDir, { recursive: true });
    const previousMemeshDir = process.env.MEMESH_DIR;
    process.env.MEMESH_DIR = memeshDir;

    try {
      // Seed more stale per-version files than the retention cap, each with
      // a distinct mtime so "most recently written" is unambiguous.
      const staleVersions = ['4.2.3', '4.3.0', '4.4.0', '4.5.0', '4.5.1', '4.6.0', '4.6.1'];
      const baseTimeMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
      staleVersions.forEach((version, i) => {
        const filePath = path.join(memeshDir, `update-check.${version}.json`);
        fs.writeFileSync(filePath, JSON.stringify({ currentVersion: version }));
        const mtime = new Date(baseTimeMs + i * 1000);
        fs.utimesSync(filePath, mtime, mtime);
      });
      expect(fs.readdirSync(memeshDir).filter((n) => n.startsWith('update-check.')).length)
        .toBe(staleVersions.length);

      await checkForUpdate('4.7.0', { execFileImpl: succeedWith('4.7.0') });

      const survivors = fs.readdirSync(memeshDir).filter((n) => n.startsWith('update-check.'));
      expect(survivors.length).toBe(MAX_UPDATE_CHECK_FILES);
      // The file just written is always among the survivors — its mtime is
      // now the newest.
      expect(survivors).toContain('update-check.4.7.0.json');
      // Retention kept the most recently modified stale files, not an
      // arbitrary subset: with MAX_UPDATE_CHECK_FILES=5, the write leaves
      // room for the 4 newest stale mtimes (4.6.1, 4.6.0, 4.5.1, 4.5.0)
      // alongside the just-written 4.7.0 file; the 3 oldest (4.2.3, 4.3.0,
      // 4.4.0) must be gone.
      expect(survivors.sort()).toEqual([
        'update-check.4.5.0.json',
        'update-check.4.5.1.json',
        'update-check.4.6.0.json',
        'update-check.4.6.1.json',
        'update-check.4.7.0.json',
      ]);
    } finally {
      if (previousMemeshDir === undefined) delete process.env.MEMESH_DIR;
      else process.env.MEMESH_DIR = previousMemeshDir;
    }
  });
});

// `memesh status` printed "Update check: up to date (fresh; latest 4.9.4)" on
// an installed 4.10.2 — a trial build on the `next` tag, NEWER than npm's
// `latest` — while `memesh doctor` said "Running pre-release version (4.10.2),
// npm latest is 4.9.4". "Up to date" was true of nothing: the install is ahead
// of the registry, and the updater's target (`@latest`) would be a downgrade.
describe('an installed version NEWER than the registry latest', () => {
  const fixture = (currentVersion: string, latestVersion: string | null, overrides: Partial<UpdateCheck> = {}): UpdateCheck => ({
    currentVersion,
    latestVersion,
    checkedAt: '2026-09-22T10:00:00.000Z',
    lastAttemptAt: '2026-09-22T10:00:00.000Z',
    lastSuccessfulCheckAt: '2026-09-22T10:00:00.000Z',
    lastError: null,
    updateAvailable: false,
    checkSucceeded: true,
    source: 'fresh',
    freshness: 'fresh',
    currentVersionDeprecated: false,
    deprecationMessage: null,
    ...overrides,
  });

  it('status says it is running a pre-release version — not "up to date", not an update', () => {
    const lines = formatUpdateCheckStatus(fixture('4.10.2', '4.9.4'));
    expect(lines).toEqual(['Update check: running pre-release version (4.10.2), npm latest is 4.9.4 (fresh)']);
    expect(lines.join('\n')).not.toContain('up to date');
    expect(lines.join('\n')).not.toContain('Update available');
  });

  it('an EQUAL version is still "up to date", and an OLDER one still reads as an update (anti-vacuity)', () => {
    expect(formatUpdateCheckStatus(fixture('4.10.2', '4.10.2')))
      .toEqual(['Update check: up to date (fresh; latest 4.10.2)']);
    expect(formatUpdateCheckStatus(fixture('4.9.4', '4.10.2', { updateAvailable: true })))
      .toEqual(['🔄 Update available: 4.10.2 (fresh; run: memesh update)']);
  });

  it('does not call an unparseable registry answer up to date', () => {
    expect(formatUpdateCheckStatus(fixture('4.10.2', 'latest')))
      .toEqual(['Update check: could not compare (latest reported as "latest")']);
  });

  it.each([
    // [installed, registry latest, ahead?]
    ['4.10.2', '4.9.4', true],      // the reported case
    ['4.10.2', '4.9.10', true],     // a string compare would call 4.9.10 newer than 4.10.2
    ['4.11.0-rc.1', '4.10.2', true],
    ['4.10.2', '4.10.2', false],
    ['4.10.2+build.7', '4.10.2', false], // build metadata has no precedence
    ['4.9.4', '4.10.2', false],
    ['4.10.2-rc.1', '4.10.2', false],    // a pre-release is BEHIND its release
    ['4.10.2', 'not-a-version', false],  // an unreadable registry answer proves nothing
    ['not-a-version', '4.9.4', false],
    ['4.10.2', null, false],
  ] as const)('isAheadOfLatest(%s installed, %s latest) is %s', (installed, latest, expected) => {
    expect(isAheadOfLatest(fixture(installed, latest))).toBe(expected);
  });

  it('a check that could not run is not "ahead"', () => {
    expect(isAheadOfLatest(null)).toBe(false);
  });

  // `memesh status` withholds its `Update path:` on exactly this test, so it
  // must be true only where the "running pre-release version" line is the one
  // that is printed: anything that outranks that line in the status chain (a
  // deprecation, an unavailable check, an available update, a partly failed
  // check) keeps the update path.
  it.each([
    ['a clean record that is ahead of latest', {}, true],
    ['a deprecated install', { currentVersionDeprecated: true, deprecationMessage: 'security advisory: upgrade now' }, false],
    ['a partly failed check (the version answered, the deprecation lookup did not)', { lastError: 'deprecation lookup failed' }, false],
    ['a check that could not run', { freshness: 'unavailable', checkSucceeded: false, lastError: 'offline' }, false],
    ['a record that claims an update is available', { updateAvailable: true }, false],
  ] as const)('showsPreReleaseNotice: %s', (_what, overrides, expected) => {
    const record = fixture('4.10.2', '4.9.4', overrides);
    expect(showsPreReleaseNotice(record)).toBe(expected);
    // and the status line agrees, whichever way it goes
    expect(formatUpdateCheckStatus(record).join('\n').includes('running pre-release version')).toBe(expected);
  });

  it('showsPreReleaseNotice is false for an install that is current, behind, or unchecked', () => {
    expect(showsPreReleaseNotice(fixture('4.10.2', '4.10.2'))).toBe(false);
    expect(showsPreReleaseNotice(fixture('4.9.4', '4.10.2', { updateAvailable: true }))).toBe(false);
    expect(showsPreReleaseNotice(fixture('4.10.2', null))).toBe(false);
    expect(showsPreReleaseNotice(null)).toBe(false);
  });

  it('on a real cache record, "update available" and "ahead of latest" are one three-way answer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-ahead-'));
    try {
      for (const [installed, latest, expected] of [
        ['4.10.2', '4.9.4', { updateAvailable: false, ahead: true }],
        ['4.9.4', '4.10.2', { updateAvailable: true, ahead: false }],
        ['4.10.2', '4.10.2', { updateAvailable: false, ahead: false }],
      ] as const) {
        const file = path.join(dir, `${installed}-${latest}.json`);
        fs.writeFileSync(file, JSON.stringify({
          currentVersion: installed, latestVersion: latest, checkSucceeded: true, lastError: null,
          lastAttemptAt: '2026-09-22T10:00:00.000Z', lastSuccessfulCheckAt: '2026-09-22T10:00:00.000Z',
        }));
        const read = getLastUpdateCheck(installed, { updateCheckPath: file, now: new Date('2026-09-22T10:30:00.000Z') })!;
        expect({ updateAvailable: read.updateAvailable, ahead: isAheadOfLatest(read) }, `${installed} vs ${latest}`).toEqual(expected);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
