import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigPath } from '../../src/core/config.js';
import { refreshPluginCache, removeRetiredConfigKeys } from '../../src/core/doctor-fixes.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

const { liveHostPids, verifyReleaseForPluginRepair } = vi.hoisted(() => ({
  liveHostPids: vi.fn(() => [] as number[] | null),
  verifyReleaseForPluginRepair: vi.fn(() => ({ ok: true as const, gitCommit: 'a'.repeat(40), releaseRoot: '/verified', cleanup: vi.fn() })),
}));
vi.mock('../../src/core/auto-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/auto-update.js')>()),
  liveHostPids,
  verifyReleaseForPluginRepair,
}));

describe('doctor automatic repairs', () => {
  let dir: string;
  let previousDir: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-doctor-fix-'));
    previousDir = process.env.MEMESH_DIR;
    process.env.MEMESH_DIR = dir;
  });

  afterEach(() => {
    if (previousDir === undefined) delete process.env.MEMESH_DIR;
    else process.env.MEMESH_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('backs up and removes only known retired top-level keys', () => {
    const original = {
      llm: { provider: 'local', apiKey: 'fixture-secret' },
      llmFallbacks: ['local'],
      embedder: { model: 'legacy' },
      language: 'zh-TW',
      transcriptMining: true,
      autoUpdate: 'patch',
      futureSetting: { keep: true },
    };
    fs.writeFileSync(getConfigPath(), `${JSON.stringify(original)}\n`, { mode: 0o600 });

    const result = removeRetiredConfigKeys();
    expect(result.changed).toBe(true);
    expect(result.removed).toEqual(['llm', 'llmFallbacks', 'embedder', 'language', 'transcriptMining']);
    expect(result.backupPath).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(result.backupPath!, 'utf8'))).toEqual(original);
    expect(JSON.parse(fs.readFileSync(getConfigPath(), 'utf8'))).toEqual({
      autoUpdate: 'patch', futureSetting: { keep: true },
    });
  });

  it('does nothing when there are no retired keys', () => {
    fs.writeFileSync(getConfigPath(), JSON.stringify({ autoCapture: true }));
    expect(removeRetiredConfigKeys()).toMatchObject({ changed: false, removed: [], backupPath: null });
  });
});

describe('the plugin cache repair', () => {
  let dir: string;
  let previousDir: string | undefined;
  let previousClaudeConfig: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-doctor-reinstall-'));
    previousDir = process.env.MEMESH_DIR;
    process.env.MEMESH_DIR = path.join(dir, 'data');
    previousClaudeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
    vi.mocked(execFileSync).mockReset();
    vi.mocked(spawnSync).mockReset();
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 1, output: [] } as never);
    liveHostPids.mockClear();
    verifyReleaseForPluginRepair.mockClear();
    liveHostPids.mockReturnValue([]);
    verifyReleaseForPluginRepair.mockReturnValue({ ok: true, gitCommit: 'a'.repeat(40), releaseRoot: '/verified', cleanup: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (previousDir === undefined) delete process.env.MEMESH_DIR;
    else process.env.MEMESH_DIR = previousDir;
    if (previousClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfig;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function stubEngine(name = 'engine'): string {
    const root = path.join(dir, name);
    fs.mkdirSync(path.join(root, 'dist', 'core'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'upgrade-plugin.sh'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(root, 'dist', 'core', 'auto-update.js'), 'updated');
    fs.writeFileSync(path.join(root, 'scripts', 'hooks', 'session-start.js'), 'updated');
    return root;
  }

  function stubCanonicalClaudeCache(version = '4.13.1'): string {
    const config = process.env.CLAUDE_CONFIG_DIR!;
    const root = path.join(config, 'plugins', 'cache', 'pcircle-memesh', 'memesh', version);
    fs.mkdirSync(path.join(root, 'dist', 'core'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'core', 'auto-update.js'), 'updated');
    fs.writeFileSync(path.join(root, 'scripts', 'hooks', 'session-start.js'), 'updated');
    fs.mkdirSync(path.join(config, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({
      plugins: { 'memesh@pcircle-memesh': [{ installPath: root, version, gitCommitSha: 'a'.repeat(40) }] },
    }));
    return root;
  }

  it('pins a source-verified release into the one canonical Claude cache', () => {
    const engine = stubEngine();
    stubCanonicalClaudeCache();
    const releaseRoot = stubEngine('verified');
    vi.stubEnv('MEMESH_UPGRADE_PLUGIN_SOURCE_ONLY', '1');
    verifyReleaseForPluginRepair.mockReturnValue({ ok: true, gitCommit: 'a'.repeat(40), releaseRoot, cleanup: vi.fn() });
    const result = refreshPluginCache(engine, 'claude-code');
    expect(result).toMatchObject({ host: 'claude-code', command: 'memesh update --reinstall', exitCode: 0, restartRequired: true });
    expect(result.output).toContain('source-verified release');
    expect(verifyReleaseForPluginRepair).toHaveBeenCalledWith(engine, '4.13.1');
    expect(vi.mocked(spawnSync).mock.calls).toHaveLength(1);
    expect(spawnSync).toHaveBeenCalledWith('bash', [path.join(engine, 'scripts', 'upgrade-plugin.sh')], expect.objectContaining({
      env: expect.objectContaining({
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
        MEMESH_UPGRADE_EXPECT_VERSION: '4.13.1',
        MEMESH_UPGRADE_PIN_COMMIT: 'a'.repeat(40),
        MEMESH_UPGRADE_REPAIR_ENTRY_SHA256: expect.stringMatching(/^[0-9a-f]{64}$/),
        MEMESH_UPGRADE_PLUGIN_SOURCE_ONLY: '0',
      }),
    }));
  });

  it('repairs missing runtime files without borrowing a runner from the selected cache or verified target package', () => {
    const engine = stubEngine();
    const target = stubCanonicalClaudeCache();
    const releaseRoot = stubEngine('verified');
    fs.unlinkSync(path.join(releaseRoot, 'scripts', 'upgrade-plugin.sh'));
    const updater = path.join(target, 'dist', 'core', 'auto-update.js');
    fs.unlinkSync(updater);
    vi.mocked(spawnSync).mockImplementationOnce(() => {
      fs.writeFileSync(updater, 'updated');
      return { status: 0, stdout: '', stderr: '', pid: 1, output: [] } as never;
    });
    verifyReleaseForPluginRepair.mockReturnValue({ ok: true, gitCommit: 'a'.repeat(40), releaseRoot, cleanup: vi.fn() });
    const result = refreshPluginCache(engine, 'claude-code');
    expect(result.exitCode).toBe(0);
    expect(spawnSync).toHaveBeenCalledWith('bash', [path.join(engine, 'scripts', 'upgrade-plugin.sh')], expect.anything());
  });

  it('requires an installed repair engine outside the selected cache', () => {
    const target = stubCanonicalClaudeCache();
    fs.writeFileSync(path.join(target, 'scripts', 'upgrade-plugin.sh'), '#!/usr/bin/env bash\n');
    expect(() => refreshPluginCache(path.join(dir, 'missing-engine'), 'claude-code')).toThrow(/current MeMesh installation has no/);
    expect(() => refreshPluginCache(target, 'claude-code')).toThrow(/separate MeMesh installation/);
    expect(verifyReleaseForPluginRepair).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('rejects a successful script exit that leaves stale bytes behind', () => {
    const releaseRoot = stubEngine();
    const target = stubCanonicalClaudeCache();
    fs.writeFileSync(path.join(target, 'scripts', 'hooks', 'session-start.js'), 'stale');
    verifyReleaseForPluginRepair.mockReturnValue({
      ok: true, gitCommit: 'a'.repeat(40), releaseRoot, cleanup: vi.fn(),
    });
    expect(() => refreshPluginCache(releaseRoot, 'claude-code')).toThrow(/did not read back/);
  });

  it('does not replace the cache while a live host is registered', () => {
    const engine = stubEngine();
    stubCanonicalClaudeCache();
    liveHostPids.mockReturnValue([123]);
    expect(() => refreshPluginCache(engine, 'claude-code')).toThrow(/host is still running/);
    expect(verifyReleaseForPluginRepair).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('does not guess when the registry names two cache targets', () => {
    const engine = stubEngine();
    stubCanonicalClaudeCache();
    const registry = path.join(process.env.CLAUDE_CONFIG_DIR!, 'plugins', 'installed_plugins.json');
    const parsed = JSON.parse(fs.readFileSync(registry, 'utf8'));
    parsed.plugins['memesh@pcircle-memesh'].push({ installPath: '/another/cache', version: '4.13.1' });
    fs.writeFileSync(registry, JSON.stringify(parsed));
    expect(() => refreshPluginCache(engine, 'claude-code')).toThrow(/does not identify one cache/);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('does not run an unproven release pin', () => {
    const engine = stubEngine();
    stubCanonicalClaudeCache();
    verifyReleaseForPluginRepair.mockReturnValue({ ok: false, reason: 'source not verified' } as never);
    expect(() => refreshPluginCache(engine, 'claude-code')).toThrow(/Could not verify/);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('leaves Codex cache repair explicit instead of routing it through the global engine', () => {
    expect(() => refreshPluginCache(path.join(dir, 'engine'), 'codex')).toThrow(/not repaired automatically/);
  });
});
