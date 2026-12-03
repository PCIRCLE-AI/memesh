// ============================================================================
// AUTO-GENERATED from src/core/update-notice.ts — DO NOT EDIT BY HAND.
// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)
//
// Claude Code hooks import this committed copy instead of dist/, so the
// always-on capture path survives a missing or stale dist/ while staying
// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.
// ============================================================================
import fs from 'fs';
import path from 'path';
import { redactUserPaths } from './core-paths.js';
import { compareSemVerPrecedence, normalizeRegistryVersion, parseSemVer } from './semver.js';
export const UP_TO_DATE_REFRESH_MS = 60 * 60 * 1000;
export const UPGRADE_AVAILABLE_REFRESH_MS = 12 * 60 * 60 * 1000;
export const ANSWER_VALID_MS = 24 * 60 * 60 * 1000;
const JUST_UPGRADED_FILE = 'just-upgraded.json';
export function pruneExpiredRefreshMarkers(dir, currentVersion, nowMs) {
    let names;
    try {
        names = fs.readdirSync(dir);
    }
    catch {
        return;
    }
    const cutoff = nowMs - 7 * 86400_000;
    for (const name of names) {
        const previous = /^last-fresh-refresh\.([0-9A-Za-z.+-]+)\.lock$/.exec(name)?.[1];
        if (!previous || !isStrictlyOlder(previous, currentVersion))
            continue;
        const marker = path.join(dir, name);
        try {
            const stat = fs.lstatSync(marker);
            if (stat.isFile() && stat.nlink === 1 && stat.mtimeMs < cutoff
                && (typeof process.getuid !== 'function' || stat.uid === process.getuid())) {
                fs.unlinkSync(marker);
            }
        }
        catch { }
    }
}
export function staleRunningProcessNotice(runningVersion, packageJsonPath) {
    let onDisk;
    try {
        onDisk = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version;
    }
    catch {
        return null;
    }
    if (typeof onDisk !== 'string' || !onDisk || !isStrictlyOlder(runningVersion, onDisk))
        return null;
    return `[memesh update] This session started on v${runningVersion}, but v${onDisk} is now installed on disk. `
        + `Restart this session (or reconnect this MCP server, e.g. Claude Code's /reload-plugins) to use it.`;
}
export function isStrictlyOlder(a, b) {
    const current = parseSemVer(a);
    const next = parseSemVer(b);
    return current !== null && next !== null && compareSemVerPrecedence(current, next) < 0;
}
function parseIso(value) {
    if (typeof value !== 'string')
        return null;
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
}
function readJson(file) {
    try {
        if (!fs.existsSync(file))
            return null;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}
function writePrivateJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
    try {
        fs.chmodSync(file, 0o600);
    }
    catch { }
}
export function readJustUpgradedMarker(dir) {
    const raw = readJson(path.join(dir, JUST_UPGRADED_FILE));
    if (!raw)
        return null;
    const { from, to, at } = raw;
    if (typeof from !== 'string' || !from || typeof to !== 'string' || !to)
        return null;
    return { from, to, at: typeof at === 'string' ? at : '' };
}
export function writeJustUpgradedMarker(dir, from, to, now = new Date()) {
    writePrivateJson(path.join(dir, JUST_UPGRADED_FILE), { from, to, at: now.toISOString() });
}
export function clearJustUpgradedMarker(dir) {
    try {
        fs.unlinkSync(path.join(dir, JUST_UPGRADED_FILE));
    }
    catch { }
}
export function claimJustUpgradedMarker(dir) {
    const file = path.join(dir, JUST_UPGRADED_FILE);
    const taken = `${file}.claimed-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try {
        fs.renameSync(file, taken);
    }
    catch {
        return null;
    }
    const raw = readJson(taken);
    try {
        fs.unlinkSync(taken);
    }
    catch { }
    if (!raw)
        return null;
    const { from, to, at } = raw;
    if (typeof from !== 'string' || !from || typeof to !== 'string' || !to)
        return null;
    return { from, to, at: typeof at === 'string' ? at : '' };
}
function boundedReason(raw) {
    const oneLine = redactUserPaths(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return oneLine.length > 160 ? `${oneLine.slice(0, 157)}...` : oneLine;
}
function answerIsCurrent(currentVersion, cache, now) {
    if (!cache || cache.currentVersion !== currentVersion)
        return false;
    if (typeof cache.latestVersion !== 'string')
        return false;
    const latest = normalizeRegistryVersion(cache.latestVersion);
    if (latest === null)
        return false;
    if (cache.checkSucceeded === false && !isStrictlyOlder(currentVersion, latest))
        return false;
    const successAt = parseIso(cache.lastSuccessfulCheckAt);
    if (successAt === null)
        return false;
    return now.getTime() - successAt <= ANSWER_VALID_MS;
}
export function shouldRefreshUpdateCache(currentVersion, cache, now = new Date()) {
    if (!answerIsCurrent(currentVersion, cache, now))
        return true;
    const successAt = parseIso(cache.lastSuccessfulCheckAt);
    const age = now.getTime() - successAt;
    const upgrade = isStrictlyOlder(currentVersion, normalizeRegistryVersion(cache.latestVersion));
    return age > (upgrade ? UPGRADE_AVAILABLE_REFRESH_MS : UP_TO_DATE_REFRESH_MS);
}
export function resolveUpdateNotice(input) {
    const { dir, currentVersion, cache } = input;
    const now = input.now ?? new Date();
    if (input.updateCheckEnabled === false)
        return { kind: 'DISABLED', currentVersion };
    const markerDir = input.markerDir ?? dir;
    const marker = readJustUpgradedMarker(markerDir);
    if (marker) {
        if (marker.to === currentVersion) {
            return { kind: 'JUST_UPGRADED', currentVersion, from: marker.from, to: marker.to };
        }
        clearJustUpgradedMarker(markerDir);
    }
    if (!answerIsCurrent(currentVersion, cache, now)) {
        let reason = 'no update check has completed yet';
        let attempted = false;
        if (cache && cache.currentVersion === currentVersion) {
            attempted = parseIso(cache.lastSuccessfulCheckAt) !== null
                || (typeof cache.lastError === 'string' && cache.lastError.length > 0);
            if (typeof cache.lastError === 'string' && cache.lastError)
                reason = boundedReason(cache.lastError);
            else if (typeof cache.latestVersion === 'string' && normalizeRegistryVersion(cache.latestVersion) === null)
                reason = 'registry returned an invalid version';
            else if (attempted && cache.checkSucceeded === false)
                reason = 'the last update check failed';
            else if (parseIso(cache.lastSuccessfulCheckAt) !== null)
                reason = 'the last successful check is more than a day old';
        }
        return { kind: 'CHECK_FAILED', currentVersion, reason, attempted };
    }
    const latestVersion = normalizeRegistryVersion(cache.latestVersion);
    if (!isStrictlyOlder(currentVersion, latestVersion)) {
        return { kind: 'UP_TO_DATE', currentVersion, latestVersion };
    }
    return { kind: 'UPGRADE_AVAILABLE', currentVersion, latestVersion };
}
