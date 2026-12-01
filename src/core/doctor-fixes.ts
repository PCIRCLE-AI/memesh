import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { findRetiredConfigKeys, getConfigPath, ConfigUnreadableError } from './config.js';
import { detectPluginHost, pluginHostConfigRoot, PLUGIN_REFRESH_COMMANDS } from './install-channel.js';
import { liveHostPids, startReinstall, updateControlDir, verifyReleaseForPluginRepair } from './auto-update.js';

export const CLAUDE_RELEASE_FILES = ['scripts/hooks/session-start.js', 'dist/core/auto-update.js'] as const;

export interface RetiredConfigCleanupResult {
  changed: boolean;
  removed: string[];
  backupPath: string | null;
  configPath: string;
}

/**
 * Remove only the retired top-level config keys, keeping a byte-for-byte
 * backup first. The dashboard uses this after an explicit user click; GET
 * routes never call it. Unknown and active keys are preserved verbatim.
 */
export function removeRetiredConfigKeys(): RetiredConfigCleanupResult {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    return { changed: false, removed: [], backupPath: null, configPath };
  }

  const original = fs.readFileSync(configPath, 'utf8');
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(original);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('top-level JSON value is not an object');
    }
    parsed = value as Record<string, unknown>;
  } catch {
    throw new ConfigUnreadableError(configPath);
  }

  const removed = findRetiredConfigKeys(parsed);
  if (removed.length === 0) {
    return { changed: false, removed: [], backupPath: null, configPath };
  }

  const dir = path.dirname(configPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(dir, `config.json.bak-${stamp}-${process.pid}-${randomBytes(3).toString('hex')}`);
  // Exclusive creation prevents an automatic repair from overwriting an
  // earlier recovery point.
  fs.writeFileSync(backupPath, original, { flag: 'wx', mode: 0o600 });
  try { fs.chmodSync(backupPath, 0o600); } catch { /* best effort */ }

  // Refuse to overwrite a file changed after the snapshot/backup was made.
  if (fs.readFileSync(configPath, 'utf8') !== original) {
    throw new Error(`Refusing to modify ${configPath}: it changed while the backup was being created.`);
  }

  for (const key of removed) delete parsed[key];
  const tempPath = `${configPath}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(parsed, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    try { fs.chmodSync(tempPath, 0o600); } catch { /* best effort */ }
    fs.renameSync(tempPath, configPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch { /* best effort */ }
    throw error;
  }
  return { changed: true, removed, backupPath, configPath };
}

export interface PluginRefreshResult {
  host: 'claude-code' | 'codex';
  command: string;
  exitCode: number;
  output: string;
  restartRequired: true;
}

/**
 * Whether a doctor repair failed because the current process cannot write the
 * required local file. This deliberately returns only a category: exception
 * messages and child-process stderr can contain usernames, paths, or command
 * details and must never become the Dashboard response.
 */
export function isDoctorFixPermissionError(error: unknown): boolean {
  const record = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown; stderr?: unknown; cause?: unknown }
    : null;
  if (record && typeof record.code === 'string' && ['EACCES', 'EPERM', 'EROFS'].includes(record.code)) {
    return true;
  }

  const detail = [
    record?.message,
    typeof record?.stderr === 'string' || Buffer.isBuffer(record?.stderr) ? String(record.stderr) : undefined,
  ].filter((value): value is string => typeof value === 'string').join('\n');
  if (/\b(?:EACCES|EPERM|EROFS)\b|permission denied|operation not permitted|read-only file system/i.test(detail)) {
    return true;
  }
  // upgrade-plugin.sh emits this only when the lock parent is absent or not
  // writable. A pre-existing lock has the distinct "could not acquire" text
  // and must remain an ordinary operation failure, not be misclassified.
  if (
    /could not create the upgrade lock at [^\n]+/i.test(detail)
    && /its parent must exist and be writable:/i.test(detail)
  ) return true;
  return record?.cause !== undefined && record.cause !== error
    ? isDoctorFixPermissionError(record.cause)
    : false;
}

/** The plugin host a doctor row names (the label it carries in its params). */
export function pluginHostFromDoctorCheck(check: { params?: Record<string, string | number> }): 'claude-code' | 'codex' {
  if (check.params?.host === 'Codex') return 'codex';
  if (check.params?.host === 'Claude Code') return 'claude-code';
  throw new Error('The plugin host for this repair is unknown; re-run memesh doctor first.');
}

/** The background updater acts on the running installation, not a discovered sibling. */
export function currentPluginCacheHost(
  packageRoot: string,
  packageVersion: string,
  check: { id: string; params?: Record<string, string | number> },
): 'claude-code' | 'codex' | null {
  if (check.id !== 'plugin-cache') return null;
  const host = pluginHostFromDoctorCheck(check);
  const cache = path.join(pluginHostConfigRoot(host), 'plugins', 'cache', 'pcircle-memesh', 'memesh');
  return detectPluginHost(packageRoot) === host
    && !path.relative(cache, path.dirname(packageRoot))
    && path.basename(packageRoot) === packageVersion ? host : null;
}

export function startPluginCacheReinstall(packageRoot: string, host: 'claude-code' | 'codex'): PluginRefreshResult {
  return { host, command: PLUGIN_REFRESH_COMMANDS[host], exitCode: 0, output: startReinstall(packageRoot).message, restartRequired: true };
}

/**
 * Repair a single, canonical Claude cache with a source-verified release pin.
 *
 * A global `memesh doctor` must never start its own updater for a diagnostic
 * about another install. Use this install's repair engine and source-verify
 * the selected release before replacing its cache.
 */
export function refreshPluginCache(packageRoot: string, host: 'claude-code' | 'codex'): PluginRefreshResult {
  if (host !== 'claude-code') {
    throw new Error('Codex plugin caches are not repaired automatically from this install; run the verified reinstall using the installed Codex plugin CLI.');
  }
  const target = uniqueCanonicalClaudeTarget();
  assertNoLiveHosts();
  const repairScript = path.join(packageRoot, 'scripts', 'upgrade-plugin.sh');
  if (!regularFile(repairScript)) throw new Error('The current MeMesh installation has no Claude cache repair script.');
  const engineFromTarget = path.relative(fs.realpathSync(target.installPath), fs.realpathSync(repairScript));
  if (!path.isAbsolute(engineFromTarget) && !engineFromTarget.startsWith('..' + path.sep)) {
    throw new Error('Run memesh doctor from a separate MeMesh installation to repair this Claude cache.');
  }

  const verified = verifyReleaseForPluginRepair(packageRoot, target.version);
  if (!verified.ok) throw new Error(`Could not verify the recorded ${target.version} release; the Claude cache was not changed (${verified.reason}).`);
  try {
    const current = uniqueCanonicalClaudeTarget();
    if (current.installPath !== target.installPath || current.registryFingerprint !== target.registryFingerprint) {
      throw new Error('The selected Claude cache changed while verifying the release; run doctor again.');
    }
    assertNoLiveHosts();
    const run = spawnSync('bash', [repairScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CLAUDE_CONFIG_DIR: target.configRoot,
        MEMESH_UPGRADE_PIN_COMMIT: verified.gitCommit,
        MEMESH_UPGRADE_EXPECT_VERSION: target.version,
        MEMESH_UPGRADE_REPAIR_ENTRY_SHA256: target.registryFingerprint,
        MEMESH_UPGRADE_PLUGIN_SOURCE_ONLY: '0',
      },
    });
    if (run.status !== 0 || run.error) throw new Error('The verified cache replacement did not complete.');
    const installed = uniqueCanonicalClaudeTarget();
    if (installed.installPath !== target.installPath || installed.commit !== verified.gitCommit
      || !criticalCacheFilesMatch(target.installPath, verified.releaseRoot)) {
      throw new Error('The Claude registry and runtime files did not read back as the verified release.');
    }
  } finally {
    verified.cleanup();
  }
  return {
    host,
    command: PLUGIN_REFRESH_COMMANDS[host],
    exitCode: 0,
    output: `Repaired the canonical Claude Code cache for ${target.version} from a source-verified release. Restart Claude Code before using it.`,
    restartRequired: true,
  };
}

function assertNoLiveHosts(): void {
  const live = liveHostPids(updateControlDir());
  if (live === null) throw new Error('Could not verify whether a MeMesh host is running; the Claude cache was not changed.');
  if (live.length > 0) throw new Error('A MeMesh host is still running; close it before repairing the Claude cache.');
}

interface ClaudeCacheTarget { configRoot: string; installPath: string; version: string; registryFingerprint: string; commit: unknown }

function regularFile(file: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch { return false; }
}

function criticalCacheFilesMatch(cache: string, release: string): boolean {
  try {
    return CLAUDE_RELEASE_FILES.every(relative => {
      const cached = path.join(cache, relative);
      return regularFile(cached) && fs.readFileSync(cached).equals(fs.readFileSync(path.join(release, relative)));
    });
  } catch { return false; }
}

/** Only the one registry entry at the host's canonical versioned path is repairable. */
function uniqueCanonicalClaudeTarget(): ClaudeCacheTarget {
  const configRoot = pluginHostConfigRoot('claude-code');
  const registryPath = path.join(configRoot, 'plugins', 'installed_plugins.json');
  let entries: unknown;
  try {
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as { plugins?: Record<string, unknown> };
    entries = registry.plugins?.['memesh@pcircle-memesh'];
  } catch {
    throw new Error('The Claude plugin registry is unreadable; the cache was not changed.');
  }
  if (!Array.isArray(entries) || entries.length !== 1) {
    throw new Error('The Claude plugin registry does not identify one cache to repair; the cache was not changed.');
  }
  const entry = entries[0];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('The Claude plugin registry entry is malformed; the cache was not changed.');
  }
  const record = entry as { installPath?: unknown; version?: unknown; gitCommitSha?: unknown };
  if (typeof record.installPath !== 'string' || typeof record.version !== 'string'
    || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(record.version)) {
    throw new Error('The Claude plugin registry has no canonical versioned cache target; the cache was not changed.');
  }
  const cacheRoot = path.join(configRoot, 'plugins', 'cache', 'pcircle-memesh', 'memesh');
  const installPath = path.resolve(record.installPath);
  if (installPath !== path.join(cacheRoot, record.version)) {
    throw new Error('The Claude plugin registry points outside its canonical cache target; the cache was not changed.');
  }
  try {
    const stat = fs.lstatSync(installPath);
    const realConfig = fs.realpathSync(configRoot);
    if (!stat.isDirectory() || fs.realpathSync(installPath) !== path.join(realConfig, path.relative(configRoot, installPath))) {
      throw new Error('not a canonical directory');
    }
  } catch {
    throw new Error('The canonical Claude plugin cache is missing or unsafe to replace; the cache was not changed.');
  }
  const registryFingerprint = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  return { configRoot, installPath, version: record.version, registryFingerprint, commit: record.gitCommitSha };
}
