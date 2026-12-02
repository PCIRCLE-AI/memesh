#!/usr/bin/env node
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { randomBytes, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import { openDatabase, closeDatabase, getDatabase, failureMessage, } from '../../db.js';
import { remember, recallWithConflicts, forget, exportMemories, importMemories, learn, shownEntity, } from '../../core/operations.js';
import { KnowledgeGraph } from '../../knowledge-graph.js';
import { MEMORY_DATA_NOTICE } from '../../core/work-topology.js';
import { readConfig, updateConfig, } from '../../core/config.js';
import { SESSION_LIMIT_MIN, SESSION_LIMIT_MAX } from '../../core/session-limit.js';
import { AGENT_SCOPE_ID_MAX_LENGTH } from '../../core/agent-scope-id.js';
import { BRIEFING_LEVELS } from '../../core/briefing-level.js';
import { currentPluginCacheHost, isDoctorFixPermissionError, removeRetiredConfigKeys, startPluginCacheReinstall } from '../../core/doctor-fixes.js';
import { computePatterns } from '../../core/patterns.js';
import { computeAnalytics, computePmAnalytics } from '../../core/analytics.js';
import { computeStats } from '../../core/stats.js';
import { computeProjects } from '../../core/projects.js';
import { getTaskState } from '../../core/task-state-store.js';
import { readBriefingIndex } from '../../core/briefing.js';
import { INDEX_STALE_DAYS } from '../../core/briefing-index.js';
import { RememberSchema as RememberBody, RecallSchema as RecallBody, ForgetSchema as ForgetBody, ExportSchema as ExportBody, ImportSchema as ImportBody, HttpLearnSchema as LearnBody, WhySchema as WhyBody, UserPatternsSchema, } from '../schemas.js';
import { checkForUpdate, getLastUpdateCheck, getUpdateCheck } from '../../core/version-check.js';
import { getCurrentInstallChannel, getInstallChannelSupport } from '../../core/install-channel.js';
import { getDbPath, getMemeshDirFromDbPath, redactTextValues, redactUserPaths } from '../../core/paths.js';
import { removeGroupAndOtherAccess } from '../../core/file-mode.js';
import { makeWindowsPathsPrivate, verifyWindowsPathsPrivate } from '../../core/windows-permissions.js';
import { databaseOpenFailureReport } from '../../core/database-diagnosis.js';
import { assertNodeSupported, isUnsupportedNode } from '../../storage/sqlite.js';
import { RETIRED_ROUTES } from './retired-routes.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const packageJsonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json');
const packageRoot = path.dirname(packageJsonPath);
const packageVersion = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version ?? '0.0.0';
const app = express();
export function isLoopbackRequest(req) {
    const ip = req.ip ?? '';
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => isLoopbackRequest(req),
    handler: (_req, res) => {
        res.status(429).json({
            success: false,
            errorCode: 'rate.limited',
            error: 'Too many requests in a short time. Wait a moment and try again.',
        });
    },
});
let remoteToken = null;
const serverAuthRequired = new WeakMap();
function memeshDir() {
    return getMemeshDirFromDbPath();
}
function windowsTokenEntry(file, directory, expected) {
    const entry = fs.lstatSync(file, { bigint: true });
    if (entry.ino === 0n || entry.isSymbolicLink() || !(directory ? entry.isDirectory() : entry.isFile())
        || path.relative(file, fs.realpathSync(file)) !== ''
        || (expected && (entry.dev !== expected.dev || entry.ino !== expected.ino))) {
        throw new Error(`Unsafe or changed remote token path: ${file}.`);
    }
    return entry;
}
function removeWindowsTokenStage(file, owned) {
    try {
        windowsTokenEntry(file, owned.isDirectory(), owned);
        if (owned.isDirectory())
            fs.rmdirSync(file);
        else
            fs.unlinkSync(file);
    }
    catch { }
}
function prepareWindowsTokenDirectory(directory) {
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
        const parent = path.dirname(directory);
        for (let ancestor = parent;; ancestor = path.dirname(ancestor)) {
            const entry = fs.lstatSync(ancestor, { throwIfNoEntry: false });
            if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
                throw new Error(`Unsafe remote token parent: ${ancestor}.`);
            }
            if (path.dirname(ancestor) === ancestor)
                break;
        }
        fs.mkdirSync(parent, { recursive: true });
        windowsTokenEntry(parent, true);
        const staged = fs.mkdtempSync(path.join(parent, '.remote-token-dir-'));
        const owned = windowsTokenEntry(staged, true);
        try {
            makeWindowsPathsPrivate([staged]);
            windowsTokenEntry(staged, true, owned);
            if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
                try {
                    fs.renameSync(staged, directory);
                }
                catch (error) {
                    if (!fs.lstatSync(directory, { throwIfNoEntry: false }))
                        throw error;
                }
            }
        }
        finally {
            removeWindowsTokenStage(staged, owned);
        }
    }
    const owned = windowsTokenEntry(directory, true);
    verifyWindowsPathsPrivate([directory]);
    return windowsTokenEntry(directory, true, owned);
}
function loadWindowsToken(file) {
    const directory = path.dirname(file);
    const root = prepareWindowsTokenDirectory(directory);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        const staged = path.join(directory, `.remote-token-${randomBytes(8).toString('hex')}`);
        const fd = fs.openSync(staged, 'wx', 0o600);
        let owned;
        try {
            let value;
            try {
                owned = fs.fstatSync(fd, { bigint: true });
                windowsTokenEntry(staged, false, owned);
                makeWindowsPathsPrivate([staged]);
                windowsTokenEntry(directory, true, root);
                if (windowsTokenEntry(staged, false, owned).nlink !== 1n)
                    throw new Error('Remote token stage has another link.');
                value = randomBytes(32).toString('hex');
                fs.writeFileSync(fd, value + '\n');
            }
            finally {
                fs.closeSync(fd);
            }
            windowsTokenEntry(staged, false, owned);
            try {
                fs.linkSync(staged, file);
                return { value, freshlyCreated: true };
            }
            catch (error) {
                if (error.code !== 'EEXIST')
                    throw error;
            }
        }
        finally {
            if (owned)
                removeWindowsTokenStage(staged, owned);
        }
    }
    const owned = windowsTokenEntry(file, false);
    const fd = fs.openSync(file, 'r');
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (opened.dev !== owned.dev || opened.ino !== owned.ino)
            throw new Error(`Remote token path changed: ${file}.`);
        verifyWindowsPathsPrivate([file]);
        windowsTokenEntry(directory, true, root);
        windowsTokenEntry(file, false, owned);
        return { value: fs.readFileSync(fd, 'utf8').trim(), freshlyCreated: false };
    }
    finally {
        fs.closeSync(fd);
    }
}
function requireUsableFileToken(value, tokenPath) {
    if (value.length < 16) {
        throw new Error(`Existing ${tokenPath} is too short (<16 chars). Delete it and restart memesh-http to regenerate.`);
    }
}
export function loadOrCreateRemoteToken() {
    const fromEnv = process.env.MEMESH_REMOTE_TOKEN;
    const tokenPath = path.join(memeshDir(), 'remote-token');
    if (fromEnv && fromEnv.length >= 16) {
        return { token: Buffer.from(fromEnv, 'utf8'), freshlyCreated: false, source: 'env', envIgnored: false, tokenPath };
    }
    const envIgnored = fromEnv !== undefined && fromEnv !== '';
    if (process.platform === 'win32') {
        const { value, freshlyCreated } = loadWindowsToken(path.resolve(tokenPath));
        requireUsableFileToken(value, tokenPath);
        return { token: Buffer.from(value, 'utf8'), freshlyCreated, source: 'file', envIgnored, tokenPath };
    }
    const dir = memeshDir();
    fs.mkdirSync(dir, { recursive: true });
    removeGroupAndOtherAccess(dir);
    const generated = randomBytes(32).toString('hex');
    try {
        const fd = fs.openSync(tokenPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
            fs.writeFileSync(fd, generated + '\n');
        }
        finally {
            fs.closeSync(fd);
        }
        try {
            fs.chmodSync(tokenPath, 0o600);
        }
        catch { }
        return { token: Buffer.from(generated, 'utf8'), freshlyCreated: true, source: 'file', envIgnored, tokenPath };
    }
    catch (err) {
        if (err?.code !== 'EEXIST')
            throw err;
    }
    const value = fs.readFileSync(tokenPath, 'utf8').trim();
    requireUsableFileToken(value, tokenPath);
    removeGroupAndOtherAccess(tokenPath);
    return { token: Buffer.from(value, 'utf8'), freshlyCreated: false, source: 'file', envIgnored, tokenPath };
}
export function remoteTokenStartupNotice(load) {
    if (load.freshlyCreated) {
        const permissions = process.platform === 'win32' ? 'restricted Windows access' : 'mode 600';
        return (`\nMeMesh HTTP: bearer token generated for remote access.\n` +
            (load.envIgnored ? `  MEMESH_REMOTE_TOKEN is shorter than 16 characters and was ignored.\n` : '') +
            `  Token file: ${load.tokenPath} (${permissions})\n` +
            `  Use header: Authorization: Bearer <token>\n` +
            `  Rotate by deleting ${load.tokenPath} and restarting.\n` +
            `  Override: set MEMESH_REMOTE_TOKEN (at least 16 characters).\n\n`);
    }
    return (`MeMesh HTTP: remote bind requires Authorization: Bearer <token>. ` +
        `Token loaded from ${load.source === 'env' ? 'MEMESH_REMOTE_TOKEN' : load.tokenPath}.\n` +
        (load.envIgnored ? `  MEMESH_REMOTE_TOKEN is shorter than 16 characters and was ignored.\n` : ''));
}
function constantTimeEquals(a, b) {
    const max = Math.max(a.length, b.length);
    const aPad = Buffer.alloc(max);
    const bPad = Buffer.alloc(max);
    a.copy(aPad);
    b.copy(bPad);
    const eq = timingSafeEqual(aPad, bPad);
    return eq && a.length === b.length;
}
const CROSS_SITE_REFUSAL = {
    success: false,
    errorCode: 'auth.cross-origin',
    error: 'Cross-site requests are not accepted by the MeMesh API.',
    hint: 'Scripts should call the API directly (no Origin header) or use the CLI.',
};
function sameSiteOnly(req, res, next) {
    const ownerServer = req.socket.server;
    const requiresAuth = ownerServer ? (serverAuthRequired.get(ownerServer) ?? false) : false;
    const hostHeader = req.headers.host;
    if (!requiresAuth && hostHeader !== undefined && !isLoopbackHost(stripPort(hostHeader))) {
        res.status(403).json({
            success: false,
            errorCode: 'auth.cross-origin',
            error: `Request arrived with Host "${hostHeader}", which is not a loopback name.`,
            hint: 'This server is bound to loopback and has no authentication. Reach it as 127.0.0.1 or localhost.',
        });
        return;
    }
    const fetchSite = req.header('sec-fetch-site');
    if (fetchSite !== undefined) {
        if (fetchSite === 'same-origin' || fetchSite === 'none') {
            next();
            return;
        }
        res.status(403).json(CROSS_SITE_REFUSAL);
        return;
    }
    const origin = req.header('origin');
    if (origin !== undefined && origin !== 'null') {
        let originHost;
        try {
            originHost = new URL(origin).host;
        }
        catch {
            res.status(403).json(CROSS_SITE_REFUSAL);
            return;
        }
        if (normalizeHost(originHost) !== normalizeHost(hostHeader ?? '')) {
            res.status(403).json(CROSS_SITE_REFUSAL);
            return;
        }
    }
    next();
}
function stripPort(hostHeader) {
    const trimmed = hostHeader.trim();
    if (trimmed.startsWith('[')) {
        const close = trimmed.indexOf(']');
        return close < 0 ? trimmed : trimmed.slice(0, close + 1);
    }
    const colon = trimmed.lastIndexOf(':');
    return colon < 0 ? trimmed : trimmed.slice(0, colon);
}
function bearerAuth(req, res, next) {
    const ownerServer = req.socket.server;
    const requiresAuth = ownerServer ? (serverAuthRequired.get(ownerServer) ?? false) : false;
    if (!requiresAuth) {
        next();
        return;
    }
    if (!remoteToken) {
        res.status(503).json({
            success: false,
            errorCode: 'auth.not-configured',
            error: 'remote bearer auth not configured on this server',
        });
        return;
    }
    const header = req.header('authorization') || req.header('Authorization') || '';
    const trimmed = header.trim();
    const wsIndex = trimmed.search(/\s/);
    if (wsIndex < 0 || trimmed.slice(0, wsIndex).toLowerCase() !== 'bearer') {
        res.status(401).json({ success: false, errorCode: 'auth.missing-bearer', error: 'Missing Authorization: Bearer <token>' });
        return;
    }
    const tokenPart = trimmed.slice(wsIndex + 1).trim();
    if (!tokenPart) {
        res.status(401).json({ success: false, errorCode: 'auth.missing-bearer', error: 'Missing Authorization: Bearer <token>' });
        return;
    }
    const presented = Buffer.from(tokenPart, 'utf8');
    if (!constantTimeEquals(presented, remoteToken)) {
        res.status(401).json({ success: false, errorCode: 'auth.invalid-token', error: 'Invalid bearer token' });
        return;
    }
    next();
}
app.use('/v1/', sameSiteOnly);
app.use('/v1/', bearerAuth);
app.use('/v1/', apiLimiter);
app.use('/v1/', express.json({ limit: '1mb' }));
function payloadTooLargeHandler(err, _req, res, next) {
    if (!err || typeof err !== 'object')
        return next(err);
    const e = err;
    if (e.type === 'entity.parse.failed' || (err instanceof SyntaxError && (e.status === 400 || e.statusCode === 400))) {
        res.status(400).json({
            success: false,
            errorCode: 'validation.bad-body',
            error: 'Request body is not valid JSON.',
            hint: 'Send a JSON object with Content-Type: application/json.',
        });
        return;
    }
    const isTooLarge = e.type === 'entity.too.large' || e.status === 413 || e.statusCode === 413;
    if (!isTooLarge)
        return next(err);
    res.status(413).json({
        success: false,
        errorCode: 'payload.too-large',
        error: 'Request body exceeds the 1MB limit',
        code: 'PAYLOAD_TOO_LARGE',
        limit: '1mb',
        hint: 'Split large exports/imports into smaller batches, or stream them via the CLI (`memesh export` / `memesh import`) which reads/writes files directly and is not subject to the per-request 1MB cap.',
    });
}
app.use('/v1/', payloadTooLargeHandler);
app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.get('/v1/health', (_req, res) => {
    try {
        const db = getDatabase();
        const count = db.prepare(`
      SELECT
        COUNT(*) AS c,
        SUM(CASE WHEN json_extract(metadata, '$.demo') = 1 THEN 1 ELSE 0 END) AS demo_c
      FROM entities
    `).get();
        res.json({
            success: true,
            data: {
                status: 'ok',
                version: packageVersion,
                entity_count: count.c,
                demo_entity_count: count.demo_c ?? 0,
            },
        });
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message === 'Database not opened') {
            res.status(503).json({
                success: false,
                errorCode: 'server.internal',
                error: 'Database not initialized',
                details: 'MeMesh database failed to open at startup. Check server logs for details, or run "memesh doctor" to diagnose.',
            });
        }
        else {
            res.status(500).json({ success: false, errorCode: 'server.internal', error: message });
        }
    }
});
function dashboardDoctorReport(result) {
    const checks = result.checks.map(check => (check.fixId === 'plugin-cache-refresh' && !currentPluginCacheHost(packageRoot, packageVersion, check)
        ? { ...check, fixId: undefined }
        : check));
    return { ...result, checks };
}
app.get('/v1/doctor', (_req, res) => handleGet(res, async () => {
    const { runDoctor } = await import('../../core/doctor.js');
    const result = await runDoctor({
        packageRoot,
        packageVersion,
    });
    return JSON.parse(redactUserPaths(JSON.stringify(redactTextValues(dashboardDoctorReport(result)))));
}));
const DoctorFixBody = z.object({ id: z.string().min(1).max(100) }).strict();
app.post('/v1/doctor/fix', (req, res) => handlePost(DoctorFixBody, req, res, async ({ id }) => {
    const { runDoctor } = await import('../../core/doctor.js');
    const before = await runDoctor({ packageRoot, packageVersion });
    const check = before.checks.find((candidate) => candidate.id === id);
    if (!check || !check.fixId) {
        throw new HttpError(400, 'operation.failed', 'This diagnostic has no automatic repair.');
    }
    let action;
    try {
        switch (check.fixId) {
            case 'config-retired-settings':
                action = removeRetiredConfigKeys();
                break;
            case 'plugin-cache-refresh': {
                const host = currentPluginCacheHost(packageRoot, packageVersion, check);
                if (!host) {
                    throw new HttpError(400, 'operation.failed', 'Run `memesh doctor` from the command line for this cache repair.');
                }
                action = startPluginCacheReinstall(packageRoot, host);
                break;
            }
            default:
                throw new HttpError(400, 'operation.failed', 'This diagnostic must be repaired from the command line.');
        }
    }
    catch (error) {
        if (error instanceof HttpError)
            throw error;
        if (isDoctorFixPermissionError(error)) {
            throw new HttpError(500, 'operation.permission-denied', 'MeMesh cannot modify the local files required for this repair. Start `memesh serve` from your own Terminal, and retry. If it still fails, run `memesh doctor`.');
        }
        throw error;
    }
    const after = await runDoctor({ packageRoot, packageVersion });
    const safe = (value) => JSON.parse(redactUserPaths(JSON.stringify(redactTextValues(value))));
    return {
        action: safe(action),
        before: safe({ status: before.status, checks: [check] }),
        after: safe(dashboardDoctorReport(after)),
        restartRequired: check.fixId === 'plugin-cache-refresh',
    };
}, { errorStatus: 500, errorCode: 'server.internal' }));
function requireJsonBody(req, res) {
    if (req.body !== undefined)
        return true;
    res.status(400).json({
        success: false,
        errorCode: 'validation.bad-body',
        error: 'No JSON body was parsed from this request.',
        hint: 'Send the payload with Content-Type: application/json.',
    });
    return false;
}
class HttpError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
function sendError(res, err, fallbackStatus, fallbackCode) {
    if (err instanceof HttpError) {
        res.status(err.status).json({ success: false, errorCode: err.code, error: err.message });
        return;
    }
    res.status(fallbackStatus).json({
        success: false,
        errorCode: fallbackCode,
        error: failureMessage(err),
    });
}
function zodErrorText(error) {
    return error.issues.map(i => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}
function parseQuery(schema, req, res) {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
        res.status(400).json({ success: false, errorCode: 'validation.bad-param', error: zodErrorText(parsed.error) });
        return null;
    }
    return parsed.data;
}
function requireIdParam(req, res) {
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ success: false, errorCode: 'validation.bad-param', error: 'invalid id' });
        return null;
    }
    return id;
}
function handlePost(schema, req, res, handler, opts) {
    if (!opts?.allowEmptyBody && !requireJsonBody(req, res))
        return;
    const parsed = schema.safeParse(req.body ?? (opts?.allowEmptyBody ? {} : undefined));
    if (!parsed.success) {
        res.status(400).json({
            success: false,
            errorCode: 'validation.bad-body',
            error: zodErrorText(parsed.error),
        });
        return;
    }
    Promise.resolve()
        .then(() => handler(parsed.data))
        .then((data) => res.json({ success: true, data }))
        .catch((err) => sendError(res, err, opts?.errorStatus ?? 400, opts?.errorCode ?? 'operation.failed'));
}
function handleGet(res, produce) {
    Promise.resolve()
        .then(produce)
        .then((data) => res.json({ success: true, data }))
        .catch((err) => sendError(res, err, 500, 'server.internal'));
}
app.post('/v1/remember', (req, res) => handlePost(RememberBody, req, res, (data) => remember({ ...data, sourceHost: 'http' })));
app.post('/v1/recall', (req, res) => handlePost(RecallBody, req, res, async (data) => {
    const result = await recallWithConflicts(data);
    const { entities, conflicts, retrieval } = result;
    return { data_notice: MEMORY_DATA_NOTICE, entities, retrieval, ...('results' in result ? { results: result.results } : {}), ...(conflicts.length > 0 ? { conflicts } : {}) };
}));
app.post('/v1/forget', (req, res) => handlePost(ForgetBody, req, res, (data) => {
    const result = forget(data);
    if (result.archived === false || (result.observation_removed === false && !result.entity_found)) {
        throw new HttpError(404, 'resource.not-found', result.message ?? `Entity "${data.name}" not found`);
    }
    if (result.observation_removed === false) {
        throw new HttpError(400, 'operation.failed', `Entity "${data.name}" has no observation matching that text (${result.remaining_observations} observation(s) present).`);
    }
    return result;
}));
for (const [retiredRoute, error] of Object.entries(RETIRED_ROUTES)) {
    app.post(retiredRoute, (_req, res) => {
        res.status(410).json({ success: false, errorCode: 'route.retired', error });
    });
}
app.post('/v1/export', (req, res) => handlePost(ExportBody, req, res, exportMemories));
app.post('/v1/import', (req, res) => handlePost(ImportBody, req, res, importMemories));
app.post('/v1/learn', (req, res) => handlePost(LearnBody, req, res, (data) => learn({ ...data, sourceHost: 'http' })));
app.post('/v1/why', (req, res) => handlePost(WhyBody, req, res, async (data) => {
    const { explainCommits } = await import('../../core/why.js');
    return explainCommits(getDatabase(), {
        file: data.file,
        commits: data.commits?.map((hash) => ({ hash })),
        project: data.project ?? null,
        limit: data.limit,
    });
}));
const ConfigReadBody = z.object({
    autoCapture: z.boolean().optional(),
    sessionLimit: z.unknown().optional(),
    autoUpdate: z.enum(['off', 'patch', 'minor', 'major']).optional(),
    setupCompleted: z.boolean().optional(),
    briefing: z.unknown().optional(),
}).strip();
app.get('/v1/config', (_req, res) => handleGet(res, () => ({
    config: ConfigReadBody.parse(readConfig()),
})));
const ConfigBody = z.object({
    autoCapture: z.boolean().optional(),
    sessionLimit: z.number().int().min(SESSION_LIMIT_MIN).max(SESSION_LIMIT_MAX).optional(),
    autoUpdate: z.enum(['off', 'patch', 'minor', 'major']).optional(),
    setupCompleted: z.boolean().optional(),
    briefing: z.enum(BRIEFING_LEVELS).optional(),
}).strict();
app.post('/v1/config', (req, res) => handlePost(ConfigBody, req, res, (data) => ConfigReadBody.parse(updateConfig(data))));
app.get('/v1/update-status', (req, res) => handleGet(res, async () => {
    const cached = req.query.cached === '1' || req.query.cached === 'true';
    const install = getCurrentInstallChannel({ packageRoot });
    const installSupport = getInstallChannelSupport(install, packageRoot);
    const update = await getUpdateCheck(packageVersion, { preferFresh: !cached });
    return {
        currentVersion: packageVersion,
        latestVersion: update?.latestVersion ?? null,
        checkedAt: update?.checkedAt ?? null,
        lastAttemptAt: update?.lastAttemptAt ?? null,
        lastSuccessfulCheckAt: update?.lastSuccessfulCheckAt ?? null,
        lastError: update?.lastError ?? null,
        updateAvailable: update?.updateAvailable ?? false,
        checkSucceeded: update?.checkSucceeded ?? false,
        source: update?.source ?? null,
        freshness: update?.freshness ?? 'unavailable',
        installChannel: installSupport.channel,
        canSelfUpdate: installSupport.canSelfUpdate,
        recommendedCommand: (update?.currentVersionDeprecated
            && update.latestVersion
            && update.latestVersion === update.currentVersion
            && update.freshness === 'fresh') ? null : installSupport.recommendedCommand,
        currentVersionDeprecated: update?.currentVersionDeprecated ?? false,
        deprecationMessage: update?.deprecationMessage ?? null,
    };
}));
const TaskStateQuerySchema = z.object({
    project: z.string().max(AGENT_SCOPE_ID_MAX_LENGTH).refine((value) => value.trim().length > 0, 'project must not be empty'),
});
app.get('/v1/task-state', (req, res) => {
    const parsed = TaskStateQuerySchema.safeParse(req.query);
    if (!parsed.success) {
        res.status(400).json({
            success: false,
            errorCode: 'validation.bad-param',
            error: 'project query parameter is required (the project name as shown by /v1/projects)',
        });
        return;
    }
    handleGet(res, () => getTaskState(parsed.data.project));
});
app.get('/v1/briefing-index', (req, res) => {
    const parsed = TaskStateQuerySchema.safeParse(req.query);
    if (!parsed.success) {
        res.status(400).json({
            success: false,
            errorCode: 'validation.bad-param',
            error: 'project query parameter is required (the project name as shown by /v1/projects)',
        });
        return;
    }
    handleGet(res, () => ({
        project: parsed.data.project,
        staleDays: INDEX_STALE_DAYS,
        ...readBriefingIndex(getDatabase(), parsed.data.project),
    }));
});
app.get('/v1/stats', (_req, res) => handleGet(res, () => computeStats(getDatabase())));
app.get('/v1/analytics', (_req, res) => handleGet(res, () => computeAnalytics(getDatabase())));
app.get('/v1/analytics/pm', (req, res) => {
    const raw = req.query.window;
    const window = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
    const windowDays = Number.isFinite(window) && window > 0 ? window : 30;
    handleGet(res, () => computePmAnalytics(getDatabase(), windowDays));
});
app.post('/v1/demo/seed', (_req, res) => handleGet(res, async () => {
    const { seedDemo } = await import('../../core/demo.js');
    return seedDemo(getDatabase());
}));
app.post('/v1/demo/reset', (_req, res) => handleGet(res, async () => {
    const { seedDemo } = await import('../../core/demo.js');
    return seedDemo(getDatabase(), { reset: true });
}));
app.get('/v1/projects', (_req, res) => handleGet(res, () => computeProjects(getDatabase())));
const PatternsQuerySchema = z.object({
    categories: z.union([z.string(), z.array(z.string())]).optional()
        .transform((v) => (v === undefined ? undefined : (Array.isArray(v) ? v : [v]).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean)))
        .pipe(UserPatternsSchema.shape.categories),
});
app.get('/v1/patterns', (req, res) => {
    if (Object.keys(req.query).some((key) => key.startsWith('categories['))) {
        res.status(400).json({ success: false, errorCode: 'validation.bad-param', error: 'categories: use ?categories=a,b or repeat ?categories=a&categories=b' });
        return;
    }
    const query = parseQuery(PatternsQuerySchema, req, res);
    if (!query)
        return;
    handleGet(res, () => computePatterns(getDatabase(), query.categories));
});
const DreamProposalsQuerySchema = z.object({
    status: z.enum(['pending', 'applied', 'rejected', 'all']).default('pending'),
});
app.get('/v1/dream/proposals', (req, res) => {
    const query = parseQuery(DreamProposalsQuerySchema, req, res);
    if (!query)
        return;
    handleGet(res, async () => {
        const { listProposals } = await import('../../core/dreamer.js');
        const db = getDatabase();
        return query.status === 'all'
            ? [...listProposals(db, 'pending'), ...listProposals(db, 'applied'), ...listProposals(db, 'rejected')]
            : listProposals(db, query.status);
    });
});
app.get('/v1/dream/proposals/:id', (req, res) => {
    const id = requireIdParam(req, res);
    if (id === null)
        return;
    handleGet(res, () => {
        const row = getDatabase().prepare('SELECT id, project, cluster_key, source_ids, proposed_digest, prompt_version, status, reason, created_at, reviewed_at, source_kind, kind FROM dream_proposals WHERE id = ?').get(id);
        if (!row) {
            throw new HttpError(404, 'resource.not-found', `proposal #${id} not found`);
        }
        let digest = null;
        let sourceIds = [];
        try {
            digest = JSON.parse(row.proposed_digest);
        }
        catch { }
        try {
            sourceIds = JSON.parse(row.source_ids);
        }
        catch { }
        return { ...row, proposed_digest: digest, source_ids: sourceIds };
    });
});
app.post('/v1/dream/proposals/:id/accept', (req, res) => {
    const id = requireIdParam(req, res);
    if (id === null)
        return;
    handleGet(res, async () => {
        const dreamer = await import('../../core/dreamer.js');
        try {
            const kg = new KnowledgeGraph(getDatabase());
            return dreamer.applyProposal(getDatabase(), id, kg);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof dreamer.NothingToClaimError) {
                throw new HttpError(400, 'operation.failed', msg);
            }
            if (/not found or not pending/.test(msg)) {
                throw new HttpError(404, 'resource.not-found', msg);
            }
            throw err;
        }
    });
});
const RejectBodySchema = z.object({
    reason: z.string().max(500).optional(),
});
app.post('/v1/dream/proposals/:id/reject', (req, res) => {
    const id = requireIdParam(req, res);
    if (id === null)
        return;
    handlePost(RejectBodySchema, req, res, async (data) => {
        const { rejectProposal } = await import('../../core/dreamer.js');
        try {
            rejectProposal(getDatabase(), id, data.reason);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/not found or not pending/.test(msg)) {
                throw new HttpError(404, 'resource.not-found', msg);
            }
            throw err;
        }
        return { id, status: 'rejected' };
    }, { allowEmptyBody: true, errorStatus: 500, errorCode: 'server.internal' });
});
const EntitiesQuerySchema = z.object({
    type: z.string().min(1).max(100).optional(),
    limit: z.coerce.number().int().min(1).max(5000).default(20),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    project: z.string().min(1).max(300).optional(),
    status: z.enum(['all', 'active']).optional(),
}).refine((q) => !(q.type && q.project), {
    message: 'type and project cannot be combined',
    path: ['project'],
});
app.get('/v1/entities', (req, res) => {
    const query = parseQuery(EntitiesQuerySchema, req, res);
    if (!query)
        return;
    handleGet(res, () => {
        const { type: typeFilter, limit, offset, project, status } = query;
        const includeArchived = status === 'all';
        const kg = new KnowledgeGraph(getDatabase());
        return (project
            ? kg.listByProject(project, limit, includeArchived, undefined, offset)
            : typeFilter
                ? kg.listByType(typeFilter, limit, includeArchived, undefined, offset)
                : kg.listRecent(limit, includeArchived, undefined, false, offset)).map(shownEntity);
    });
});
app.get('/v1/entities/:name', (req, res) => handleGet(res, () => {
    const kg = new KnowledgeGraph(getDatabase());
    const entity = kg.getEntity(String(req.params.name));
    if (!entity) {
        throw new HttpError(404, 'resource.not-found', `Entity "${String(req.params.name)}" not found`);
    }
    return shownEntity(entity);
}));
const HOST = process.env.MEMESH_HTTP_HOST || '127.0.0.1';
const PORT = parseInt(process.env.MEMESH_HTTP_PORT || '3737');
const ALLOW_REMOTE_BY_ENV = /^(1|true|yes)$/i.test(process.env.MEMESH_HTTP_ALLOW_REMOTE || '');
function normalizeHost(host) {
    return host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
}
export function isLoopbackHost(host) {
    const normalized = normalizeHost(host);
    if (normalized === 'localhost')
        return true;
    const family = isIP(normalized);
    if (family === 4)
        return normalized.startsWith('127.');
    if (family !== 6)
        return false;
    let canonical;
    try {
        canonical = new URL(`http://[${normalized}]/`).hostname.replace(/^\[|\]$/g, '');
    }
    catch {
        return false;
    }
    if (canonical === '::1')
        return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(canonical);
    return mapped !== null && (parseInt(mapped[1], 16) >> 8) === 127;
}
app.use((req, res) => {
    res.status(404).json({
        success: false,
        errorCode: 'route.not-found',
        code: 'NOT_FOUND',
        error: `No route for ${req.method} ${req.path}`,
    });
});
export function startServer(host = HOST, port = PORT, opts) {
    assertNodeSupported();
    const allowRemote = opts?.allowRemote ?? ALLOW_REMOTE_BY_ENV;
    const isRemote = !isLoopbackHost(host);
    if (!allowRemote && isRemote) {
        throw new Error(`Refusing to bind MeMesh HTTP server to non-loopback host "${host}" without explicit remote access opt-in. Use --allow-remote or MEMESH_HTTP_ALLOW_REMOTE=true.`);
    }
    if (allowRemote && !isRemote) {
        process.stderr.write(`MeMesh HTTP: --allow-remote has no effect on loopback host "${host}" — the server stays local ` +
            'and no bearer token is generated. Add --host <address> to bind somewhere reachable.\n');
    }
    if (isRemote) {
        const loaded = loadOrCreateRemoteToken();
        remoteToken = loaded.token;
        process.stderr.write(remoteTokenStartupNotice(loaded));
    }
    try {
        openDatabase();
        const db = getDatabase();
        db.prepare('SELECT COUNT(*) FROM entities').get();
    }
    catch (err) {
        if (isUnsupportedNode(err))
            throw err;
        const message = err instanceof Error ? err.message : String(err);
        console.error(databaseOpenFailureReport(err, getDbPath()));
        throw new Error(`Database initialization failed: ${message}`, { cause: err });
    }
    const injectedUpdateSeam = Boolean(opts?.updateCheckImpl || opts?.lastUpdateCheckImpl);
    const updateCheckWanted = opts?.autoUpdateCheck === true || injectedUpdateSeam;
    if (updateCheckWanted && !process.env.MEMESH_SKIP_UPDATE_CHECK) {
        void (async () => {
            const readLast = opts?.lastUpdateCheckImpl ?? getLastUpdateCheck;
            const refresh = opts?.updateCheckImpl ?? checkForUpdate;
            const cached = readLast(packageVersion);
            if (cached && (cached.freshness === 'fresh' || cached.freshness === 'cached'))
                return;
            await refresh(packageVersion);
        })().catch(() => { });
    }
    const server = app.listen(port, host, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
            console.log(`MeMesh HTTP server running at http://${addr.address}:${addr.port}`);
        }
    });
    server.on('error', (err) => {
        const where = `${host}:${port}`;
        if (err.code === 'EADDRINUSE') {
            console.error(`MeMesh: cannot start — ${where} is already in use.`);
            console.error(`MeMesh: stop whatever is listening there, or pick another port with --port <n>.`);
        }
        else if (err.code === 'EACCES') {
            console.error(`MeMesh: cannot start — not permitted to bind ${where}.`);
            console.error(`MeMesh: ports below 1024 need elevated privileges; pick a port above 1024 with --port <n>.`);
        }
        else {
            console.error(`MeMesh: cannot start on ${where} — ${err.message}`);
        }
        process.exit(1);
    });
    serverAuthRequired.set(server, isRemote);
    return server;
}
export function __setRemoteTokenForTest(value) {
    remoteToken = value;
}
const isMain = process.env.MEMESH_CLI_SERVE !== '1'
    && process.argv[1]
    && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain || process.argv[1]?.endsWith('memesh-http')) {
    let server;
    try {
        server = startServer();
    }
    catch (err) {
        console.error(`MeMesh: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
    function shutdown() {
        server.close();
        try {
            closeDatabase();
        }
        catch { }
        process.exit(0);
    }
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
export { app };
//# sourceMappingURL=server.js.map