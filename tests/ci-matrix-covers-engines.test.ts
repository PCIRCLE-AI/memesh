/**
 * Every Node version CI runs must be one the package claims to support, and the
 * floor it claims must actually be run.
 *
 * `package.json` `engines.node` is a promise to strangers; the CI matrix is the
 * only thing that checks the promise. Nothing held the two together, so they
 * could drift in either direction, and both directions are silent:
 *
 *   - matrix BELOW the floor — CI proves the suite passes on a runtime we tell
 *     users not to use, and `npm install` warns EBADENGINE on the very runtime
 *     that produced the green tick. This was the live state before the floor
 *     moved to 22.5.0: three `node-version: '20'` jobs, one of them the publish
 *     path, which would have run `prepublishOnly` -> `verify:release` (npm pack,
 *     install into a consumer tree, audit) on an unsupported runtime.
 *   - matrix ABOVE the floor — we claim 22.5 and test only 24 and 26, so the
 *     oldest runtime any user is entitled to run is the one runtime nobody runs.
 *
 * Both cases are checked. Checking only the first would pass on a matrix that
 * dropped the floor leg entirely, which is the more likely accident: legs get
 * removed for wall-clock, floors get raised deliberately.
 *
 * The workflows are read as text, not parsed as YAML — this repository has no
 * YAML parser and one test is not a reason to add a dependency. Text matching
 * fails open by nature, so every extraction below asserts it found something
 * before it asserts anything about what it found. A regex that silently matches
 * nothing would leave "all zero legs satisfy the floor" as a green test, which
 * is the same defect as a gate that passes on an empty input.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'fs';
import os from 'node:os';
import path from 'path';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = path.join(repoRoot, '.github', 'workflows');

/** The major version in a `>=X.Y.Z` engines range. */
function declaredFloor(): { range: string; versions: string[] } {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  };
  const range = pkg.engines?.node;
  expect(range, 'package.json declares no engines.node').toBeTypeOf('string');
  const versions = (range as string).split('||').map((part) => part.trim());
  expect(
    versions.every((part) => /^\^\d+\.\d+\.\d+$/.test(part)),
    `engines.node is "${range}"; expected a union of full caret versions`
  ).toBe(true);
  return { range: range as string, versions: versions.map((version) => version.slice(1)) };
}

/**
 * Every Node version any workflow pins, as `{ file, where, major }`.
 *
 * Two shapes: the build matrix's `node: ['22', '24']` plus its `include:`
 * entries, and the standalone jobs' `node-version: '22'`.
 */
function pinnedNodeVersions(): Array<{ file: string; where: string; version: string }> {
  const found: Array<{ file: string; where: string; version: string }> = [];
  const files = fs.readdirSync(workflowDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
  expect(files.length, 'no workflow files found — did .github/workflows move?').toBeGreaterThan(0);

  for (const file of files) {
    const text = fs.readFileSync(path.join(workflowDir, file), 'utf8');

    // `node: ['22', '24']` — the matrix list.
    for (const m of text.matchAll(/^\s*node:\s*\[([^\]]*)\]/gm)) {
      for (const raw of m[1].split(',')) {
        const version = raw.trim().replace(/^['"]|['"]$/g, '');
        if (version === '') continue;
        found.push({ file, where: `matrix node: [… ${version} …]`, version });
      }
    }

    // `node: '26'` — a matrix `include:` entry.
    for (const m of text.matchAll(/^\s*-?\s*node:\s*['"](\d[^'"]*)['"]\s*$/gm)) {
      found.push({ file, where: `matrix include node: '${m[1]}'`, version: m[1] });
    }

    // `node-version: '22'` — a standalone job. Skips `${{ matrix.node }}`.
    for (const m of text.matchAll(/^\s*node-version:\s*['"]?(\d[^'"\s]*)['"]?\s*$/gm)) {
      found.push({ file, where: `node-version: '${m[1]}'`, version: m[1] });
    }
  }
  return found;
}

function classifyBody(): string {
  const workflow = fs.readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8');
  const start = workflow.indexOf('      - name: Classify static-only PRs conservatively\n');
  expect(start, 'classifier step is missing').toBeGreaterThanOrEqual(0);
  const marker = '        run: |\n';
  const bodyStart = workflow.indexOf(marker, start);
  const bodyEnd = workflow.indexOf('\n      - name: ', bodyStart);
  expect(bodyStart, 'classifier has no run body').toBeGreaterThanOrEqual(0);
  expect(bodyEnd, 'classifier is not followed by another step').toBeGreaterThan(bodyStart);
  return workflow.slice(bodyStart + marker.length, bodyEnd).split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

function classifierResult(body: string, eventName: string, mutate?: (dir: string) => void, prepare?: (dir: string) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-ci-scope-'));
  try {
    git(dir, ['init', '-q']);
    git(dir, ['config', 'user.email', 'ci@example.test']);
    git(dir, ['config', 'user.name', 'CI fixture']);
    fs.mkdirSync(path.join(dir, 'docs', 'images'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), 'base\n');
    fs.writeFileSync(path.join(dir, 'docs', 'example.py'), 'print(1)\n');
    fs.writeFileSync(path.join(dir, 'docs', 'removed.md'), 'base\n');
    fs.writeFileSync(path.join(dir, 'docs', 'run.md'), 'base\n');
    fs.writeFileSync(path.join(dir, 'src', 'product.ts'), 'export const product = 1;\n');
    prepare?.(dir);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'base']);
    const base = git(dir, ['rev-parse', 'HEAD']);
    if (mutate) {
      mutate(dir);
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-qm', 'candidate']);
    }
    const head = git(dir, ['rev-parse', 'HEAD']);
    const output = path.join(dir, 'output');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', body], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, EVENT_NAME: eventName, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
    });
    expect(result.status, result.stderr).toBe(0);
    return fs.readFileSync(output, 'utf8').trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('the CI matrix and engines.node cannot drift apart', () => {
  it('pins no Node version below the floor the package declares', () => {
    const floor = declaredFloor();
    const pins = pinnedNodeVersions();

    // Without this, a regex that matched nothing would make the loop below
    // vacuous and this test would pass on a workflow directory of empty files.
    expect(pins.length, 'no Node version was extracted from any workflow — the patterns stopped matching').toBeGreaterThanOrEqual(5);

    for (const pin of pins) {
      expect(pin.version, `${pin.file} ${pin.where} must pin a complete version`).toMatch(/^\d+\.\d+\.\d+$/);
      const have = pin.version.split('.').map(Number);
      const minimum = floor.versions.map((version) => version.split('.').map(Number)).find((version) => version[0] === have[0]);
      expect(minimum, `${pin.file} ${pin.where} is outside ${floor.range}`).toBeDefined();
      expect(have[1] > minimum![1] || (have[1] === minimum![1] && have[2] >= minimum![2]), `${pin.file} ${pin.where} is below ${floor.range}`).toBe(true);
    }
  });

  it('actually runs the floor it declares', () => {
    const floor = declaredFloor();
    const pins = pinnedNodeVersions();
    const buildPins = pins.filter((pin) => pin.file === 'ci.yml').map((pin) => pin.version);
    for (const version of floor.versions) expect(buildPins, `CI must run declared floor ${version}`).toContain(version);
    expect(floor.versions).toContain(fs.readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8').trim());
    const workflow = fs.readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8');
    expect(workflow).toMatch(/os:\s*macos-latest\s*\n\s*node:\s*['"]26\.13\.1['"]/);
  });

  it('keeps classification inside existing jobs rather than creating a prerequisite check', () => {
    const workflow = fs.readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8');
    expect(workflow).not.toContain('classify-pr-scope:');
    expect(workflow).toContain("steps.scope.outputs.full_matrix == 'true' || (runner.os == 'Linux' && matrix.major == '24')");
  });

  it('runs static release checks once while retaining every platform runtime gate', () => {
    const workflow = fs.readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8');
    expect(workflow).toContain("runner.os == 'Linux' && matrix.major == '24'");
    expect(workflow).toContain('run: npm run verify:release:static');
    expect(workflow).toContain('run: npm run verify:release:runtime');
    expect(workflow).toContain("!cancelled() && steps.build_source.outcome == 'success'");
    expect(workflow).toContain("runner.os == 'Windows' && steps.build_source.outcome == 'success' && steps.test_suite.outcome != 'success'");
    expect(workflow).not.toContain('Diagnose Windows messages entry timeout');
  });
});

describe.skipIf(process.platform === 'win32')('the CI static-only classifier', () => {
  it('runs the workflow body against synthetic Git candidates and fails closed', () => {
    const body = classifyBody();
    expect(classifierResult(body, 'pull_request', (dir) => fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n'))).toBe('full_matrix=false');
    expect(classifierResult(body, 'pull_request', (dir) => {
      fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n');
      fs.writeFileSync(path.join(dir, 'src', 'product.ts'), 'export const product = 2;\n');
    })).toBe('full_matrix=true');
    expect(classifierResult(body, 'pull_request', (dir) => fs.writeFileSync(path.join(dir, 'docs', 'example.py'), 'print(2)\n'))).toBe('full_matrix=true');
    expect(classifierResult(body, 'pull_request', (dir) => fs.unlinkSync(path.join(dir, 'docs', 'removed.md')))).toBe('full_matrix=true');
    expect(classifierResult(body, 'pull_request', (dir) => fs.chmodSync(path.join(dir, 'docs', 'run.md'), 0o755))).toBe('full_matrix=true');
    expect(classifierResult(body, 'pull_request', (dir) => fs.chmodSync(path.join(dir, 'docs', 'run.md'), 0o644), (dir) => fs.chmodSync(path.join(dir, 'docs', 'run.md'), 0o755))).toBe('full_matrix=true');
    expect(classifierResult(body, 'pull_request')).toBe('full_matrix=true');
    expect(classifierResult(body, 'push', (dir) => fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n'))).toBe('full_matrix=true');
  });
});
