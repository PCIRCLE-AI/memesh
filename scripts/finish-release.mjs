#!/usr/bin/env node

// Finish a release in one operation: tag, GitHub Release, npm publish.
//
//   node scripts/finish-release.mjs --dry-run    # what it would do, and why it would refuse
//   node scripts/finish-release.mjs --accept-moved-after-bump   # release non-doc files that moved after the bump
//   npm run release:finish
//
// WHY THIS IS ONE COMMAND
//
// Merging the release PR bumps `main` to a version nobody can install yet.
// `scripts/lib/published-version.mjs` makes that state loud — `verify:release`
// on main FAILS with "main declares X and no vX tag exists" — and that failure
// is the guard working, not a bug to investigate. But the guard only shouts;
// it cannot shorten the window. Closing it was three hand-typed commands, and
// v4.2.11 spent five days between the first and the last.
//
// So the remedy stops being prose in an error message and becomes this. It
// either refuses with every reason listed, or it finishes.
//
// ONE API CALL, NOT THREE COMMANDS
//
// `gh release create` creates the tag itself from `--target`. That matters
// beyond convenience: `git tag` + `git push origin <tag>` + `gh release create`
// has a failure mode that is WORSE than the one being fixed — a pushed tag
// with no release publishes nothing (publish-npm.yml fires on
// `release: published`; a bare tag push does not trigger it), while
// `verify:release` now sees the tag and reports ok. Main would look released
// and npm would not have it, with no gate left looking. One call cannot land
// half way: either the release and its tag both exist, or neither does.
//
// The tag it creates is LIGHTWEIGHT, where `git tag -a` produced an annotated
// one for some past releases (the repo has both: v4.5.0 and v4.6.1 annotated,
// v4.5.1 and v4.6.0 not). Nothing here reads the difference — no `git describe`
// exists in this repository, and `git tag --list`, `git ls-remote --tags` and
// `fetch-tags: true` treat both alike. The repository's tag ruleset does not
// object either: "Protect release and benchmark tags" covers `refs/tags/v*`
// with `deletion` and `non_fast_forward` rules only, so creating a new tag is
// not what it blocks.
//
// REAL-CREDENTIAL CHECKS, NOT JUST DOCUMENTED ONES
//
// `npm run qa:pre-release` and `npm run qa:live-journey` both existed before
// this file called either — available, but not required, which is a check
// that gets skipped exactly when a release is rushed. This file now runs
// `qa:pre-release` itself and blocks on its real exit code, and requires a
// `qa:live-journey` receipts for BOTH hosts on THIS exact commit before it
// will proceed. See the "G4" comment further down for the mechanics.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkReleasePreconditions,
  shippedPathsFromPackageJson,
  extractChangelogSection,
  findUsableLiveJourneyReceipt,
  LIVE_JOURNEY_RECEIPT_PATHS,
  readApprovedReleaseReuse,
} from './lib/release-preconditions.mjs';
import { runPostPublishFlow } from './lib/publish-flow.mjs';
import { isOnlyMissingTagFailure, selectFailedMainCiRun } from './lib/retry-release-ci.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
let dryRun = false;
let prerelease = false;
let notesFile = null;
let acceptMovedAfterBump = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dry-run') dryRun = true;
  else if (a === '--prerelease') prerelease = true;
  else if (a === '--accept-moved-after-bump') acceptMovedAfterBump = true;
  else if (a === '--notes-file') {
    notesFile = args[++i];
    if (!notesFile) {
      console.error('--notes-file needs a path');
      process.exit(1);
    }
  }
  else if (a === '-h' || a === '--help') {
    console.log('Usage: node scripts/finish-release.mjs [--dry-run] [--prerelease] [--notes-file <path>] [--accept-moved-after-bump]');
    process.exit(0);
  } else {
    console.error(`unknown flag: ${a}`);
    process.exit(1);
  }
}

const distTag = prerelease ? 'next' : 'latest';

/** Run a command and return trimmed stdout, or null if it failed for any reason. */
function capture(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function captureLines(cmd, cmdArgs) {
  const out = capture(cmd, cmdArgs);
  if (out === null) return null;
  return out.split('\n').map(s => s.trim()).filter(Boolean);
}

const pkgVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
const tag = `v${pkgVersion}`;

// --- gather, read-only ------------------------------------------------------
//
// Remote state comes from `git ls-remote`, not from a `git fetch`: nothing
// should mutate this checkout before the preconditions have passed.

const branch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
const statusOut = capture('git', ['status', '--porcelain']);
const isClean = statusOut === null ? null : statusOut === '';
const headSha = capture('git', ['rev-parse', 'HEAD']);

// Fail fast on the single most common mistake — running this from the
// release branch itself, before its PR is merged — before paying for the
// several-minutes-long `qa:pre-release` run below. This duplicates exactly
// ONE condition from `checkReleasePreconditions`, not the sequence itself;
// that function still re-checks it for real once every input is gathered,
// so this early exit can never be the only thing standing between a mistake
// and a tag.
if (branch !== 'main') {
  console.error(
    `\n✗ refusing to cut ${tag}: not on main (branch: ${branch ?? 'undiscoverable'}) — ` +
      'a release is cut from main after the release PR is merged, never from the branch that raised it'
  );
  process.exit(1);
}

const remoteMainLine = capture('git', ['ls-remote', 'origin', 'refs/heads/main']);
const remoteHeadSha = remoteMainLine ? remoteMainLine.split(/\s+/)[0] : null;

const localTags = captureLines('git', ['tag', '--list', 'v*']);
const remoteTagLines = captureLines('git', ['ls-remote', '--tags', 'origin']);
const remoteTags =
  remoteTagLines === null
    ? null
    : remoteTagLines
        .map(l => l.split(/\s+/)[1] ?? '')
        // `refs/tags/v4.6.1^{}` is the annotated tag's dereferenced commit —
        // the same tag listed twice. Strip the suffix; the duplicate is
        // harmless to both questions asked of this list (is it empty, does it
        // contain the tag), so it is not worth deduplicating.
        .map(r => r.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, ''))
        .filter(r => r.startsWith('v'));

// The commit that introduced this version string into package.json, and every
// shipped path that moved after it. A moved path is not fatal by itself:
// documentation only prints a note, anything else needs
// `--accept-moved-after-bump`, and an uncomputable list always blocks — see
// checkReleasePreconditions. `--no-renames` lists both sides of a rename: a
// skill renamed onto a documentation path must not hide behind the new name.
// "Shipped" is read from package.json's
// `files` (plus package.json and the lockfile) — the same list npm packs and a
// marketplace install copies — so this guard cannot quietly omit a surface.
// `--first-parent`: the marketplace reads `main`, so what matters is the
// commit on main's own line where the version string first appeared — the
// merge of the release PR, not the branch commit inside it. Commits on the
// release branch after its bump never reach a cache under this version;
// commits on main after the merge do. `-S` lists every commit where the
// string's count changed; the oldest is where it first appeared.
const shippedPaths = shippedPathsFromPackageJson(JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')));
const bumpCommits = captureLines('git', ['log', '--first-parent', '--format=%H', '-S', `"version": "${pkgVersion}"`, '--', 'package.json']);
const bumpCommit = bumpCommits && bumpCommits.length > 0 ? bumpCommits[bumpCommits.length - 1] : null;
// A shallow clone lacks the history `git diff` needs and would list nothing,
// which reads as "no files moved". Only an explicit `false` counts as complete.
const isShallow = capture('git', ['rev-parse', '--is-shallow-repository']);
const shippedFilesChangedSinceBump = isShallow === 'false' && bumpCommit && shippedPaths
  ? captureLines('git', ['diff', '--name-only', '--no-renames', `${bumpCommit}..HEAD`, '--', ...shippedPaths])
  : null;

// Naming the repo proves `gh` exists, is authenticated, and can reach it —
// the three things that must be true before anything is created.
const repoSlug = capture('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']);

// --- G4: real-credential checks, run HERE rather than merely documented ----
//
// `npm run qa:pre-release` (build + verify:artifact + audit:memory) and
// `npm run qa:live-journey` (a real Codex thread or a real interactive Claude
// Code session) both exist and both catch what CI structurally cannot — CI
// runs on a fresh checkout with no logins, while the incidents this command
// exists to stop (v4.7.0's ghost publish, v4.8.2's stale plugin cache) lived
// in state only THIS machine has. Before this, both were available but
// optional — `scripts/qa/pre-release.mjs`'s own NOT_CHECKED list named this
// gap. A check nobody has to run is a check that gets skipped exactly when a
// release is rushed, which is when it is needed most.
//
// `qa:pre-release` is fully scriptable, so it is RUN, not merely checked for
// — a receipt can go stale the moment the next commit lands, and re-running a
// few minutes of build+test is cheaper than trusting a stale one. The one
// exception: its `verify:artifact` step reuses a receipt of its own IF this
// exact spawn's MEMESH_FINISH_RELEASE_TAGGING=1 (below) matches what wrote
// it — see scripts/qa/pre-release.mjs CACHE_ENV_VAR — so a `--dry-run`
// immediately followed by this real run does not pay for that step twice.
let approvedReuse;
try {
  approvedReuse = readApprovedReleaseReuse(repoRoot, headSha, capture('git', ['rev-parse', 'HEAD^{tree}']));
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}
if (approvedReuse) {
  console.log(`REUSED_WITH_CONCERNS — ${approvedReuse.path}`);
  for (const concern of approvedReuse.concerns) console.log(`  concern: ${concern}`);
}
console.log(`\n--- npm run qa:pre-release (build + verify:artifact + audit:memory; several minutes)`);
// MEMESH_FINISH_RELEASE_TAGGING=1 tells check-version-coherence.mjs's
// main-declares-published-version check that THIS run is the one about to
// create v<pkgVersion> seconds from now — the one caller for whom "main
// declares a version with no tag yet" is expected, not the five-day gap the
// check exists to catch. Set only here, at this one spawn; unset for CI, PR
// checks, and every other way qa:pre-release runs. See published-version.mjs.
const qaPreReleaseResult = spawnSync('npm', ['run', 'qa:pre-release'], {
  cwd: repoRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, MEMESH_FINISH_RELEASE_TAGGING: '1' },
});
const qaPreReleaseStatus = qaPreReleaseResult.status;

// QA may rebuild tracked files. Never carry a pre-build evidence decision into
// publication after its candidate or source receipts changed.
if (approvedReuse) {
  try {
    if (capture('git', ['status', '--porcelain']) !== '' || capture('git', ['rev-parse', 'HEAD']) !== headSha) {
      throw new Error('release candidate changed during qa:pre-release');
    }
    approvedReuse = readApprovedReleaseReuse(repoRoot, headSha, capture('git', ['rev-parse', 'HEAD^{tree}']));
    if (!approvedReuse) throw new Error('release evidence reuse mapping disappeared');
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
}

// `qa:live-journey` needs a Codex login or a person at an interactive Claude
// Code session — nothing this script can open itself, so this stays
// receipt-based. Each host writes its own `memesh-live-journey/v4` report,
// including the shared core product journeys.
// Both are required because one host's delivery path says nothing about the
// other's registration, native adapter, model visibility, or disconnect path.
const liveJourneyCandidates = LIVE_JOURNEY_RECEIPT_PATHS.map(({ host, relativePath }) => {
  const receiptPath = path.join(repoRoot, relativePath);
  try {
    return { host, path: receiptPath, report: JSON.parse(fs.readFileSync(receiptPath, 'utf8')), readError: null };
  } catch (e) {
    return { host, path: receiptPath, report: null, readError: e.code === 'ENOENT' ? 'not found' : e.message };
  }
});

let notes = null;
if (notesFile) {
  try {
    notes = fs.readFileSync(path.resolve(repoRoot, notesFile), 'utf8');
  } catch (e) {
    console.error(`✗ --notes-file ${notesFile}: ${e.message}`);
    process.exit(1);
  }
} else {
  const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  notes = extractChangelogSection(changelog, pkgVersion);
}

// --- decide -----------------------------------------------------------------

const { ok, blockers, notices } = checkReleasePreconditions({
  branch,
  isClean,
  headSha,
  remoteHeadSha,
  pkgVersion,
  localTags,
  remoteTags,
  repoSlug,
  notes,
  shippedFilesChangedSinceBump,
  qaPreReleaseStatus,
  liveJourneyCandidates,
  approvedReuse,
  acceptMovedAfterBump,
});

console.log(`\nfinish-release: ${tag}`);
for (const n of notices) console.log(`  note:        ${n}`);
console.log(`  repo:        ${repoSlug ?? '(gh could not say)'}`);
console.log(`  branch:      ${branch ?? '(undiscoverable)'}`);
console.log(`  commit:      ${headSha ? headSha.slice(0, 8) : '(unknown)'}`);
console.log(`  notes:       ${notesFile ?? `CHANGELOG.md [${pkgVersion}]`} (${notes ? notes.length : 0} chars)`);
console.log(`  qa:pre-release: ${qaPreReleaseStatus === 0 ? 'PASS' : `FAIL (exit ${qaPreReleaseStatus ?? '(could not run)'})`}`);
{
  for (const required of LIVE_JOURNEY_RECEIPT_PATHS) {
    const liveJourney = findUsableLiveJourneyReceipt(liveJourneyCandidates, headSha, required.host, approvedReuse);
    console.log(
      `  live-journey (${required.host}): ${liveJourney.ok ? `${liveJourney.reused ? 'REUSED_WITH_CONCERNS' : 'PASS'} (${liveJourney.usable.path})` : 'no usable receipt — see blockers below if any'}`
    );
  }
}

// Print the head of the body BEFORE acting, in both paths. The default source
// is the CHANGELOG section, which for 4.6.1 was 26,355 characters — while the
// bodies actually published for 4.6.1 and 4.6.0 were 2,790 and 1,949 characters
// of curated highlights, passed with `--notes-file`. Both are legitimate; which
// one is about to become
// public should not be a surprise, and after the call it is too late to look.
if (notes) {
  const head = notes.trim().split('\n').slice(0, 6);
  for (const line of head) console.log(`    │ ${line.slice(0, 100)}`);
  if (notes.trim().split('\n').length > 6) console.log('    │ …');
}

const stableVersionBefore = prerelease
  ? capture('npm', ['view', '@pcircle/memesh@latest', 'version', '--prefer-online'])
  : null;
if (prerelease && !stableVersionBefore) {
  blockers.push('Cannot read npm latest before the prerelease; restore registry access and retry.');
}

if (!ok || blockers.length > 0) {
  console.error(`\n✗ refusing to cut ${tag}:`);
  for (const b of blockers) console.error(`  - ${b}`);
  process.exit(1);
}

if (dryRun) {
  console.log(`\n✓ preconditions pass. Would run:`);
  console.log(`    gh release create ${tag} --target ${headSha} --title ${tag} --notes-file <changelog section>${prerelease ? ' --prerelease' : ''}`);
  console.log(`  …which creates the tag, publishes the release, and triggers publish-npm.yml.`);
  console.log(`  npm target: ${distTag}${prerelease ? `; latest must remain ${stableVersionBefore}` : ''}.`);
  process.exit(0);
}

// --- act --------------------------------------------------------------------

const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-release-'));
const notesPath = path.join(notesDir, 'notes.md');
fs.writeFileSync(notesPath, notes, 'utf8');

let releaseUrl;
try {
  releaseUrl = execFileSync(
    'gh',
    ['release', 'create', tag, '--target', headSha, '--title', tag, '--notes-file', notesPath, ...(prerelease ? ['--prerelease'] : [])],
    { cwd: repoRoot, encoding: 'utf8' }
  ).trim();
} catch (e) {
  // "gh failed" is not evidence that nothing happened. The release is one
  // `POST /repos/{owner}/{repo}/releases`, and gh can fail AFTER that POST
  // succeeded — a read timeout on the response, a 502 on the way back. Then
  // the tag, the release and the publish run all exist while this printed
  // "nothing was tagged", the operator retries, and the retry refuses with
  // "already exists". Two contradictory messages and no way to tell which
  // lied. Ask GitHub what is actually there instead of asserting it.
  console.error(`\n✗ gh release create failed:`);
  console.error(String(e.stderr || e.message).trim());
  const created = capture('gh', ['release', 'view', tag, '--json', 'url', '-q', '.url']);
  console.error(
    created
      ? `\n  BUT ${tag} EXISTS: ${created}\n  The call failed on the way back, not on the way in — the publish may ` +
          `already be running. Check it before doing anything else; do not re-cut.`
      : `\n  ${tag} does not exist — nothing was tagged, nothing was published. Safe to re-run.`
  );
  process.exit(1);
} finally {
  fs.rmSync(notesDir, { recursive: true, force: true });
}

console.log(`\n✓ released: ${releaseUrl}`);

// Bring the tag into this checkout so `verify:release` here stops failing —
// the check reads `git tag --list`, and until the tag is fetched, main still
// looks like it declares an untagged version.
//
// ONE tag, by explicit refspec, not `--tags`. The wide form asks for every tag
// the remote has and fails if ANY of them cannot be written, so one unrelated
// divergence anywhere in the repository's history turns this step red.
//
// This repository has 26 of them. Measured 2026-08-23 across all 73 tags: 26
// refs disagree with origin — the 25 version tags from v2.10.1 through v4.1.7,
// plus `benchmark/longmemeval-public-r1` — while everything from v4.2.0 onward
// agrees. The cause is a history rewrite that removed internal documents:
// origin's v4.1.7 tree lacks four files the local v4.1.7 tree still carries.
// (Their names are deliberately not repeated here — putting them back into a
// public file would undo part of what the rewrite was for.) Those old refs are
// not going to converge, so `--tags` fails here on every release — right after
// writing the new tag it was actually asked for. Measured on v4.6.2, same
// checkout: `--tags` exited 1 with 26 rejections, while
// `refs/tags/v4.6.2:refs/tags/v4.6.2` exited 0.
//
// Not `--tags --force` either: that would silently rewrite 26 local refs as a
// side effect of cutting a release. A warning that always fires is a warning
// nobody reads; the fix is to stop asking a wider question than we need.
const fetchSpec = `refs/tags/${tag}:refs/tags/${tag}`;
if (capture('git', ['fetch', 'origin', fetchSpec]) === null) {
  console.log(`  (could not \`git fetch origin ${fetchSpec}\` — run it to sync this checkout)`);
}
const nowTagged = (captureLines('git', ['tag', '--list', 'v*']) ?? []).includes(tag);
console.log(
  `  local checkout has ${tag}: ${nowTagged ? 'yes' : `no — run \`git fetch origin ${fetchSpec}\``}`
);

// The main-push CI starts before this command can create the tag. When that
// run has already failed solely because the tag was absent, rerun its failed
// jobs after the tag exists. Do not use the release event for this: GitHub
// runs it on refs/tags/vX.Y.Z, and a GITHUB_TOKEN-created release would not
// trigger a second workflow anyway.
function readMainPushCiRecheck() {
  const ciRunsJson = capture('gh', [
    'run', 'list', '--workflow', 'ci.yml', '--commit', headSha, '--event', 'push',
    '--limit', '20', '--json', 'databaseId,status,conclusion,headSha,headBranch,event',
  ]);
  try {
    return selectFailedMainCiRun(ciRunsJson === null ? null : JSON.parse(ciRunsJson), headSha);
  } catch {
    console.log('  CI recheck: could not read the main-push run list; inspect CI for this commit before treating it as green.');
    return { action: 'none' };
  }
}

let rerun = readMainPushCiRecheck();
if (rerun.action === 'await') {
  console.log(`  CI recheck: waiting for active main-push run ${rerun.databaseId} before deciding whether it needs a retry.`);
  try {
    execFileSync('gh', ['run', 'watch', String(rerun.databaseId)], { cwd: repoRoot, stdio: 'inherit' });
  } catch {
    // A failed workflow may make `gh run watch` non-zero. The re-read below,
    // not that exit status, is the evidence used to decide whether to retry.
  }
  rerun = readMainPushCiRecheck();
}
if (rerun.action === 'rerun-failed') {
  let failedJobs = [];
  try {
    const jobsJson = capture('gh', ['run', 'view', String(rerun.databaseId), '--json', 'jobs']);
    const jobs = jobsJson === null ? null : JSON.parse(jobsJson).jobs;
    if (Array.isArray(jobs)) failedJobs = jobs.filter(job => job?.conclusion === 'failure');
  } catch {}
  const failedJobEvidence = failedJobs.map(job => ({
    job,
    log: Number.isInteger(job.databaseId)
      ? capture('gh', ['run', 'view', String(rerun.databaseId), '--job', String(job.databaseId), '--log-failed'])
      : null,
  }));
  if (!isOnlyMissingTagFailure(failedJobEvidence, pkgVersion)) {
    console.log(`  CI recheck: failed jobs in main-push run ${rerun.databaseId} are not all the missing-${tag} gate; not rerunning unrelated failures.`);
  } else {
    try {
      execFileSync('gh', ['run', 'rerun', String(rerun.databaseId), '--failed'], { cwd: repoRoot, stdio: 'inherit' });
      console.log(`  CI recheck: reran failed main-push run ${rerun.databaseId} after ${tag} was created.`);
    } catch {
      console.log(`  CI recheck: could not rerun failed main-push run ${rerun.databaseId}; rerun it manually after checking the tag.`);
    }
  }
} else if (rerun.action === 'await') {
  console.log(`  CI recheck: main-push run ${rerun.databaseId} is still active after its watcher returned; no duplicate was started.`);
} else if (rerun.action === 'ambiguous') {
  console.log('  CI recheck: multiple failed main-push runs match this commit; choose one explicitly rather than rerunning an arbitrary run.');
}

// Where to look next. The publish is a workflow run, and npm's registry lags
// that run by minutes: `npm view` answering with the OLD version right after a
// green publish is the registry catching up, not a failed publish. A following
// `npm install` failing with ETARGET is npm's LOCAL metadata cache —
// `--prefer-online` gets past it. Both looked like a silent failure once.
//
// Filtered by `headBranch`, which for a `release` event is the tag name. A bare
// `--limit 1` would print the PREVIOUS release's run for the seconds before
// this one registers — a URL that resolves, looks right, and is about a
// different release.
const runUrl = capture('gh', [
  'run', 'list', '--workflow', 'publish-npm.yml', '--limit', '10',
  '--json', 'url,headBranch',
  '-q', `[.[] | select(.headBranch == "${tag}")][0].url`,
]);
console.log(
  runUrl
    ? `\n  publish run:  ${runUrl}`
    : `\n  publish run:  not listed yet — https://github.com/${repoSlug}/actions/workflows/publish-npm.yml`
);

// --- did npm actually receive it? -------------------------------------------
//
// This step used to be a printed instruction — "then: npm view …" — and a
// printed instruction is not a check. The release could end here with the tag
// written, the GitHub Release created, the workflow red, and this script
// exiting 0. Nothing else looks: `verify:release` is satisfied the moment the
// tag exists, which is precisely the state that makes main look released while
// npm does not have it.
//
// #359 round 4 (independent review): the poll, the `latest` read, the
// decision and the exit code all used to live HERE — a script, not a
// function, so no test could exercise the WIRING between "ask the registry"
// and "decide the outcome" without a real npm publish. Two reviewers
// mutated the wiring the same way twice (hard-code `seen`, hard-code
// `prerelease`) and 117 tests stayed green. `runPostPublishFlow`
// (scripts/lib/publish-flow.mjs) now owns the whole thing — poll loop,
// `latest` read, decision, printing, exit code — behind injected
// dependencies, so `tests/publish-flow.test.ts` exercises it with fakes:
// no network, no real npm publish. This script's job is exactly what is
// below: gather the real dependencies, call it, act on the exit code.
// `runPostPublishFlow` is `async` (round 7: it `await`s `sleep`, so a
// rejected fake in a test is caught inside the function's own try/catch
// instead of surfacing later as an unhandled rejection) — `await`ed here via
// top-level await, valid in this file's ESM module context. The real `sleep`
// below stays the same blocking `Atomics.wait` it always was: `await`ing a
// synchronous return value resolves immediately, so this call is still a
// genuinely blocking wait in wall-clock terms, not a yield to the event loop.
const result = await runPostPublishFlow({
  prerelease,
  distTag,
  pkgVersion,
  stableBefore: stableVersionBefore,
  deps: {
    readVersion: (tag) => capture('npm', ['view', `@pcircle/memesh@${tag}`, 'version', '--prefer-online']),
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
    write: (text) => process.stdout.write(text),
  },
});
// Round 8 (independent review): removing the `await` above left every one of
// 148 release tests green — `result` became a Promise, `result.exitCode` was
// `undefined`, `undefined !== 0` is `true`... which happened to still call
// `process.exit(undefined)` (exit code 0, since Node treats a non-numeric
// argument as "no code"/0) WITHOUT ever having waited for the registry check
// at all. No existing test caught it because nothing exercised this GLUE
// file itself — every other mutation the reviewer tried was covered by a
// source-text pin, but a missing `await` produces syntactically valid code a
// text pin does not distinguish from present. Fail CLOSED on anything other
// than a real, present, integer exit code — never assume a malformed result
// means success:
if (!result || !Number.isInteger(result.exitCode)) {
  console.error('UNCONFIRMED: post-publish check returned no verdict; verify npm dist-tags by hand.');
  process.exit(1);
}
if (result.exitCode !== 0) {
  process.exit(result.exitCode);
}
