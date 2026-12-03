/**
 * The gate that stops the dependency gate from passing by doing nothing.
 *
 * `scripts/check-consumer-audit.mjs` exists because `npm audit --omit=dev` run
 * in this repo measures a tree nobody installs: npm applies `overrides` only at
 * the install ROOT, so they change what this checkout resolves and change
 * nothing for a consumer. Measured — repo tree audits clean while a consumer
 * installing the packed tarball got 5 high-severity advisories.
 *
 * So the script packs, installs and audits THERE. Which introduces its own
 * failure mode: `npm audit` in a directory with no `node_modules` reports zero
 * vulnerabilities and exits 0. If the pack or install silently produced
 * nothing, the gate would report success having audited an empty directory —
 * the exact defect it was written to correct, one level down.
 *
 * The script guards against that by asserting the installed package is really
 * on disk before auditing. Nothing pinned the guard, so it was verified once by
 * hand and then trusted — which is how the original claim got made.
 *
 * This test stubs `npm` so that every step reports success while producing no
 * tree at all. The script must refuse to pass.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Feature: the consumer audit cannot pass on an empty tree', () => {
  let binDir: string;

  function writeInstalledConsumerNpm({ auditOutput, auditStatus = 0, auditStderr = '' }: { auditOutput: string; auditStatus?: number; auditStderr?: string }) {
    fs.writeFileSync(
      path.join(binDir, 'npm'),
      [
        '#!/bin/sh',
        '[ -n "$MEMESH_TEST_NPM_LOG" ] && printf "%s\\n" "$*" >> "$MEMESH_TEST_NPM_LOG"',
        'case "$1" in',
        '  pack) : > "fake-package-0.0.0.tgz"; echo "fake-package-0.0.0.tgz"; exit 0;;',
        '  install) mkdir -p "node_modules/@pcircle/memesh"; : > "node_modules/@pcircle/memesh/package.json"; exit 0;;',
        `  audit) printf '%s\\n' ${JSON.stringify(auditOutput)}; ${auditStderr ? `printf '%s\\n' ${JSON.stringify(auditStderr)} >&2; ` : ''}exit ${auditStatus};;`,
        '  *) exit 0;;',
        'esac',
        '',
      ].join('\n'),
    );
    fs.chmodSync(path.join(binDir, 'npm'), 0o755);
    fs.writeFileSync(
      path.join(binDir, 'npm.cmd'),
      [
        '@echo off',
        'if not "%MEMESH_TEST_NPM_LOG%"=="" echo %*>> "%MEMESH_TEST_NPM_LOG%"',
        'if "%~1"=="pack" (',
        '  type nul > fake-package-0.0.0.tgz',
        '  echo fake-package-0.0.0.tgz',
        '  exit /b 0',
        ')',
        'if "%~1"=="install" (',
        '  mkdir "node_modules\\@pcircle\\memesh" 2>nul',
        '  type nul > "node_modules\\@pcircle\\memesh\\package.json"',
        '  exit /b 0',
        ')',
        'if "%~1"=="audit" (',
        `  echo ${auditOutput}`,
        ...(auditStderr ? [`  echo ${auditStderr} 1>&2`] : []),
        `  exit /b ${auditStatus}`,
        ')',
        'exit /b 0',
        '',
      ].join('\r\n'),
    );
  }

  /**
   * A fake `npm` that succeeds at everything and installs nothing:
   *   pack    -> prints a tarball name AND creates the file (so the script's
   *              own existence check on the tarball passes)
   *   init    -> no-op
   *   install -> no-op, leaves no node_modules
   *   audit   -> "found 0 vulnerabilities", exit 0
   */
  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-fake-npm-'));

    // Both spellings. The script resolves `npm.cmd` on Windows and `npm`
    // elsewhere (scripts/lib/npm-bin.mjs), so the stub has to exist under
    // whichever name it will actually ask for.
    const sh = path.join(binDir, 'npm');
    fs.writeFileSync(
      sh,
      [
        '#!/bin/sh',
        'case "$1" in',
        '  pack) : > "fake-package-0.0.0.tgz"; echo "fake-package-0.0.0.tgz"; exit 0;;',
        '  audit) echo "found 0 vulnerabilities"; exit 0;;',
        '  *) exit 0;;',
        'esac',
        '',
      ].join('\n')
    );
    fs.chmodSync(sh, 0o755);

    fs.writeFileSync(
      path.join(binDir, 'npm.cmd'),
      [
        '@echo off',
        'if "%~1"=="pack" (',
        '  type nul > fake-package-0.0.0.tgz',
        '  echo fake-package-0.0.0.tgz',
        '  exit /b 0',
        ')',
        'if "%~1"=="audit" (',
        '  echo found 0 vulnerabilities',
        '  exit /b 0',
        ')',
        'exit /b 0',
        '',
      ].join('\r\n')
    );
  });

  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(path.join(repoRoot, 'fake-package-0.0.0.tgz'), { force: true });
  });

  it('exits non-zero when the install produced no package', () => {
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 120000,
    });

    // Zero here would mean the gate reported "no advisories reach a consumer"
    // after auditing an empty directory.
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}${res.stderr}`).toMatch(/did not install|nothing was audited/i);
  });

  it('uses a private npm cache instead of inheriting the caller cache', () => {
    const marker = path.join(binDir, 'npm-cache-seen');
    fs.writeFileSync(
      path.join(binDir, 'npm'),
      [
        '#!/bin/sh',
        'printf "%s" "$npm_config_cache" > "$MEMESH_TEST_CACHE_MARKER"',
        'case "$1" in',
        '  pack) : > "fake-package-0.0.0.tgz"; echo "fake-package-0.0.0.tgz"; exit 0;;',
        '  install) exit 0;;',
        '  audit) echo "found 0 vulnerabilities"; exit 0;;',
        '  *) exit 0;;',
        'esac',
        '',
      ].join('\n'),
    );
    fs.chmodSync(path.join(binDir, 'npm'), 0o755);
    fs.writeFileSync(
      path.join(binDir, 'npm.cmd'),
      [
        '@echo off',
        '> "%MEMESH_TEST_CACHE_MARKER%" echo %npm_config_cache%',
        'if "%~1"=="pack" (',
        '  type nul > fake-package-0.0.0.tgz',
        '  echo fake-package-0.0.0.tgz',
        '  exit /b 0',
        ')',
        'if "%~1"=="audit" echo found 0 vulnerabilities',
        'exit /b 0',
        '',
      ].join('\r\n'),
    );
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, MEMESH_TEST_CACHE_MARKER: marker },
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(res.status).not.toBe(0); // fake install is still intentionally rejected
    expect(fs.readFileSync(marker, 'utf8')).toMatch(/memesh-consumer-npm-cache-/);
  });

  it('terminates a hung npm command and reports a bounded failure', () => {
    fs.writeFileSync(
      path.join(binDir, 'npm'),
      ['#!/bin/sh', 'if [ "$1" = "pack" ]; then sleep 2; fi', 'exit 0', ''].join('\n'),
    );
    fs.chmodSync(path.join(binDir, 'npm'), 0o755);
    fs.writeFileSync(
      path.join(binDir, 'npm.cmd'),
      [
        '@echo off',
        'if "%~1"=="pack" powershell -NoProfile -NonInteractive -Command "Start-Sleep -Milliseconds 2000"',
        'exit /b 0',
        '',
      ].join('\r\n'),
    );
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        MEMESH_CONSUMER_AUDIT_TIMEOUT_MS: '50',
      },
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}${res.stderr}`).toMatch(/timed out|ETIMEDOUT/i);
    expect(`${res.stdout}${res.stderr}`).toContain('npm pack');
  });

  it('suppresses install-time audit/fund but accepts a complete final consumer audit', () => {
    const report = '{"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}}}';
    writeInstalledConsumerNpm({ auditOutput: report });
    const log = path.join(binDir, 'npm-commands');
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, MEMESH_TEST_NPM_LOG: log },
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('no high-or-worse advisories');
    const commands = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/);
    expect(commands).toContain('install --omit=dev --ignore-scripts --no-audit --no-fund ./fake-package-0.0.0.tgz');
    expect(commands.at(-1)).toBe('audit --omit=dev --audit-level=high --json');
  });

  it('does not call an incomplete npm audit failure a vulnerability finding', () => {
    writeInstalledConsumerNpm({ auditOutput: 'npm ERR! code EAI_AGAIN', auditStatus: 1 });
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = `${res.stdout}${res.stderr}`;
    expect(res.status).not.toBe(0);
    expect(output).toContain('could not complete during npm audit');
    expect(output).not.toContain('resolves high-or-worse advisories');
  });

  it('fails when the complete final consumer audit reports a high advisory', () => {
    const report = '{"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":1,"critical":0,"total":1}}}';
    writeInstalledConsumerNpm({ auditOutput: report, auditStatus: 1, auditStderr: 'npm notice simulated stderr' });
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('resolves high-or-worse advisories');
    expect(res.stderr).toContain(report);
  });

  it('rejects a pack report that is not one flat tarball file name', () => {
    fs.writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nif [ "$1" = "pack" ]; then echo nested/fake-package.tgz; fi\n');
    fs.chmodSync(path.join(binDir, 'npm'), 0o755);
    fs.writeFileSync(path.join(binDir, 'npm.cmd'), '@echo off\r\nif "%~1"=="pack" echo nested/fake-package.tgz\r\n');
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('non-file tarball name');
  });

  it('fails closed when npm exits non-zero but its JSON counts report no high advisory', () => {
    const report = '{"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}}}';
    writeInstalledConsumerNpm({ auditOutput: report, auditStatus: 1 });
    const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 120000,
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('exited non-zero without reporting a high-or-worse advisory');
    expect(res.stdout).not.toContain('no high-or-worse advisories');
  });

  it('reports a primary audit failure before a temporary-workspace EBUSY', () => {
    writeInstalledConsumerNpm({ auditOutput: 'npm ERR! code EAI_AGAIN', auditStatus: 1 });
    const trace = path.join(binDir, 'cleanup-trace');
    const preload = path.join(binDir, 'cleanup-ebusy.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const remove = fs.rmSync;',
      'let blocked = false;',
      'fs.rmSync = (target, ...args) => {',
      "  if (!blocked && path.basename(String(target)).startsWith('memesh-consumer-audit-')) {",
      '    blocked = true;',
      "    fs.writeFileSync(process.env.MEMESH_TEST_CLEANUP_TRACE, String(target));",
      "    throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });",
      '  }',
      '  return remove(target, ...args);',
      '};',
      "require('node:module').syncBuiltinESMExports();",
      '',
    ].join('\n'));
    try {
      const res = spawnSync('node', ['scripts/check-consumer-audit.mjs'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${preload}`.trim(),
          MEMESH_TEST_CLEANUP_TRACE: trace,
        },
        encoding: 'utf8',
        timeout: 120000,
      });
      const output = `${res.stdout}${res.stderr}`;
      expect(res.status).not.toBe(0);
      expect(output).toContain('could not complete during npm audit');
      expect(output).toContain('could not remove consumer audit workspace (EBUSY)');
      expect(output).not.toContain('resolves high-or-worse advisories');
    } finally {
      if (fs.existsSync(trace)) fs.rmSync(fs.readFileSync(trace, 'utf8'), { recursive: true, force: true });
    }
  });
});

describe('Feature: the only non-literal argument is checked, not trusted', () => {
  // On Windows npm can only be spawned through a command interpreter — Node
  // refuses to exec a `.cmd` without `shell: true` since CVE-2024-27980 — so
  // the tarball name `npm pack` prints is re-parsed by cmd.exe. It comes from
  // package name + version in a file we control, which is a reason to expect it
  // to be safe and not a reason to skip checking.
  it('accepts real tarball names and rejects interpreter syntax', async () => {
    const { assertSafeShellArg } = await import('../scripts/lib/npm-bin.mjs');

    expect(assertSafeShellArg('pcircle-memesh-4.2.11.tgz', 'x')).toBe(
      'pcircle-memesh-4.2.11.tgz'
    );
    expect(assertSafeShellArg('@pcircle/memesh-4.2.11.tgz', 'x')).toBeTruthy();

    // A Windows absolute path. This file asserted only REJECTIONS, so when the
    // allow-list turned out to have no `:`, nothing caught that
    // `smoke-packed-artifact.mjs` — which passes an absolute `os.tmpdir()` path
    // to `npm pack --pack-destination` and `npm install` — could not run on
    // Windows at all. An allow-list needs its accept side pinned too, or it
    // silently narrows until the thing it guards stops working.
    expect(assertSafeShellArg('C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\m\\p.tgz', 'x')).toBeTruthy();
    expect(assertSafeShellArg('/tmp/memesh-pack-smoke-a1/pcircle-memesh-4.2.11.tgz', 'x')).toBeTruthy();

    // Allow-list, not deny-list: `%` and `^` are cmd.exe syntax that a
    // POSIX-shaped deny-list would let through.
    for (const bad of [
      'a.tgz & calc',
      'a.tgz && whoami',
      'a.tgz | more',
      'a.tgz%PATH%',
      'a^.tgz',
      'a.tgz;id',
      '$(id).tgz',
      '`id`.tgz',
      'a b.tgz',
      '',
    ]) {
      expect(() => assertSafeShellArg(bad, 'x')).toThrow();
    }
  });

  it('the drive-letter colon did not open a hole', () => {
    // `:` was added for `C:\...`. cmd.exe gives it no meaning outside a drive
    // prefix, but the point of an allow-list is that widening it is deliberate
    // and bounded, so the metacharacters stay pinned next to the widening.
    return import('../scripts/lib/npm-bin.mjs').then(({ assertSafeShellArg }) => {
      for (const bad of ['a:b>c', 'a:b<c', 'a:b|c', 'a:b&c', 'a:b^c', 'a:b%PATH%', 'a: b']) {
        expect(() => assertSafeShellArg(bad, 'x'), bad).toThrow();
      }
    });
  });
});
