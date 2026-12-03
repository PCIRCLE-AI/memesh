#!/usr/bin/env node
// Sampled mutation testing: how much of the suite actually fails when the
// shipped code breaks? Not "do the tests pass" — they do. Every surviving
// mutant is a line of shipped code no test protects, which is untested code
// wearing a green coverage report.
//
// Sampled, not exhaustive: the suite is fully serial (shared SQLite), so the
// full pool is hours. N and SEED are parameters and MUST be quoted with any
// reported score — without the seed the number cannot be reproduced, and
// reproducing it from a clean checkout is one of this project's done
// criteria.
//
//   SAMPLE=12 SEED=20260804 node scripts/audit/mutation-sample.mjs
//   OPERATORS=blank SAMPLE=12 SEED=20260804 node scripts/audit/mutation-sample.mjs
//
// Honesty guards, in the code below:
//   - test selection is a heuristic and can only UNDER-select; a survivor is
//     re-run against the whole suite before being reported as one
//   - a mutation whose pattern no longer applies is MISS, never killed
//   - restoration is by writing the original string back, never git checkout
//
// The `blank` operator set is the C2 detector for src/: force functions and
// guards to produce nothing, and see whether any test notices. A test still
// green under a blank-out is a test with only negative assertions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildIsolatedSuiteEnv } from '../lib/isolated-env.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SAMPLE = Number(process.env.SAMPLE ?? 12);
const SEED = Number(process.env.SEED ?? 20260804);
const SHORT_TEST_TIMEOUT_MS = 900_000;
const FULL_TEST_TIMEOUT_MS = 40 * 60 * 1_000;
if (!Number.isInteger(SAMPLE) || SAMPLE < 1 || !Number.isInteger(SEED)) {
  // A NaN here used to make the sampling loop's `< SAMPLE` comparison false
  // forever: zero mutants, zero survivors, exit 0 — total misconfiguration
  // reporting as a clean run.
  console.error(`SAMPLE and SEED must be positive integers (got SAMPLE=${process.env.SAMPLE}, SEED=${process.env.SEED})`);
  process.exit(2);
}
const SOURCE_HEAD = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
const SOURCE_DIRTY = execFileSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }) !== '';
const OPERATOR_SET = process.env.OPERATORS ?? 'classic';

/** Deterministic PRNG so a run can be reproduced and compared. */
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function drawFromPool(pool, random) {
  return pool.splice(Math.floor(random() * pool.length), 1)[0];
}

const OPERATOR_SETS = {
  // Behaviour-flip operators: each changes an observable outcome if reached.
  classic: [
    { name: 'eq->neq', find: ' === ', to: ' !== ' },
    { name: 'neq->eq', find: ' !== ', to: ' === ' },
    { name: 'gt->gte', find: ' > ', to: ' >= ' },
    { name: 'lt->lte', find: ' < ', to: ' <= ' },
    { name: 'and->or', find: ' && ', to: ' || ' },
    { name: 'or->and', find: ' || ', to: ' && ' },
    { name: 'true->false', find: 'return true;', to: 'return false;' },
    { name: 'false->true', find: 'return false;', to: 'return true;' },
  ],
  // Blank-out operators (C2): make the code produce NOTHING and see if any
  // test notices. `.slice(0, 0)` is valid on any array, so these compile.
  blank: [
    // A literal false makes TypeScript discard narrowing in the rest of the guard.
    { name: 'guard->reject-all', find: ' && ', to: ' && Boolean(0) && ' },
    { name: 'map->empty', find: '.map(', to: '.slice(0, 0).map(' },
    { name: 'filter->empty', find: '.filter(', to: '.slice(0, 0).filter(' },
    { name: 'true->false', find: 'return true;', to: 'return false;' },
  ],
};
const OPERATORS = OPERATOR_SETS[OPERATOR_SET];
if (!OPERATORS) {
  console.error(`unknown OPERATORS=${OPERATOR_SET}; valid: ${Object.keys(OPERATOR_SETS).join(', ')}`);
  process.exit(2);
}
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-mutation-'));
const COPY = path.join(WORK, 'tree');
const HOME = path.join(WORK, 'home');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function fresh() {
  fs.rmSync(COPY, { recursive: true, force: true });
  // A private clone keeps git-visible tests meaningful and copies tracked files
  // only, so local .remember state never becomes part of a mutation candidate.
  execFileSync('git', ['clone', '--quiet', '--no-local', REPO, COPY]);
  execFileSync('git', ['checkout', '--quiet', '--detach', SOURCE_HEAD], { cwd: COPY });
  if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: COPY, encoding: 'utf8' }).trim() !== SOURCE_HEAD) {
    throw new Error(`candidate did not resolve source HEAD ${SOURCE_HEAD}`);
  }
  execFileSync('git', ['config', 'user.name', 'MeMesh mutation audit'], { cwd: COPY });
  execFileSync('git', ['config', 'user.email', 'mutation-audit@invalid'], { cwd: COPY });
  // The repository ignores dependency directories. This clone uses a symlink.
  fs.appendFileSync(path.join(COPY, '.git', 'info', 'exclude'), '\n/node_modules\n');
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(COPY, 'node_modules'));
}

function resetCandidate(baseline) {
  execFileSync('git', ['reset', '--hard', baseline], { cwd: COPY });
  execFileSync('git', ['clean', '-fdx'], { cwd: COPY });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(COPY, 'node_modules'));
}

function buildCandidate() {
  try {
    execFileSync('npm', ['run', 'build'], {
      cwd: COPY, encoding: 'utf8',
      env: buildIsolatedSuiteEnv(process.env, { runtimeHome: HOME }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true };
  } catch (error) {
    if (error.code === 'ETIMEDOUT' || error.signal || error.killed) {
      throw new Error(`the candidate build timed out or was killed (${error.code ?? error.signal ?? 'unknown'}): ${error.message}`, { cause: error });
    }
    if (typeof error.status !== 'number') throw new Error(`the build produced no verdict (${error.code ?? error.signal ?? 'unknown'}): ${error.message}`, { cause: error });
    const detail = [error.stdout, error.stderr, error.message].filter(Boolean).map(String).join('\n').trim().slice(-2_000);
    if (/error TS\d+:/i.test(detail)) return { ok: false, kind: 'typescript', detail };
    throw new Error(`the candidate build failed outside TypeScript: ${detail}`, { cause: error });
  }
}

/** Tests that inspect git must see the exact built candidate, not a dirty source edit. */
function checkpoint(message) {
  execFileSync('git', ['add', '--all'], { cwd: COPY });
  execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', message], { cwd: COPY });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: COPY, encoding: 'utf8' }).trim();
}

function builtMutationKind() {
  const changed = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: COPY, encoding: 'utf8' }).split('\n');
  const dist = changed.filter(file => file.startsWith('dist/'));
  if (!dist.length) return 'no_dist';
  return dist.some(file => file.endsWith('.js')) ? 'runnable' : 'non_runnable_dist';
}

try {
fresh();
const TEST_FILES = walk(path.join(COPY, 'tests')).filter(f => /\.(test|spec)\.tsx?$/.test(f));
const TEST_SRC = new Map(TEST_FILES.map(f => [f, fs.readFileSync(f, 'utf8')]));

/** Test files that mention this module by path fragment or basename. UNDER-selects only. */
function selectTests(relSrc) {
  const noExt = relSrc.replace(/^src\//, '').replace(/\.ts$/, '');
  const base = path.basename(noExt);
  const hits = [];
  for (const [f, src] of TEST_SRC) {
    if (src.includes(noExt) || new RegExp(`[/'"\`]${base}(\\.js)?['"\`/]`).test(src)) {
      hits.push(path.relative(COPY, f));
    }
  }
  return hits;
}

let reportNumber = 0;
function runVitest(files, phase) {
  const full = files.length === 0;
  console.log(`# ${phase}: ${full ? 'full suite (limit 40m)' : `${files.length} selected test file(s) (limit 15m)`}`);
  const report = path.join(WORK, `vitest-${++reportNumber}.json`);
  fs.rmSync(report, { force: true });
  let status;
  try {
    execFileSync(path.join(COPY, 'node_modules', '.bin', 'vitest'), ['run', '--bail=1', '--reporter=json', `--outputFile=${report}`, ...files], {
      cwd: COPY, encoding: 'utf8',
      env: buildIsolatedSuiteEnv(process.env, { runtimeHome: HOME }),
      stdio: ['ignore', 'pipe', 'pipe'], timeout: full ? FULL_TEST_TIMEOUT_MS : SHORT_TEST_TIMEOUT_MS,
    });
    status = 0;
  } catch (e) {
    // `status` is a NUMBER only when the child ran and exited. A timeout kill
    // leaves status null; a missing runner leaves it undefined — and `?? 1` used
    // to fold both into "the tests failed", which the callers read as KILLED.
    // A harness that never ran must crash the run, not grade the mutant.
    if (typeof e.status !== 'number') {
      throw new Error(`the test runner produced no verdict (${e.code ?? e.signal ?? 'unknown'}): ${e.message}`, { cause: e });
    }
    status = e.status;
  }
  try {
    const result = JSON.parse(fs.readFileSync(report, 'utf8'));
    const failedAssertions = result.testResults?.flatMap((suite) => suite.assertionResults ?? []).filter((test) => test.status === 'failed') ?? [];
    if (status === 0 && result.success === true) return 'passed';
    if (failedAssertions.length > 0) return 'assertion_failed';
    throw new Error(`the test runner exited ${status} without a failed assertion (failed suites: ${result.numFailedTestSuites ?? 'unknown'})`);
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('the test runner exited'))) throw error;
    throw new Error(`the test runner did not write a usable machine report: ${error.message}`, { cause: error });
  } finally {
    fs.rmSync(report, { force: true });
  }
}

/* ---------------- build the candidate list ---------------- */

const srcFiles = walk(path.join(COPY, 'src'));
const candidates = [];
for (const abs of srcFiles) {
  const rel = path.relative(COPY, abs);
  const fileLines = fs.readFileSync(abs, 'utf8').split('\n');
  fileLines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('import ')) return;
    for (const op of OPERATORS) {
      if (line.includes(op.find)) candidates.push({ rel, lineNo: i, op });
    }
  });
}

const rand = rng(SEED);
const picked = [];
const pool = candidates.slice();
while (picked.length < SAMPLE && pool.length) {
  picked.push(drawFromPool(pool, rand));
}

console.log(`# operators=${OPERATOR_SET} candidates=${candidates.length} across ${srcFiles.length} src files`);
console.log(`# source HEAD=${SOURCE_HEAD}${SOURCE_DIRTY ? ' (source worktree dirty; auditing committed HEAD only)' : ''}`);
console.log(`# sampling ${picked.length} (seed ${SEED})\n`);
if (candidates.length === 0 || picked.length === 0) {
  // Same rule the verification audit applies to itself: an empty candidate
  // set is what a broken harness looks like, not what a clean tree looks like.
  console.error('zero mutation candidates sampled — the operators matched nothing; that is a broken harness, not a perfect suite');
  process.exitCode = 2;
  throw new Error('zero mutation candidates sampled');
}

/* ---------------- run ---------------- */

console.log('# baseline: build');
const baselineBuild = buildCandidate();
if (!baselineBuild.ok) throw new Error(`the unmutated candidate did not build: ${baselineBuild.detail}`);
const baseline = checkpoint('mutation audit baseline');
if (runVitest([], 'baseline') !== 'passed') {
  throw new Error('the unmutated built candidate failed; no mutation can be graded as killed');
}
console.log(`# baseline passed (${baseline.slice(0, 12)})`);
const results = [];
function runMutation(m, n, total, origin) {
  const label = `${String(n).padStart(3)}/${total} ${m.rel}:${m.lineNo + 1} [${m.op.name}]`;
  resetCandidate(baseline);
  const p = path.join(COPY, m.rel);
  const original = fs.readFileSync(p, 'utf8');
  const fileLines = original.split('\n');
  if (!fileLines[m.lineNo] || !fileLines[m.lineNo].includes(m.op.find)) {
    const result = { ...m, origin, verdict: 'MISS' };
    console.log(`${String(n).padStart(3)}/${total}  ${origin.padEnd(11)} MISS     ${m.rel}:${m.lineNo + 1} [${m.op.name}]`);
    return result;
  }
  fileLines[m.lineNo] = fileLines[m.lineNo].replace(m.op.find, m.op.to);
  fs.writeFileSync(p, fileLines.join('\n'));
  // The suite may spawn dist/ binaries, so source-only mutation is not evidence.
  console.log(`# ${label}: build`);
  const built = buildCandidate();
  if (!built.ok) {
    const result = { ...m, origin, verdict: 'COMPILER_REJECTED', how: 'TypeScript build failed', detail: built.detail };
    console.log(`${String(n).padStart(3)}/${total}  ${origin.padEnd(11)} COMPILER_REJECTED ${m.rel}:${m.lineNo + 1} [${m.op.name}]`);
    return result;
  }
  const artifact = builtMutationKind();
  if (artifact !== 'runnable') {
    const result = { ...m, origin, verdict: 'UNSCORED', how: artifact };
    console.log(`${String(n).padStart(3)}/${total}  ${origin.padEnd(11)} UNSCORED ${m.rel}:${m.lineNo + 1} [${m.op.name}] (${artifact})`);
    return result;
  }
  checkpoint(`mutation ${n}`);

  const selected = selectTests(m.rel);
  let verdict, how;
  if (selected.length === 0) {
    verdict = runVitest([], `${label} full`) === 'assertion_failed' ? 'KILLED' : 'SURVIVED';
    how = 'full (no test mentions this module)';
  } else {
    const outcome = runVitest(selected, `${label} selected`);
    if (outcome === 'assertion_failed') { verdict = 'KILLED'; how = `${selected.length} selected`; }
    else {
      // Selection is a heuristic. Never report a survivor without the full suite.
      verdict = runVitest([], `${label} full confirmation`) === 'assertion_failed' ? 'KILLED' : 'SURVIVED';
      how = verdict === 'KILLED' ? 'full (selection under-picked)' : 'full';
    }
  }
  const result = { ...m, origin, verdict, how };
  console.log(`${String(n).padStart(3)}/${total}  ${origin.padEnd(11)} ${verdict.padEnd(8)} ${m.rel}:${m.lineNo + 1} [${m.op.name}] (${how})`);
  return result;
}

// The first SAMPLE draws are fixed. Only a TypeScript-rejected mutation adds
// its next no-replacement draw; misses and other failures stay visible and
// fail the audit instead of being quietly replaced.
const work = picked.map(m => ({ m, origin: 'initial' }));
let supplementalTried = 0;
for (let n = 0; n < work.length; n++) {
  const job = work[n];
  const result = runMutation(job.m, n + 1, job.origin === 'initial' ? SAMPLE : SAMPLE + SAMPLE, job.origin);
  results.push(result);
  if (result.verdict === 'COMPILER_REJECTED' && supplementalTried < SAMPLE && pool.length) {
    work.push({ m: drawFromPool(pool, rand), origin: 'supplement' });
    supplementalTried += 1;
  }
}

const killed = results.filter(r => r.verdict === 'KILLED').length;
const survived = results.filter(r => r.verdict === 'SURVIVED');
const missed = results.filter(r => r.verdict === 'MISS').length;
const unscored = results.filter(r => r.verdict === 'UNSCORED');
const compilerRejected = results.filter(r => r.verdict === 'COMPILER_REJECTED');
const scored = killed + survived.length;
console.log(`\nrequested=${SAMPLE}  scored=${scored}  compiler_rejected=${compilerRejected.length}  supplemented=${supplementalTried}  killed=${killed}  survived=${survived.length}  miss=${missed}  unscored=${unscored.length}  attempted=${results.length}`);
if (killed + survived.length > 0) {
  console.log(`mutation score = ${((killed / (killed + survived.length)) * 100).toFixed(1)}% (N=${SAMPLE}, seed=${SEED}, operators=${OPERATOR_SET})`);
}
if (survived.length) {
  console.log('\nSURVIVORS — shipped code no test protects (report these; do not re-roll):');
  for (const s of survived) console.log(`  ${s.rel}:${s.lineNo + 1} [${s.op.name}]`);
  process.exitCode = 1;
}
if (unscored.length) {
  console.error('\nUNSCORED — no runnable candidate was tested:');
  for (const s of unscored) console.error(`  ${s.rel}:${s.lineNo + 1} [${s.op.name}] (${s.how})${s.detail ? `: ${s.detail}` : ''}`);
  process.exitCode = 2;
}
if (compilerRejected.length) {
  console.error('\nCOMPILER_REJECTED — recorded, then replaced only by later deterministic positions:');
  for (const s of compilerRejected) console.error(`  ${s.origin} ${s.rel}:${s.lineNo + 1} [${s.op.name}]\n${s.detail}`);
}
if (missed) {
  console.error(`\nMISS — ${missed} selected mutation(s) no longer applied; the sampled run is not complete.`);
  process.exitCode = 2;
}
if (scored < SAMPLE) {
  console.error(`\nINSUFFICIENT SCORED MUTANTS — requested ${SAMPLE}, scored ${scored}; compiler rejections only receive at most ${SAMPLE} later deterministic positions.`);
  process.exitCode = 2;
}
} finally {
  fs.rmSync(WORK, { recursive: true, force: true });
}
