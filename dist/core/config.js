import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { memeshDir } from './paths.js';
import { removeGroupAndOtherAccess } from './file-mode.js';
import { CONFIG_FILE_MAX_BYTES, readConfigDocument } from './config-document.js';
export { SESSION_LIMIT_MIN, SESSION_LIMIT_MAX, isSessionLimitInRange } from './session-limit.js';
const CONFIG_KEYS = ['autoCapture', 'sessionLimit', 'autoUpdate', 'updateCheck', 'promptRecall', 'setupCompleted', 'briefing'];
export const RETIRED_CONFIG_KEYS = [
    'llm',
    'llmFallbacks',
    'embedder',
    'language',
    'transcriptMining',
];
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
export { CONFIG_FILE_MAX_BYTES } from './config-document.js';
function configDir() {
    return memeshDir();
}
function configFilePath() {
    return path.join(configDir(), 'config.json');
}
let lastConfigReadWarning = null;
function warnUnreadable(p, detail) {
    const key = `${p}::${detail}`;
    if (key === lastConfigReadWarning)
        return;
    lastConfigReadWarning = key;
    try {
        process.stderr.write(`[memesh config] ${p} exists but could not be read as a settings object (${detail}). ` +
            'Existing settings are ignored and will not be overwritten until the file is fixed.\n');
    }
    catch {
    }
}
function readRawConfigResult() {
    const p = configFilePath();
    if (!fs.existsSync(p))
        return { raw: {}, state: 'absent' };
    try {
        const document = readConfigDocument(p);
        if (document.kind === 'too_large')
            throw new Error(`config file exceeds the ${CONFIG_FILE_MAX_BYTES}-byte limit`);
        const parsed = JSON.parse(document.text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('top-level JSON value is not an object');
        }
        return { raw: parsed, state: 'ok' };
    }
    catch (error) {
        warnUnreadable(p, error instanceof Error ? error.message : String(error));
        return { raw: {}, state: 'unreadable' };
    }
}
function selectConfig(raw) {
    const config = {};
    if (typeof raw.autoCapture === 'boolean')
        config.autoCapture = raw.autoCapture;
    if (raw.sessionLimit !== undefined)
        config.sessionLimit = raw.sessionLimit;
    if (raw.autoUpdate === 'off' ||
        raw.autoUpdate === 'patch' ||
        raw.autoUpdate === 'minor' ||
        raw.autoUpdate === 'major') {
        config.autoUpdate = raw.autoUpdate;
    }
    if (typeof raw.updateCheck === 'boolean')
        config.updateCheck = raw.updateCheck;
    if (typeof raw.promptRecall === 'boolean')
        config.promptRecall = raw.promptRecall;
    if (typeof raw.setupCompleted === 'boolean')
        config.setupCompleted = raw.setupCompleted;
    if (raw.briefing !== undefined)
        config.briefing = raw.briefing;
    return config;
}
export function findRetiredConfigKeys(raw) {
    const present = new Set(Object.keys(raw));
    return RETIRED_CONFIG_KEYS.filter((key) => present.has(key));
}
export function readConfigResult() {
    const result = readRawConfigResult();
    return { config: selectConfig(result.raw), state: result.state };
}
export function readConfig() {
    return readConfigResult().config;
}
function writeRawConfig(raw) {
    const serialized = JSON.stringify(raw, null, 2);
    if (Buffer.byteLength(serialized) > CONFIG_FILE_MAX_BYTES) {
        throw new Error(`Updated config would exceed the ${CONFIG_FILE_MAX_BYTES}-byte limit; the file was not changed.`);
    }
    const dir = configDir();
    const p = configFilePath();
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    removeGroupAndOtherAccess(dir);
    let target = p;
    let mode = PRIVATE_FILE_MODE;
    let existing;
    try {
        existing = fs.lstatSync(p);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    if (existing) {
        if (existing.isSymbolicLink())
            target = fs.realpathSync(p);
        fs.accessSync(target, fs.constants.W_OK);
        mode = fs.statSync(target).mode & 0o700;
        removeGroupAndOtherAccess(p);
    }
    const temp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
        fs.writeFileSync(temp, serialized, { flag: 'wx', mode });
        fs.renameSync(temp, target);
    }
    finally {
        if (fs.existsSync(temp))
            fs.unlinkSync(temp);
    }
}
export class ConfigUnreadableError extends Error {
    constructor(p) {
        super(`Refusing to modify ${p}: the existing config could not be read, so saving ` +
            'would silently delete settings already in it. Fix or remove the file, then retry.');
        this.name = 'ConfigUnreadableError';
    }
}
export function updateConfig(partial) {
    const result = readRawConfigResult();
    if (result.state === 'unreadable')
        throw new ConfigUnreadableError(configFilePath());
    const raw = { ...result.raw };
    for (const key of CONFIG_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(partial, key))
            continue;
        const value = partial[key];
        if (value === undefined)
            delete raw[key];
        else
            raw[key] = value;
    }
    writeRawConfig(raw);
    return selectConfig(raw);
}
export function updateConfigInDir(dir, partial) {
    const saved = process.env.MEMESH_DIR;
    process.env.MEMESH_DIR = dir;
    try {
        return updateConfig(partial);
    }
    finally {
        if (saved === undefined)
            delete process.env.MEMESH_DIR;
        else
            process.env.MEMESH_DIR = saved;
    }
}
export function getConfigDir() {
    return configDir();
}
export function getConfigPath() {
    return configFilePath();
}
//# sourceMappingURL=config.js.map