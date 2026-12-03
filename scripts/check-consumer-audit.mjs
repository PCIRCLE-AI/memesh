import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { npmSync, assertSafeShellArg, envWithNpmCache } from './lib/npm-bin.mjs';

/**
 * Audit the dependency tree a CONSUMER resolves, not the one this repo has.
 *
 * `npm audit --omit=dev` run here measures the repo's own `node_modules`, which
 * is not what anyone installing `@pcircle/memesh` gets. The difference is not
 * academic: npm applies `overrides` only at the install ROOT, so the overrides
 * in this package.json change what this repo tests and change nothing at all
 * for a consumer. Measured — repo tree resolves sharp 0.35.3 / adm-zip 0.6.0
 * and audits clean; a consumer installing the packed tarball resolves sharp
 * 0.34.5 / adm-zip 0.5.18 and gets 5 high-severity advisories.
 *
 * A gate that reports success against a tree nobody installs is the same
 * defect this release exists to correct — the published benchmark scored a
 * reimplementation instead of the shipped code. So this gate packs the
 * tarball, installs it the way a user does, and audits THERE.
 *
 * `--ignore-scripts` on the install: native modules do not need to build for
 * `npm audit` to resolve the tree, and skipping them keeps the gate fast and
 * usable on any CI runner.
 *
 * Exit 0 = no high-or-worse advisory reaches a consumer. Exit 1 = one does.
 */
const AUDIT_LEVEL = 'high';
const repoRoot = process.cwd();
const configuredTimeout = Number(process.env.MEMESH_CONSUMER_AUDIT_TIMEOUT_MS);
const npmTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
  ? configuredTimeout
  : 180_000;

let workDir;
let npmCacheDir;
let tarballPath;
let phase = 'preparing the consumer audit';
let phaseStartedAt = Date.now();

function npmOptions(options = {}) {
  return {
    ...options,
    timeout: options.timeout ?? npmTimeoutMs,
    killSignal: options.killSignal ?? 'SIGTERM',
    // Never inherit the caller's npm cache, under any spelling (see npm-bin.mjs).
    env: envWithNpmCache(npmCacheDir),
  };
}

function inPhase(name, action) {
  phase = name;
  phaseStartedAt = Date.now();
  return action();
}

function cleanup() {
  const failures = [];
  for (const { label, target, options } of [
    { label: 'packed tarball', target: tarballPath, options: { force: true } },
    { label: 'consumer audit workspace', target: workDir, options: { recursive: true, force: true } },
    { label: 'consumer audit npm cache', target: npmCacheDir, options: { recursive: true, force: true } },
  ]) {
    if (!target) continue;
    try {
      fs.rmSync(target, options);
    } catch (error) {
      failures.push({ label, target, error });
    }
  }
  return failures;
}

function parseAuditReport(output) {
  let report;
  try {
    report = JSON.parse(String(output));
  } catch {
    throw new Error('npm audit did not produce a JSON report');
  }
  const counts = report?.metadata?.vulnerabilities;
  const levels = ['info', 'low', 'moderate', 'high', 'critical', 'total'];
  if (!counts || typeof counts !== 'object' || levels.some(level => !Number.isInteger(counts[level]) || counts[level] < 0)) {
    throw new Error('npm audit did not produce a complete vulnerability summary');
  }
  return { counts, output: String(output) };
}

function runAudit() {
  return inPhase('npm audit', () => {
    try {
      return { ...parseAuditReport(npmSync(['audit', '--omit=dev', `--audit-level=${AUDIT_LEVEL}`, '--json'], npmOptions({
        cwd: workDir,
        encoding: 'utf8',
      }))), exitedNonzero: false };
    } catch (error) {
      // npm exits 1 when the JSON report contains advisories at the selected
      // level. A transport/configuration error is not an advisory report.
      const output = error?.stdout ?? '';
      try {
        return { ...parseAuditReport(output), exitedNonzero: true };
      } catch {
        throw error;
      }
    }
  });
}

let cleanAudit = false;
try {
  // Never inherit a maintainer's global npm cache. It may be root-owned (or
  // contain stale metadata), turning a release gate into an opaque exit 255
  // before it reaches the consumer install/audit it claims to measure.
  npmCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-consumer-npm-cache-'));
  const packOut = inPhase('npm pack', () => npmSync(['pack', '--silent'], {
    cwd: repoRoot,
    encoding: 'utf8',
    ...npmOptions(),
  })).trim();
  // Split on CRLF too — npm's stdout on Windows ends lines with \r\n, and a
  // trailing \r would corrupt both the path join and the validation below.
  //
  // The one argument below that is not a literal from this file. On Windows the
  // install runs through a command interpreter, so it is validated rather than
  // trusted — npm derives the name from package name + version, but "derived
  // from a file we control" is not the same as "checked".
  const tarball = assertSafeShellArg(
    packOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop(),
    'the tarball name npm pack reported'
  );
  if (!/^[^/\\]+\.tgz$/.test(tarball)) {
    throw new Error(`npm pack reported a non-file tarball name: ${JSON.stringify(tarball)}`);
  }
  tarballPath = path.join(repoRoot, tarball);

  if (!fs.existsSync(tarballPath)) {
    console.error(`✗ npm pack reported "${tarball}" but no such file exists — cannot audit what ships`);
  } else {
    inPhase('preparing the consumer workspace', () => {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-consumer-audit-'));
      fs.copyFileSync(tarballPath, path.join(workDir, tarball));
      fs.unlinkSync(tarballPath);
      tarballPath = undefined;
    });

    inPhase('npm init', () => npmSync(['init', '-y'], npmOptions({ cwd: workDir, stdio: 'ignore' })));
    // The final audit below is the only security assertion. Suppress npm's
    // install-time audit/fund side work so it cannot duplicate that network
    // request or obscure which operation actually failed.
    inPhase('npm install', () => npmSync(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', `./${tarball}`], npmOptions({
      cwd: workDir,
      stdio: 'ignore',
    })));

    // Prove the install actually produced a tree. Auditing an empty directory
    // reports zero vulnerabilities, which would make this gate pass by doing
    // nothing — the exact failure mode it exists to prevent.
    const installedPkg = path.join(workDir, 'node_modules', '@pcircle', 'memesh', 'package.json');
    if (!fs.existsSync(installedPkg)) {
      console.error('✗ the packed tarball did not install — nothing was audited');
    } else {
      const audit = runAudit();
      if (audit.counts.high + audit.counts.critical > 0) {
        console.error(
          `✗ a consumer installing this package resolves ${AUDIT_LEVEL}-or-worse advisories.\n` +
            `  This is what users get, not what this repo's node_modules has — npm applies\n` +
            '  `overrides` only at the install root, so they do not reach consumers.\n'
        );
        console.error(audit.output);
      } else if (audit.exitedNonzero) {
        throw new Error('npm audit exited non-zero without reporting a high-or-worse advisory');
      } else {
        cleanAudit = true;
      }
    }
  }
} catch (error) {
  const timedOut = error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM';
  console.error(`✗ consumer audit could not complete during ${phase} after ${Date.now() - phaseStartedAt} ms${timedOut ? ' (npm command timed out)' : ''}: ${error instanceof Error ? error.message : String(error)}`);
}

const cleanupFailures = cleanup();
for (const { label, target, error } of cleanupFailures) {
  const code = error?.code ? ` (${error.code})` : '';
  console.error(`✗ could not remove ${label}${code}: ${target}`);
}
if (cleanAudit && cleanupFailures.length === 0) {
  console.log(`✓ consumer install has no ${AUDIT_LEVEL}-or-worse advisories`);
  process.exit(0);
}
process.exit(1);
