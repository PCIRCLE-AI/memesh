/**
 * Pins the command that closes the window `published-version.mjs` shouts about.
 *
 * Between merging a release PR and cutting the tag, `main` declares a version
 * nobody can install. `checkMainDeclaresPublishedVersion` makes that state
 * loud; it cannot make it short. `scripts/finish-release.mjs` makes it short,
 * and the only way to pin its happy path without cutting a real release is to
 * hand the decision its inputs — the same split, and the same reason, as
 * `tests/main-declares-published-version.test.ts`.
 *
 * Every refusal is asserted individually, because a precondition set that can
 * only pass is the defect this repository keeps finding. The unknown-input
 * cases matter most: `null` means "could not read it", and reading that as
 * "nothing was wrong" is how a shallow clone would talk this into re-cutting a
 * release that already shipped.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import { execFileSync, spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  checkReleasePreconditions,
  extractChangelogSection,
  shippedPathsFromPackageJson,
  findUsableLiveJourneyReceipt,
  LIVE_JOURNEY_RECEIPT_PATHS,
} from '../scripts/lib/release-preconditions.mjs';
import {
  CORE_JOURNEY_IDS,
  LIVE_JOURNEY_SCHEMA_VERSION,
  REQUIRED_LIVE_JOURNEY_STEPS,
  REQUIRED_REGISTRATION_EVIDENCE,
} from '../scripts/lib/live-journey-contract.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEAD = 'a'.repeat(40);

function liveReport(host: 'codex' | 'claude') {
  return {
    schema_version: LIVE_JOURNEY_SCHEMA_VERSION,
    revision: HEAD,
    dirty: false,
    dist_stale: false,
    verdict: 'PASS',
    host,
    mode: null,
    started_at: new Date(Date.now() - 1_000).toISOString(),
    finished_at: new Date().toISOString(),
    registration_evidence: REQUIRED_REGISTRATION_EVIDENCE[host],
    core_journeys: CORE_JOURNEY_IDS.map(id => ({
      id,
      status: 'PASS',
      boundary: id === 'packed-upgrade' ? 'packed-consumer' : 'isolated-process',
      success: { observed: true },
      failure: { observed: true },
      effect_readback: { observed: true },
      cleanup: { status: 'PASS', removed: true },
    })),
    outer_cleanup: { status: 'PASS', removed: true, leftovers: 0 },
    steps: REQUIRED_LIVE_JOURNEY_STEPS[host].map(name => ({ name, status: 'PASS' })),
  };
}

/** A `qa:live-journey` candidate list with usable PASS receipts for both hosts. */
function readyLiveJourney() {
  return [
    {
      host: 'codex',
      path: '.qa/codex-report.json',
      report: liveReport('codex'),
      readError: null,
    },
    { host: 'claude', path: '.qa/claude-report.json', report: liveReport('claude'), readError: null },
  ];
}

/** A state where cutting 4.7.0 is exactly the right thing to do. */
function ready(overrides: Record<string, unknown> = {}) {
  return {
    branch: 'main',
    isClean: true,
    headSha: HEAD,
    remoteHeadSha: HEAD,
    pkgVersion: '4.7.0',
    localTags: ['v4.6.0', 'v4.6.1'],
    remoteTags: ['v4.6.0', 'v4.6.1'],
    repoSlug: 'PCIRCLE-AI/memesh',
    notes: '### Added\n\n- something',
    shippedFilesChangedSinceBump: [],
    qaPreReleaseStatus: 0,
    liveJourneyCandidates: readyLiveJourney(),
    ...overrides,
  };
}

describe('release preconditions', () => {
  it('passes when the release is genuinely ready to cut', () => {
    const r = checkReleasePreconditions(ready());
    expect(r.blockers).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('refuses a core journey receipt bound to the wrong execution boundary', () => {
    const reports = readyLiveJourney();
    reports[0].report.core_journeys[0].boundary = 'fixture';
    const r = checkReleasePreconditions(ready({ liveJourneyCandidates: reports }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('wrong exercised boundary');
  });

  it.each([
    ['missing', undefined],
    ['failed', { status: 'FAIL', removed: false, reason: 'retained by --keep' }],
  ])('refuses %s outer cleanup evidence', (_label, outerCleanup) => {
    const reports = readyLiveJourney();
    (reports[0].report as any).outer_cleanup = outerCleanup;
    const r = checkReleasePreconditions(ready({ liveJourneyCandidates: reports }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('outer_cleanup does not prove');
  });

  it.each([undefined, false, 'true'])('refuses core cleanup without proven removal (%s)', removed => {
    const reports = readyLiveJourney();
    (reports[0].report.core_journeys[0].cleanup as Record<string, unknown>).removed = removed;
    const r = checkReleasePreconditions(ready({ liveJourneyCandidates: reports }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('successful cleanup receipt');
  });

  it('refuses off main', () => {
    const r = checkReleasePreconditions(ready({ branch: 'chore/release-4.7.0' }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('not on main');
  });

  it('refuses when the branch cannot be discovered', () => {
    expect(checkReleasePreconditions(ready({ branch: null })).ok).toBe(false);
  });

  describe('files that moved after the version bump', () => {
    const code = ['dist/storage/graph-repairs.js', 'hooks/hooks.json', 'package.json'];

    it('documentation only: not a blocker, listed as a note', () => {
      const r = checkReleasePreconditions(ready({
        shippedFilesChangedSinceBump: ['docs/platforms/agent-messaging.md', 'README.md', 'LICENSE', 'llms-install.md'],
      }));
      expect(r.blockers).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.notices.join('\n')).toContain('docs/platforms/agent-messaging.md');
    });

    it('AGENTS.md and skills/ change agent behaviour, so they are not documentation', () => {
      for (const f of ['AGENTS.md', 'skills/memesh/SKILL.md', 'docs-extra/x.md', 'sub/README.md', 'README.mjs', 'LICENSE.txt', 'docs/../skills/x', 'README.md/x']) {
        const r = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: [f] }));
        expect(r.ok, f).toBe(false);
      }
    });

    it('code without the flag: blocked, names the files and both ways forward, never says to bump', () => {
      const r = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: code }));
      const text = r.blockers.join('\n');
      expect(r.ok).toBe(false);
      expect(text).toContain('after package.json was bumped to 4.7.0');
      expect(text).toContain('dist/storage/graph-repairs.js');
      expect(text).toContain('--accept-moved-after-bump');
      expect(text).toContain('next version');
      expect(text).not.toMatch(/bump to the next/i);
    });

    it('code with the flag: allowed, warns and names the recovery', () => {
      const r = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: code, acceptMovedAfterBump: true }));
      expect(r.blockers).toEqual([]);
      expect(r.ok).toBe(true);
      const text = r.notices.join('\n');
      expect(text).toContain('WARNING');
      expect(text).toContain('dist/storage/graph-repairs.js');
      expect(text).toContain('plugin-cache warning');
      expect(text).toContain('memesh upgrade-plugin');
      expect(text).toContain('codex plugin add memesh@pcircle-memesh');
      expect(text).not.toMatch(/bump to|new version|bump the/i);
    });

    it('docs plus code with the flag: the code is warned about, the docs are noted', () => {
      const r = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: ['docs/a.md', ...code], acceptMovedAfterBump: true }));
      expect(r.ok).toBe(true);
      expect(r.notices.join('\n')).toContain('docs/a.md');
      expect(r.notices.join('\n')).toContain('WARNING');
    });

    it('list could not be computed: blocked, and the flag does not override it', () => {
      for (const acceptMovedAfterBump of [false, true]) {
        const r = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: null, acceptMovedAfterBump }));
        expect(r.ok).toBe(false);
        expect(r.blockers.join('\n')).toContain('could not list the shipped files');
        expect(r.blockers.join('\n')).toContain('does not override this');
      }
    });

    it('a long list is cut to eight names plus the total', () => {
      const many = Array.from({ length: 10 }, (_, i) => `dist/f${i}.js`);
      const text = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: many })).blockers.join('\n');
      expect(text).toContain('dist/f7.js');
      expect(text).not.toContain('dist/f8.js');
      expect(text).toContain('… (10 files)');
    });
  });

  describe('the command line side of the flag', () => {
    const script = path.join(repoRoot, 'scripts/finish-release.mjs');
    const src = fs.readFileSync(script, 'utf8').split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    const runScript = (...args: string[]) => spawnSync('node', [script, ...args], { encoding: 'utf8' });

    it('--help lists the flag and a mistyped flag is refused', () => {
      const help = runScript('--help');
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('--accept-moved-after-bump');
      const typo = runScript('--accept-moved-after-bumps');
      expect(typo.status).toBe(1);
      expect(typo.stderr).toContain('unknown flag');
    });

    it('the real flag is understood by the parser (it reaches --help instead of "unknown flag")', () => {
      const r = runScript('--accept-moved-after-bump', '--help');
      expect(r.status).toBe(0);
    });

    it('the flag defaults to off, is set only by its own flag, and is handed to the gate', () => {
      expect(src).toMatch(/let acceptMovedAfterBump = false;/);
      expect(src).toMatch(/a === '--accept-moved-after-bump'\)\s*acceptMovedAfterBump = true;/);
      expect(src).toMatch(/checkReleasePreconditions\(\{[\s\S]*?\n\s+acceptMovedAfterBump,\n\}\);/);
    });

    it('a flag with a value is not the flag', () => {
      const r = runScript('--accept-moved-after-bump=false');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('unknown flag');
    });

    it('the flag does not waive any other blocker', () => {
      const code = ['dist/a.js'];
      for (const over of [{ isClean: false }, { branch: 'feature/x' }]) {
        const r = checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: code, acceptMovedAfterBump: true, ...over }));
        expect(r.ok, JSON.stringify(over)).toBe(false);
        expect(r.blockers.length).toBeGreaterThan(0);
      }
      expect(src).toMatch(/if \(!ok \|\| blockers\.length > 0\) \{\n\s+console\.error/);
    });

    it('an incomplete (shallow) history gives no file list, so the gate refuses', () => {
      expect(src).toMatch(/const isShallow = capture\('git', \['rev-parse', '--is-shallow-repository'\]\);/);
      expect(src).toMatch(/shippedFilesChangedSinceBump = isShallow === 'false' && bumpCommit && shippedPaths\n\s+\? captureLines\(/);
      const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-origin-'));
      const clone = path.join(os.tmpdir(), `memesh-shallow-${process.pid}-${Date.now()}`);
      const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim();
      try {
        git(origin, 'init', '-q');
        for (const n of ['one', 'two']) {
          fs.writeFileSync(path.join(origin, n), n);
          git(origin, 'add', n);
          git(origin, 'commit', '-q', '-m', n);
        }
        expect(git(origin, 'rev-parse', '--is-shallow-repository')).toBe('false');
        git(os.tmpdir(), 'clone', '-q', '--depth', '1', `file://${origin}`, clone);
        expect(git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');
        expect(checkReleasePreconditions(ready({ shippedFilesChangedSinceBump: null, acceptMovedAfterBump: true })).ok).toBe(false);
      } finally {
        fs.rmSync(origin, { recursive: true, force: true });
        fs.rmSync(clone, { recursive: true, force: true });
      }
    });

    it('the notices the gate returns are printed', () => {
      expect(src).toMatch(/\{ ok, blockers, notices \} = checkReleasePreconditions/);
      expect(src).toMatch(/for \(const n of notices\) console\.log\(/);
    });

    it('the post-bump diff lists both sides of a rename', () => {
      expect(src).toMatch(/\['diff', '--name-only', '--no-renames', `\$\{bumpCommit\}\.\.HEAD`/);
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-rename-'));
      const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo, encoding: 'utf8' }).trim();
      try {
        git('init', '-q');
        fs.mkdirSync(path.join(repo, 'skills'));
        fs.mkdirSync(path.join(repo, 'docs'));
        fs.writeFileSync(path.join(repo, 'skills/x'), 'the same body\n'.repeat(20));
        fs.writeFileSync(path.join(repo, 'package.json'), '{}\n');
        git('add', '.');
        git('commit', '-q', '-m', 'bump');
        const bump = git('rev-parse', 'HEAD');
        git('mv', 'skills/x', 'docs/y.md');
        git('commit', '-q', '-m', 'rename');
        const list = (...extra: string[]) => git('diff', '--name-only', ...extra, `${bump}..HEAD`, '--', 'docs', 'skills').split('\n').filter(Boolean);
        expect(list()).toEqual(['docs/y.md']);
        expect(list('--no-renames').sort()).toEqual(['docs/y.md', 'skills/x']);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  });

  it('refuses on a dirty tree', () => {
    const r = checkReleasePreconditions(ready({ isClean: false }));
    expect(r.blockers.join('\n')).toContain('uncommitted changes');
  });

  it('refuses when `git status` could not be read at all', () => {
    const r = checkReleasePreconditions(ready({ isClean: null }));
    expect(r.blockers.join('\n')).toContain('could not read');
  });

  it('refuses when local HEAD is not origin/main', () => {
    const r = checkReleasePreconditions(ready({ remoteHeadSha: 'b'.repeat(40) }));
    // A tag drags its commit to origin, so this is how unreviewed commits would
    // reach main without a PR.
    expect(r.blockers.join('\n')).toContain('origin/main');
  });

  it.each([
    ['local HEAD unreadable', { headSha: null }],
    ['origin/main unreadable', { remoteHeadSha: null }],
  ])('refuses when %s', (_label, override) => {
    expect(checkReleasePreconditions(ready(override)).ok).toBe(false);
  });

  it('refuses a version it cannot turn into a tag', () => {
    const r = checkReleasePreconditions(ready({ pkgVersion: '4.7' }));
    expect(r.ok).toBe(false);
  });

  it('refuses a prerelease version rather than mis-publishing it', () => {
    // Trials promote one final X.Y.Z artifact from next to latest; the
    // prerelease channel flag does not allow suffixed package versions.
    expect(checkReleasePreconditions(ready({ pkgVersion: '4.7.0-rc.1' })).ok).toBe(false);
  });

  it.each([
    ['the checkout', 'localTags'],
    ['origin', 'remoteTags'],
  ])('refuses when the tag already exists in %s', (where, key) => {
    const r = checkReleasePreconditions(ready({ [key]: ['v4.6.1', 'v4.7.0'] }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain(`v4.7.0 already exists in ${where}`);
  });

  it.each([
    ['localTags', []],
    ['localTags', null],
    ['remoteTags', []],
    ['remoteTags', null],
  ])('refuses rather than passes when %s is %s', (key, value) => {
    // A shallow clone reports no tags. "Found no clash among zero tags" must
    // never read as "the tag is free".
    const r = checkReleasePreconditions(ready({ [key]: value }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('could not be');
  });

  it('refuses before creating anything when gh cannot name the repo', () => {
    // Discovering a broken `gh` after the tag exists is the half-finished
    // release the command exists to make impossible.
    const r = checkReleasePreconditions(ready({ repoSlug: null }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('gh auth status');
  });

  it.each([[null], [''], ['   \n  ']])('refuses with no release notes (%j)', notes => {
    const r = checkReleasePreconditions(ready({ notes }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('CHANGELOG.md');
  });

  it('reports every reason at once, not just the first', () => {
    const r = checkReleasePreconditions(ready({ branch: 'topic', isClean: false, notes: null }));
    expect(r.blockers.length).toBeGreaterThanOrEqual(3);
  });

  // G4: real-credential gates. `qa:pre-release` is run fresh by
  // finish-release.mjs and its EXIT CODE gates; `qa:live-journey` cannot run
  // unattended, so a recorded receipt gates instead — see
  // `findUsableLiveJourneyReceipt` below for what makes one usable.
  it('refuses when `npm run qa:pre-release` did not pass', () => {
    const r = checkReleasePreconditions(ready({ qaPreReleaseStatus: 1 }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('qa:pre-release');
  });

  it('refuses when `npm run qa:pre-release` could not even run', () => {
    const r = checkReleasePreconditions(ready({ qaPreReleaseStatus: null }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('could not run it at all');
  });

  it('refuses when no qa:live-journey receipt is usable', () => {
    const r = checkReleasePreconditions(ready({ liveJourneyCandidates: [] }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('qa:live-journey');
  });

  it('refuses a Claude-only receipt because Codex and Claude are separate release claims', () => {
    const claudeOnly = [
      { host: 'codex', path: '.qa/codex-report.json', report: null, readError: 'not found' },
      {
        host: 'claude',
        path: '.qa/claude-report.json',
        report: liveReport('claude'),
        readError: null,
      },
    ];
    const r = checkReleasePreconditions(ready({ liveJourneyCandidates: claudeOnly }));
    expect(r.ok).toBe(false);
    expect(r.blockers.join('\n')).toContain('no usable codex');
  });
});

describe('findUsableLiveJourneyReceipt', () => {
  const pass = liveReport('codex');

  it('refuses a host receipt that omits a core product journey', () => {
    const incomplete = {
      ...pass,
      core_journeys: pass.core_journeys.slice(0, -1),
    };
    const result = findUsableLiveJourneyReceipt([
      { host: 'codex', path: '.qa/codex-report.json', report: incomplete, readError: null },
    ], HEAD, 'codex');
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toContain('packed-upgrade');
  });

  it('refuses a core journey without success, failure, effect, and cleanup receipts', () => {
    const malformed = structuredClone(pass);
    malformed.core_journeys[0].failure = null as never;
    const result = findUsableLiveJourneyReceipt([
      { host: 'codex', path: '.qa/codex-report.json', report: malformed, readError: null },
    ], HEAD, 'codex');
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toContain('memory-round-trip');
  });

  it('accepts a PASS receipt for the exact HEAD revision', () => {
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: pass, readError: null }], HEAD);
    expect(r.ok).toBe(true);
    expect(r.usable?.host).toBe('codex');
  });

  it('refuses a receipt for a different revision', () => {
    const stale = { ...pass, revision: 'b'.repeat(40) };
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: stale, readError: null }], HEAD);
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('does not match HEAD');
  });

  it('refuses a FAIL verdict', () => {
    const failed = { ...pass, verdict: 'FAIL' };
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: failed, readError: null }], HEAD);
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('not PASS');
  });

  it('refuses a receipt recorded against a dirty working tree', () => {
    const dirty = { ...pass, dirty: true };
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: dirty, readError: null }], HEAD);
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('dirty');
  });

  it('refuses a missing file rather than treating absence as pass', () => {
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: null, readError: 'not found' }], HEAD);
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('not found');
  });

  it('refuses an unreadable file distinctly from a missing one', () => {
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: null, readError: 'Unexpected token' }], HEAD);
    expect(r.reasons.join('\n')).toContain('unreadable — Unexpected token');
  });

  it('refuses a report of the wrong shape', () => {
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: { foo: 'bar' }, readError: null }], HEAD);
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain(`not a ${LIVE_JOURNEY_SCHEMA_VERSION} report`);
  });

  it('falls through to the second candidate when the first is unusable', () => {
    const r = findUsableLiveJourneyReceipt(
      [
        { host: 'codex', path: '.qa/codex-report.json', report: null, readError: 'not found' },
        { host: 'claude', path: '.qa/claude-report.json', report: liveReport('claude'), readError: null },
      ],
      HEAD,
    );
    expect(r.ok).toBe(true);
    expect(r.usable?.host).toBe('claude');
  });

  it('refuses a report whose declared host does not match its candidate slot', () => {
    const report = liveReport('claude');
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('does not match the required host');
  });

  it('refuses the fake automatic-registration mode as a real-host receipt', () => {
    const report = { ...pass, host: null, mode: 'codex-session-auto-registration' };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
  });

  it('refuses harness-injected Codex registration as proof that the plugin loader ran', () => {
    const report = {
      ...pass,
      registration_evidence: {
        source: 'harness_injected_session_start',
        plugin_loader_verified: false,
      },
    };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('codex_plugin_session_start');
  });

  it('refuses Claude registration without the operator attestation record', () => {
    const report = {
      ...liveReport('claude'),
      registration_evidence: {
        source: 'claude_plugin_session_start',
        operator_attestation_recorded: false,
      },
    };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'claude', path: '.qa/claude-report.json', report, readError: null }],
      HEAD,
      'claude',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('operator_attestation_recorded');
  });

  it.each([[true], [null]])('refuses dist_stale=%j', dist_stale => {
    const report = { ...pass, dist_stale };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('dist_stale is not false');
  });

  it('refuses a report with no lifecycle steps', () => {
    const report = { ...pass, steps: [] };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('missing or out-of-order required steps');
  });

  it('refuses a report older than 24 hours', () => {
    const report = {
      ...pass,
      started_at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
      finished_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('older than 24 hours');
  });

  it('refuses required lifecycle steps that are out of order', () => {
    const reversed = [...pass.steps].reverse();
    const report = { ...pass, steps: reversed };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('out-of-order');
  });

  it('refuses a report missing the model-visible success path', () => {
    const report = {
      ...pass,
      steps: pass.steps.filter(step => step.name !== 'Codex model-visible full body read and reply in the original native thread'),
    };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('model-visible full body');
  });

  it('refuses a report missing the stopped-session failure path', () => {
    const report = {
      ...pass,
      steps: pass.steps.filter(step => step.name !== 'offline known recipient queued without delivery and received after resume'),
    };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/codex-report.json', report, readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('offline known recipient');
  });

  it('does not promote a prompt-driven question/reply pair into full native release acceptance', () => {
    const report = { ...pass, mode: 'conversation-pair' };
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'codex', path: '.qa/pair-report.json', report, readError: null }], HEAD, 'codex',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join('\n')).toContain('not a real-host journey');
  });

  it('requires the requested host instead of accepting the other host', () => {
    const r = findUsableLiveJourneyReceipt(
      [{ host: 'claude', path: '.qa/claude-report.json', report: liveReport('claude'), readError: null }],
      HEAD,
      'codex',
    );
    expect(r.ok).toBe(false);
  });

  it('refuses with no candidates rather than vacuously passing', () => {
    expect(findUsableLiveJourneyReceipt([], HEAD).ok).toBe(false);
  });

  it('refuses when headSha itself is unknown, rather than matching against null', () => {
    const r = findUsableLiveJourneyReceipt([{ host: 'codex', path: '.qa/codex-report.json', report: pass, readError: null }], null);
    expect(r.ok).toBe(false);
  });

  it('LIVE_JOURNEY_RECEIPT_PATHS names both hosts under the gitignored .qa/ directory', () => {
    const hosts = LIVE_JOURNEY_RECEIPT_PATHS.map((c: { host: string }) => c.host).sort();
    expect(hosts).toEqual(['claude', 'codex']);
    for (const c of LIVE_JOURNEY_RECEIPT_PATHS) {
      expect((c as { relativePath: string }).relativePath.startsWith('.qa/')).toBe(true);
    }
  });
});

describe('release notes come from the CHANGELOG section', () => {
  const doc = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '## [4.7.0] — 2026-09-01',
    '',
    '### Added',
    '',
    '- a thing',
    '',
    '## [4.6.1] — 2026-08-23',
    '',
    '- an older thing',
    '',
  ].join('\n');

  it('extracts the section body and stops at the next heading', () => {
    const body = extractChangelogSection(doc, '4.7.0');
    expect(body).toContain('- a thing');
    expect(body).not.toContain('older thing');
    expect(body).not.toContain('## [4.6.1]');
  });

  it('returns null when the version has no section', () => {
    expect(extractChangelogSection(doc, '4.8.0')).toBeNull();
  });

  it('returns null for a header with an empty body', () => {
    // The shape a release gets when `[Unreleased]` was renamed and the entries
    // were never written. Publishing an empty release body is not better than
    // refusing.
    expect(extractChangelogSection(doc, 'Unreleased')).toBeNull();
  });

  it('reads the real CHANGELOG for the version this repo declares', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
    expect(extractChangelogSection(changelog, pkg.version)).toBeTruthy();
  });
});

describe('finish-release cuts the release in one call', () => {
  // Structural, and deliberately so: the happy path creates a public GitHub
  // release and publishes to npm, so it cannot be exercised by a test. The
  // regression to guard is not "the output changed" — it is someone splitting
  // this back into `git tag` + `git push origin <tag>` + `gh release create`,
  // whose middle leaves a pushed tag with NO release: publish-npm.yml never
  // fires, and `verify:release` now sees the tag and reports ok. Main would
  // look released while npm did not have it, with no gate left looking.
  const src = fs.readFileSync(path.join(repoRoot, 'scripts/finish-release.mjs'), 'utf8');
  const code = src
    .split('\n')
    .filter(l => !l.trim().startsWith('//'))
    .join('\n');

  it('creates the tag through `gh release create --target`', () => {
    expect(code).toMatch(/'release',\s*'create'/);
    expect(code).toMatch(/'--target'/);
  });

  it('keeps trial selection, registry polling, and publisher tags aligned', () => {
    expect(code).toContain('let prerelease = false;');
    expect(code).toContain("const distTag = prerelease ? 'next' : 'latest';");
    expect(code).toContain("...(prerelease ? ['--prerelease'] : [])");
    // #359 round 4: the poll, the `latest` read, the decision, the printing
    // and the exit code all moved into `runPostPublishFlow`
    // (scripts/lib/publish-flow.mjs) — this pins the DELEGATION; the
    // mechanics are behaviour-tested with fakes in tests/publish-flow.test.ts.
    expect(code).toContain("from './lib/publish-flow.mjs'");
    expect(code).toContain('runPostPublishFlow(');
    const publisher = fs.readFileSync(path.join(repoRoot, '.github/workflows/publish-npm.yml'), 'utf8');
    expect(publisher).toContain('npm publish --access public --provenance --tag "$MEMESH_NPM_DIST_TAG"');
    expect(publisher).toContain("(github.event_name == 'workflow_dispatch' || github.event.release.prerelease) && 'next' || 'latest'");
  });

  it('#359 round 4: the poll, the latest read and the decision no longer live in this script at all', () => {
    // Round 2 fixed the script owning the exit-code COMBINATION
    // (`decidePublishOutcome`). Round 4's independent review found that was
    // still not enough: the script still computed `seen` itself by polling
    // inline, and a reviewer mutated the CALL SITE twice — hard-coding
    // `seen: pkgVersion` (skips the poll, always "confirmed"), and
    // separately hard-coding `prerelease: false` (skips the latest
    // cross-check even on a real prerelease) — and every one of 117 tests
    // stayed green, because nothing exercised the WIRING between the poll
    // and the decision. There is now no `seen` variable, no `NPM_POLL_*`
    // constant, and no literal `@pcircle/memesh@latest` string in this
    // script at all — every one of those moved into `runPostPublishFlow`.
    expect(code).not.toMatch(/\bNPM_POLL_ATTEMPTS\b/);
    expect(code).not.toMatch(/\bNPM_POLL_INTERVAL_MS\b/);
    expect(code).not.toMatch(/\blet seen\b/);
    // `'@pcircle/memesh@latest'` still appears ONCE, legitimately — reading
    // `stableVersionBefore` in the precondition-gathering section, well
    // before the publish attempt. A SECOND occurrence (the post-publish
    // `latest` read) would mean the extraction did not actually happen.
    expect((code.match(/'@pcircle\/memesh@latest'/g) ?? []).length, 'the post-publish latest read is back in this script').toBe(1);
    expect(code).not.toMatch(/\bconst confirmed\b/);
    expect(code).not.toMatch(/latestGuard/);
    expect(code).toMatch(/if \(result\.exitCode !== 0\)/);
    expect(code).toMatch(/process\.exit\(result\.exitCode\)/);
  });

  it('passes the caller-gathered stableBefore straight through — the only latest-related value left at script level', () => {
    // `stableVersionBefore` is read by the PRECONDITION-gathering code far
    // above this call (`checkReleasePreconditions` already requires it to
    // exist before anything is created), so it stays a script-level
    // variable; everything downstream of it (the poll, the second read, the
    // decision) is now inside `runPostPublishFlow`.
    expect(code).toMatch(/stableBefore:\s*stableVersionBefore\b/);
  });

  it('passes the CALLER\'S OWN prerelease flag, not a hard-coded literal (round-4 glue mutation: "pass the wrong flag")', () => {
    // Measured: hard-coding `prerelease: false` at this call site made every
    // one of 117 release tests pass while silently skipping the latest
    // cross-check on a real prerelease — the exact hole this pin exists to
    // close. The shorthand property `prerelease,` is the caller's own
    // `let prerelease = false;` (mutated by `--prerelease` above), not a
    // literal `true`/`false` written at the call site itself.
    const callAt = code.indexOf('runPostPublishFlow({');
    expect(callAt, 'runPostPublishFlow is not called').toBeGreaterThan(-1);
    const callBlockEnd = code.indexOf('});', callAt);
    const callBlock = code.slice(callAt, callBlockEnd);
    expect(callBlock, 'the call passes a literal prerelease value instead of the flag').toMatch(/\bprerelease,/);
    expect(callBlock).not.toMatch(/prerelease:\s*(true|false)\b/);
  });

  it('wires the REAL registry reader as readVersion, not a constant (round-4 glue mutation: "pass a constant instead of the poll function")', () => {
    const depsBlockAt = code.indexOf('deps: {');
    const depsBlockEnd = code.indexOf('});', depsBlockAt);
    expect(depsBlockAt, 'no deps block passed to runPostPublishFlow').toBeGreaterThan(-1);
    const depsBlock = code.slice(depsBlockAt, depsBlockEnd);
    // A real reader is a function OF THE TAG that calls the registry; a
    // constant-instead-of-the-poll-function mutation looks like
    // `readVersion: () => pkgVersion` — no parameter, no `capture(` call.
    expect(depsBlock).toMatch(/readVersion:\s*\(tag\)\s*=>\s*capture\(/);
  });

  it('#359 round 8: the call is awaited, and a malformed result fails CLOSED (round-8 glue mutation: "drop the `await`")', () => {
    // Measured: removing `await` from `const result = await
    // runPostPublishFlow({...})` left every one of 148 release tests green.
    // `runPostPublishFlow` is `async` (round 7); without `await`, `result` is
    // a Promise, `result.exitCode` is `undefined`, and the OLD single
    // `if (result.exitCode !== 0) { process.exit(result.exitCode); }` guard
    // never fires (`undefined !== 0` is `true`, so it WOULD have called
    // `process.exit(undefined)` — Node treats that as exit code 0) — the
    // script would finish claiming success without ever having waited for
    // the registry check. No source-text pin distinguished present-`await`
    // from absent-`await`: syntactically valid either way. This pin does.
    const callAt = code.indexOf('runPostPublishFlow({');
    expect(callAt, 'runPostPublishFlow is not called').toBeGreaterThan(-1);
    // The `await` must sit directly before the call, on the same
    // `const result = ` assignment — not merely present anywhere in the file
    // (a stray `await` elsewhere would satisfy an "await appears somewhere"
    // check without protecting THIS call).
    const beforeCall = code.slice(0, callAt);
    const assignmentAt = beforeCall.lastIndexOf('const result =');
    expect(assignmentAt, 'no `const result = ` assignment immediately precedes the call').toBeGreaterThan(-1);
    const assignmentToCall = code.slice(assignmentAt, callAt);
    expect(assignmentToCall, 'the runPostPublishFlow call is not awaited').toMatch(/const result\s*=\s*await\s*$/);

    // The fail-closed guard: any result that is not a real integer exit code
    // (missing, a Promise, `undefined`, a string, ...) reports UNCONFIRMED
    // and exits 1 — BEFORE the pre-existing `result.exitCode !== 0` check,
    // which alone cannot distinguish "confirmed failure" from "no verdict at
    // all".
    const callBlockEnd = code.indexOf('});', callAt);
    const afterCall = code.slice(callBlockEnd, callBlockEnd + 600);
    expect(afterCall, 'no fail-closed guard on a malformed result').toMatch(
      /if\s*\(\s*!result\s*\|\|\s*!Number\.isInteger\(result\.exitCode\)\s*\)/,
    );
    expect(afterCall, 'the fail-closed guard does not exit non-zero').toMatch(/process\.exit\(1\)/);
    expect(afterCall, 'the fail-closed guard prints no diagnostic').toMatch(/UNCONFIRMED: post-publish check returned no verdict/);
  });

  it('never pushes a tag by hand', () => {
    // `gh run list --event push` is a read-only query for the CI run that
    // was triggered by main. The forbidden action is a *git* push, not that
    // event name appearing in an unrelated GitHub API query.
    expect(code).not.toMatch(/(?:capture|execFileSync)\(\s*'git',\s*\[\s*'push'/);
    expect(code).not.toMatch(/'tag',\s*'-a'/);
  });

  it('refuses before it acts', () => {
    // The precondition check has to come first in the file, not after the
    // release call — an order this cheap to get wrong is worth pinning.
    //
    // Both indices are asserted to EXIST first. `indexOf` answers -1 for
    // something that is not there, and -1 is less than every real index — so
    // deleting the precondition call entirely satisfied the ordering
    // assertion, which is the one thing this test exists to prevent.
    const checkAt = code.indexOf('checkReleasePreconditions(');
    const createAt = code.indexOf("'release', 'create'");
    expect(checkAt, 'the precondition check is not called at all').toBeGreaterThan(-1);
    expect(createAt, 'the release call is not there — this file is not what it was').toBeGreaterThan(-1);
    expect(checkAt).toBeLessThan(createAt);
  });

  it('asks GitHub what exists before saying nothing was created', () => {
    // A failure signal is not evidence that nothing happened: gh can fail
    // AFTER the release POST succeeded, and "nothing was tagged" would then be
    // a false sentence a human acts on. The failure path has to look.
    expect(code).toMatch(/'release',\s*'view'/);
  });

  it('fetches the one tag it needs, not every tag the remote has', () => {
    // `git fetch --tags` asks for every tag origin has and exits non-zero if
    // ANY of them cannot be written. Measured 2026-08-23 across all 73 tags in
    // this repository: 26 refs disagree with origin (v2.10.1 through v4.1.7,
    // plus benchmark/longmemeval-public-r1) because a history rewrite removed
    // internal documents from those commits. So the wide form fails on every
    // release, immediately after successfully writing the tag it was asked
    // for, and the script printed a warning about a fetch that had worked.
    //
    // Both halves are pinned. The refspec must be built — delete it and this
    // goes red. And `--tags` must not come back on the FETCH — the negative
    // half is break-tested by INSERTING it, not by deleting the refspec,
    // because a not.toMatch also passes when the thing it forbids has become
    // impossible to express.
    //
    // Scoped to the fetch on purpose. `git ls-remote --tags origin` above is a
    // different call with the same flag and is correct: listing every remote
    // tag is exactly what the precondition check needs. A blanket ban on the
    // string would have failed on it — as the first version of this test did.
    expect(code).toMatch(/'fetch',\s*'origin',\s*fetchSpec/);
    expect(code).toMatch(/refs\/tags\/\$\{tag\}:refs\/tags\/\$\{tag\}/);
    expect(code).not.toMatch(/'fetch'[^\]]*'--tags'/);
  });

  it('reruns only the failed main-push CI for this released commit (#487)', () => {
    expect(code).toContain("from './lib/retry-release-ci.mjs'");
    expect(code).toMatch(/'run',\s*'list',\s*'--workflow',\s*'ci\.yml',\s*'--commit',\s*headSha,\s*'--event',\s*'push'/);
    expect(code).toMatch(/'run',\s*'watch',\s*String\(rerun\.databaseId\)/);
    expect(code).toMatch(/'run',\s*'view',\s*String\(rerun\.databaseId\),\s*'--job',\s*String\(job\.databaseId\),\s*'--log-failed'/);
    expect(code).toContain('isOnlyMissingTagFailure');
    expect(code).toMatch(/'run',\s*'rerun',\s*String\(rerun\.databaseId\),\s*'--failed'/);
  });

  it('is wired to an npm script, so it is the documented way in', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['release:finish']).toContain('scripts/finish-release.mjs');
  });

  it('runs `npm run qa:pre-release` itself, gating on its real exit code (G4)', () => {
    expect(code).toMatch(/'run',\s*'qa:pre-release'/);
    expect(code).toMatch(/qaPreReleaseStatus/);
  });

  it('checks for a qa:live-journey receipt for THIS commit, not merely that the command exists (G4)', () => {
    expect(code).toMatch(/findUsableLiveJourneyReceipt/);
    expect(code).toMatch(/LIVE_JOURNEY_RECEIPT_PATHS/);
  });

  it('fails fast on the wrong branch before spending minutes on qa:pre-release', () => {
    // The wrong-branch exit and the expensive spawn are both pinned, and in
    // that order — deleting the fast-fail (or moving it after the spawn)
    // would satisfy every other test in this file while reintroducing the
    // multi-minute wait on a one-line mistake this check exists to avoid.
    const branchGuardAt = code.indexOf("branch !== 'main'");
    const qaSpawnAt = code.indexOf("'run', 'qa:pre-release'");
    expect(branchGuardAt, 'no fast-fail branch guard found').toBeGreaterThan(-1);
    expect(qaSpawnAt, 'the qa:pre-release spawn is not there — this file is not what it was').toBeGreaterThan(-1);
    expect(branchGuardAt).toBeLessThan(qaSpawnAt);
  });
});

describe('shipped paths come from package.json, not a hand-kept list', () => {
  it('lists every `files` entry plus package.json and the lockfile, directories without the trailing slash', () => {
    const paths = shippedPathsFromPackageJson({ files: ['dist/', 'dashboard/dist/', '.claude-plugin/', 'hooks/hooks.json'] });
    expect(paths).toEqual(['dist', 'dashboard/dist', '.claude-plugin', 'hooks/hooks.json', 'package.json', 'package-lock.json']);
  });

  it('covers the surfaces the first hand-kept list missed, using the real package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const paths = shippedPathsFromPackageJson(pkg)!;
    for (const must of ['dist', 'hooks/hooks.json', 'scripts/hooks', 'skills', '.claude-plugin', 'package.json']) {
      expect(paths, `${must} is shipped and must be guarded`).toContain(must);
    }
  });

  it('returns null (so the guard refuses) when package.json declares no files', () => {
    expect(shippedPathsFromPackageJson({})).toBeNull();
    expect(shippedPathsFromPackageJson({ files: [] })).toBeNull();
  });
});


describe('approved release evidence reuse', () => {
  const approvedReuse = {
    validated: true, path: '.qa/release-evidence-reuse.json',
    revision: HEAD, version: '4.7.0',
    authority: { decidedBy: 'release owner', decision: 'Reuse baseline plus affected deltas; UI skipped' },
    uiSkip: true, g6: 'baseline plus delta; original failed run retained',
    hosts: { codex: 'unchanged native reminder plus installed delta', claude: 'unchanged native reminder plus installed delta' },
    concerns: ['UI SKIP, not PASS', 'original failed full run retained'],
  };

  it('accepts explicitly validated native reuse without pretending reports were newly run', () => {
    const r = checkReleasePreconditions(ready({ liveJourneyCandidates: [], approvedReuse }));
    expect(r.blockers).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it.each([
    { ...approvedReuse, revision: 'b'.repeat(40) },
    { ...approvedReuse, version: '4.6.0' },
    { ...approvedReuse, validated: false },
    { ...approvedReuse, hosts: { codex: approvedReuse.hosts.codex } },
  ])('refuses mismatched or incomplete reuse %#', (reuse) => {
    expect(checkReleasePreconditions(ready({ liveJourneyCandidates: [], approvedReuse: reuse })).ok).toBe(false);
  });

  it('does not use reuse to hide a failed native report for the same candidate', () => {
    const candidates = readyLiveJourney();
    candidates[0].report.verdict = 'FAIL';
    expect(checkReleasePreconditions(ready({ liveJourneyCandidates: candidates, approvedReuse })).ok).toBe(false);
  });

  it.each([
    { branch: 'release' }, { isClean: false }, { remoteHeadSha: 'b'.repeat(40) },
    { qaPreReleaseStatus: 1 }, { shippedFilesChangedSinceBump: ['dist/db.js'] },
  ])('keeps every other release refusal with valid reuse %#', (other) => {
    expect(checkReleasePreconditions(ready({ ...other, liveJourneyCandidates: [], approvedReuse })).ok).toBe(false);
  });
});
