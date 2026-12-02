#!/usr/bin/env node

import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { randomBytes, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import {
  openDatabase,
  closeDatabase,
  getDatabase,
  failureMessage,
} from '../../db.js';
import {
  remember,
  recallWithConflicts,
  forget,
  exportMemories,
  importMemories,
  learn,
  shownEntity,
} from '../../core/operations.js';
import { KnowledgeGraph } from '../../knowledge-graph.js';
import { MEMORY_DATA_NOTICE } from '../../core/work-topology.js';
import {
  readConfig,
  updateConfig,
} from '../../core/config.js';
import { SESSION_LIMIT_MIN, SESSION_LIMIT_MAX } from '../../core/session-limit.js';
import { AGENT_SCOPE_ID_MAX_LENGTH } from '../../core/agent-scope-id.js';
import { BRIEFING_LEVELS } from '../../core/briefing-level.js';
import { currentPluginCacheHost, isDoctorFixPermissionError, removeRetiredConfigKeys, startPluginCacheReinstall } from '../../core/doctor-fixes.js';
import type { DoctorResult } from '../../core/doctor.js';
import { computePatterns } from '../../core/patterns.js';
import { computeAnalytics, computePmAnalytics } from '../../core/analytics.js';
import { computeStats } from '../../core/stats.js';
import { computeProjects } from '../../core/projects.js';
import { getTaskState } from '../../core/task-state-store.js';
import { readBriefingIndex } from '../../core/briefing.js';
import { INDEX_STALE_DAYS } from '../../core/briefing-index.js';
import type { CountRow } from '../../core/types.js';
import {
  RememberSchema as RememberBody, RecallSchema as RecallBody,
  ForgetSchema as ForgetBody,
  ExportSchema as ExportBody, ImportSchema as ImportBody,
  HttpLearnSchema as LearnBody,
  WhySchema as WhyBody,
  UserPatternsSchema,
} from '../schemas.js';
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

const packageJsonPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../package.json'
);
const packageRoot = path.dirname(packageJsonPath);
const packageVersion =
  JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version ?? '0.0.0';

const app = express();

// --- Stable error codes -----------------------------------------------------
//
// Every `success: false` response carries an `errorCode` ALONGSIDE the human
// `error` string (never replacing it). The `error` text is English prose and
// may be reworded at any time; `errorCode` is the machine contract — the
// dashboard translates known codes into the user's locale, scripts branch on
// them without regex-matching English sentences. Documented in
// docs/api/API_REFERENCE.md → "Error Handling"; changing or removing a code
// is a breaking API change, adding one is not.
//
// (The pre-existing `code` fields — 'PAYLOAD_TOO_LARGE' on 413, 'NOT_FOUND'
// on the catch-all 404 — are kept for back-compat; `errorCode` is the one
// consistent field across all error classes.)
type ErrorCode =
  | 'auth.missing-bearer'   // 401 — no/blank Authorization: Bearer header
  | 'auth.invalid-token'    // 401 — bearer token did not match
  | 'auth.not-configured'   // 503 — remote listener up but no token provisioned
  | 'auth.cross-origin'     // 403 — request came from another site, or a rebound Host
  | 'validation.bad-body'   // 400 — body missing, not JSON, or failed schema validation
  | 'validation.bad-param'  // 400 — path/query parameter invalid
  | 'route.retired'         // 410 — endpoint retired on purpose; body names the replacement
  | 'route.not-found'       // 404 — no such route
  | 'resource.not-found'    // 404 — route exists, the named entity/proposal does not
  | 'payload.too-large'     // 413 — body exceeds the 1 MB limit
  | 'operation.failed'      // 400 — valid request, but the operation itself rejected it
  | 'operation.permission-denied' // 500 — explicit local mutation lacked filesystem permission
  | 'rate.limited'          // 429 — too many requests in the window (non-loopback only)
  | 'server.internal';      // 500/503 — unexpected server-side failure

// JSON body parsing is registered LATER, scoped to /v1/* and gated
// behind bearerAuth + apiLimiter. The earlier global registration was
// a pre-auth DoS primitive: an unauthenticated attacker could force up
// to 1 MB of JSON parsing per request before getting a 401.

// --- Rate limiting (CodeQL security requirement) ---
// Protects against DoS attacks and API abuse.
// IMPORTANT: registered AFTER bearerAuth below so that an unauthenticated
// attacker cannot drain the rate-limit budget for legitimate clients
// sharing an IP. Express runs middleware in registration order.
// A request whose source is the loopback interface — the only clients that
// reach a default (127.0.0.1-bound) server. `req.ip` is `::1`, `127.0.0.1`, or
// the IPv4-mapped `::ffff:127.0.0.1` depending on the stack.
// Exported for testing: this predicate is the security boundary that decides
// whether the rate limiter is skipped, so it is unit-tested directly.
export function isLoopbackRequest(req: { ip?: string }): boolean {
  const ip = req.ip ?? '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disable `X-RateLimit-*` headers
  // Skip loopback. The dashboard runs on 127.0.0.1 and is chatty by design —
  // page load fans out to ~8 endpoints and every `dream accept` triggers a full
  // proposal refetch plus a `memesh:data-changed` reload of the other tabs, so a
  // normal human review session legitimately passes 100 requests / 15 min. On
  // loopback there is no auth to begin with (bearerAuth is only enforced
  // off-loopback — process-owner UNIX semantics are the trust boundary there),
  // so a per-IP request cap protects nothing a local process couldn't already do
  // by reading ~/.memesh directly. The limiter is an abuse control for EXPOSED
  // (--allow-remote / non-loopback) instances; it applies there, and only there.
  skip: (req) => isLoopbackRequest(req),
  // Answer over-limit with the SAME {success:false, errorCode} envelope the rest
  // of the API uses. The default is a bare string body; the dashboard could not
  // parse it as an envelope and fell back to its most generic guess — "the
  // dashboard and server are out of sync, run doctor" — which is doubly wrong: on
  // an exposed instance nothing is out of sync, and the fix is to slow down, not
  // to reload. A machine code lets the client say exactly that.
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      errorCode: 'rate.limited' satisfies ErrorCode,
      error: 'Too many requests in a short time. Wait a moment and try again.',
    });
  },
});

// --- Bearer-token auth (only enforced when bound to non-loopback) ---
// F3: when --allow-remote is set, the API was previously exposing the
// entire memory store with zero auth. Loopback default keeps zero-auth
// because process-owner UNIX semantics are the trust boundary there.
//
// `remoteToken` holds the canonical token loaded by the most recent
// remote-binding `startServer()` call. Zero-token (loopback-only)
// processes leave it null. The auth requirement per listener is
// tracked in `serverAuthRequired` keyed on the http.Server instance,
// so a process that holds BOTH a remote and a loopback listener on
// the same Express app does not cross-authenticate (the loopback
// listener stays zero-auth even after a remote one set the token).
let remoteToken: Buffer | null = null;
const serverAuthRequired = new WeakMap<import('http').Server, boolean>();

function memeshDir(): string {
  return getMemeshDirFromDbPath();
}

/** Where the remote token came from, and whether a set-but-too-short MEMESH_REMOTE_TOKEN was passed over. */
export interface RemoteTokenLoad {
  token: Buffer;
  freshlyCreated: boolean;
  source: 'env' | 'file';
  envIgnored: boolean;
  tokenPath: string;
}

function windowsTokenEntry(file: string, directory: boolean, expected?: fs.BigIntStats): fs.BigIntStats {
  const entry = fs.lstatSync(file, { bigint: true });
  if (entry.ino === 0n || entry.isSymbolicLink() || !(directory ? entry.isDirectory() : entry.isFile())
    || path.relative(file, fs.realpathSync(file)) !== ''
    || (expected && (entry.dev !== expected.dev || entry.ino !== expected.ino))) {
    throw new Error(`Unsafe or changed remote token path: ${file}.`);
  }
  return entry;
}

function removeWindowsTokenStage(file: string, owned: fs.BigIntStats): void {
  try {
    windowsTokenEntry(file, owned.isDirectory(), owned);
    if (owned.isDirectory()) fs.rmdirSync(file);
    else fs.unlinkSync(file);
  } catch { /* Clean only a stage that is still ours. */ }
}

function prepareWindowsTokenDirectory(directory: string): fs.BigIntStats {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
    const parent = path.dirname(directory);
    for (let ancestor = parent; ; ancestor = path.dirname(ancestor)) {
      const entry = fs.lstatSync(ancestor, { throwIfNoEntry: false });
      if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
        throw new Error(`Unsafe remote token parent: ${ancestor}.`);
      }
      if (path.dirname(ancestor) === ancestor) break;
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
          // Windows refuses a directory rename over an existing directory.
          fs.renameSync(staged, directory);
        } catch (error) {
          if (!fs.lstatSync(directory, { throwIfNoEntry: false })) throw error;
        }
      }
    } finally { removeWindowsTokenStage(staged, owned); }
  }
  const owned = windowsTokenEntry(directory, true);
  verifyWindowsPathsPrivate([directory]);
  return windowsTokenEntry(directory, true, owned);
}

function loadWindowsToken(file: string): { value: string; freshlyCreated: boolean } {
  const directory = path.dirname(file);
  const root = prepareWindowsTokenDirectory(directory);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    const staged = path.join(directory, `.remote-token-${randomBytes(8).toString('hex')}`);
    const fd = fs.openSync(staged, 'wx', 0o600);
    let owned: fs.BigIntStats | undefined;
    try {
      let value: string;
      try {
        owned = fs.fstatSync(fd, { bigint: true });
        windowsTokenEntry(staged, false, owned);
        makeWindowsPathsPrivate([staged]);
        windowsTokenEntry(directory, true, root);
        if (windowsTokenEntry(staged, false, owned).nlink !== 1n) throw new Error('Remote token stage has another link.');
        value = randomBytes(32).toString('hex');
        fs.writeFileSync(fd, value + '\n');
      } finally { fs.closeSync(fd); }
      windowsTokenEntry(staged, false, owned);
      try {
        // Publish only a complete, private token. The losing server reads the winner's file.
        fs.linkSync(staged, file);
        return { value, freshlyCreated: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally { if (owned) removeWindowsTokenStage(staged, owned); }
  }
  const owned = windowsTokenEntry(file, false);
  const fd = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== owned.dev || opened.ino !== owned.ino) throw new Error(`Remote token path changed: ${file}.`);
    verifyWindowsPathsPrivate([file]);
    windowsTokenEntry(directory, true, root);
    windowsTokenEntry(file, false, owned);
    return { value: fs.readFileSync(fd, 'utf8').trim(), freshlyCreated: false };
  } finally { fs.closeSync(fd); }
}

function requireUsableFileToken(value: string, tokenPath: string): void {
  if (value.length < 16) {
    throw new Error(`Existing ${tokenPath} is too short (<16 chars). Delete it and restart memesh-http to regenerate.`);
  }
}

export function loadOrCreateRemoteToken(): RemoteTokenLoad {
  const fromEnv = process.env.MEMESH_REMOTE_TOKEN;
  const tokenPath = path.join(memeshDir(), 'remote-token');
  if (fromEnv && fromEnv.length >= 16) {
    return { token: Buffer.from(fromEnv, 'utf8'), freshlyCreated: false, source: 'env', envIgnored: false, tokenPath };
  }
  // A variable that is set but too short is ignored, not an error: say so.
  const envIgnored = fromEnv !== undefined && fromEnv !== '';
  if (process.platform === 'win32') {
    const { value, freshlyCreated } = loadWindowsToken(path.resolve(tokenPath));
    requireUsableFileToken(value, tokenPath);
    return { token: Buffer.from(value, 'utf8'), freshlyCreated, source: 'file', envIgnored, tokenPath };
  }
  const dir = memeshDir();
  fs.mkdirSync(dir, { recursive: true });
  // #520: other users lose access; the owner's own bits stay as set.
  removeGroupAndOtherAccess(dir);

  // Race-free create: try O_EXCL first. If two memesh-http instances
  // launch simultaneously, exactly one wins the create; the loser falls
  // through to the read branch and uses the winner's token. Without
  // this, both could randomBytes()+writeFileSync() and the in-memory
  // token of one server would not match what's on disk for the other.
  const generated = randomBytes(32).toString('hex');
  try {
    const fd = fs.openSync(tokenPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, generated + '\n');
    } finally {
      fs.closeSync(fd);
    }
    try { fs.chmodSync(tokenPath, 0o600); } catch { /* non-POSIX */ }
    return { token: Buffer.from(generated, 'utf8'), freshlyCreated: true, source: 'file', envIgnored, tokenPath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    // File already exists — fall through to read it.
  }

  const value = fs.readFileSync(tokenPath, 'utf8').trim();
  requireUsableFileToken(value, tokenPath);
  // An existing token is only read, never rewritten: it loses group/other
  // access and keeps the owner's bits, so a 0400 token stays 0400 (#520).
  removeGroupAndOtherAccess(tokenPath);
  return { token: Buffer.from(value, 'utf8'), freshlyCreated: false, source: 'file', envIgnored, tokenPath };
}

/** The line(s) printed at startup about the remote token — true to where it was loaded from. */
export function remoteTokenStartupNotice(load: Pick<RemoteTokenLoad, 'freshlyCreated' | 'source' | 'envIgnored' | 'tokenPath'>): string {
  if (load.freshlyCreated) {
    const permissions = process.platform === 'win32' ? 'restricted Windows access' : 'mode 600';
    return (
      `\nMeMesh HTTP: bearer token generated for remote access.\n` +
      (load.envIgnored ? `  MEMESH_REMOTE_TOKEN is shorter than 16 characters and was ignored.\n` : '') +
      `  Token file: ${load.tokenPath} (${permissions})\n` +
      `  Use header: Authorization: Bearer <token>\n` +
      `  Rotate by deleting ${load.tokenPath} and restarting.\n` +
      `  Override: set MEMESH_REMOTE_TOKEN (at least 16 characters).\n\n`
    );
  }
  return (
    `MeMesh HTTP: remote bind requires Authorization: Bearer <token>. ` +
    `Token loaded from ${load.source === 'env' ? 'MEMESH_REMOTE_TOKEN' : load.tokenPath}.\n` +
    (load.envIgnored ? `  MEMESH_REMOTE_TOKEN is shorter than 16 characters and was ignored.\n` : '')
  );
}

function constantTimeEquals(a: Buffer, b: Buffer): boolean {
  // timingSafeEqual requires equal length; pad to max so we don't leak
  // the operand-length difference via early-exit.
  const max = Math.max(a.length, b.length);
  const aPad = Buffer.alloc(max);
  const bPad = Buffer.alloc(max);
  a.copy(aPad);
  b.copy(bPad);
  const eq = timingSafeEqual(aPad, bPad);
  return eq && a.length === b.length;
}

/**
 * The origin boundary.
 *
 * WHAT WAS MISSING
 * ────────────────
 * On the default loopback listener `bearerAuth` returns immediately — there
 * is no token and none is wanted — so "only this machine can reach it" was
 * the entire boundary. A browser IS this machine. Any page the user visits
 * while `memesh serve` runs could auto-submit
 *
 *     <form method="POST" action="http://127.0.0.1:3737/v1/demo/reset">
 *
 * which is a CORS "simple request": no preflight, the handler runs, the whole
 * knowledge graph is replaced by demo seed data. Same reach for
 * blocks the page from READING the reply, which hides the damage rather than
 * preventing it.
 *
 * HOW IT CLOSES
 * ─────────────
 * Two headers, and the point of both is that the BROWSER sets them and page
 * script cannot — they are forbidden header names, unsettable from `fetch`
 * or `XMLHttpRequest`:
 *
 *   Sec-Fetch-Site   on every request from a current browser.
 *                    `same-origin` is the dashboard talking to its own
 *                    server; `none` is a typed URL or a bookmark.
 *   Origin           the fallback where Sec-Fetch-Site is absent but the
 *                    request still came from a page.
 *
 * A non-browser client — the CLI, the MCP server, curl, a script — sends
 * neither and is allowed through. That is not a hole left open: the threat
 * is code running inside the user's browser under someone else's origin, and
 * that code cannot suppress these headers. Anything that can set headers
 * freely is already executing locally, where it could read the database
 * directly.
 *
 * WHY SAFE METHODS ARE INCLUDED ANYWAY
 * ────────────────────────────────────
 * GET is not exempt. Without CORS headers a cross-origin page cannot read a
 * GET reply, so the usual reasoning says GET is harmless — but `GET
 * /v1/export` runs `kg.search`, which bumps `access_count` and stamps
 * `last_accessed_at` on up to a thousand memories. A read that changes
 * ranking is a write. Rejecting cross-site GETs costs nothing: there is no
 * supported cross-origin browser client.
 */
const CROSS_SITE_REFUSAL = {
  success: false,
  errorCode: 'auth.cross-origin' satisfies ErrorCode,
  error: 'Cross-site requests are not accepted by the MeMesh API.',
  hint: 'Scripts should call the API directly (no Origin header) or use the CLI.',
} as const;

function sameSiteOnly(req: Request, res: Response, next: NextFunction): void {
  // The Host check comes FIRST, and the order is the whole point.
  //
  // DNS rebinding is how an attacker converts "cross-site" into
  // "same-origin": `evil.com` is made to resolve to 127.0.0.1, so the browser
  // considers this server part of evil.com's origin and sends
  // `Sec-Fetch-Site: same-origin`. Every check below would wave it through.
  // The Host header still carries `evil.com`, and on the unauthenticated
  // loopback listener the only legitimate Host values are loopback names.
  //
  // On a remote listener the legitimate names are unknown to us — and
  // unnecessary, because that listener requires a bearer token a
  // cross-origin page cannot obtain and no browser attaches on its own.
  const ownerServer = (req.socket as unknown as { server?: import('http').Server }).server;
  const requiresAuth = ownerServer ? (serverAuthRequired.get(ownerServer) ?? false) : false;
  const hostHeader = req.headers.host;
  // No Host at all is HTTP/1.0; it cannot come from a browser.
  if (!requiresAuth && hostHeader !== undefined && !isLoopbackHost(stripPort(hostHeader))) {
    res.status(403).json({
      success: false,
      errorCode: 'auth.cross-origin' satisfies ErrorCode,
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
    // A browser old enough to omit Sec-Fetch-Site still sends Origin on
    // cross-origin requests and on every POST. Same-origin is the only
    // acceptable value, and "same" is judged against the Host this request
    // actually arrived on — not against a configured name, which would be
    // wrong the moment the user reaches the server by a different route.
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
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

/** `host:port` -> `host`, leaving a bracketed IPv6 literal intact. */
function stripPort(hostHeader: string): string {
  const trimmed = hostHeader.trim();
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    return close < 0 ? trimmed : trimmed.slice(0, close + 1);
  }
  const colon = trimmed.lastIndexOf(':');
  return colon < 0 ? trimmed : trimmed.slice(0, colon);
}

function bearerAuth(req: Request, res: Response, next: NextFunction): void {
  // Per-listener auth gating. The previous design used a single
  // module-global `remoteToken` and decided on auth by whether it was
  // null — a second loopback `startServer()` could clobber it back to
  // null and silently de-authenticate the existing remote listener.
  // Now: each `startServer()` records its requirement in
  // `serverAuthRequired` keyed on the http.Server instance that
  // accepted the connection (`req.socket.server`). A loopback listener
  // is tagged false; a remote listener is tagged true. The two
  // listeners therefore don't cross-contaminate.
  // `net.Socket.server` is set by http internals on accepted sockets;
  // it's not in the public Socket type, hence the cast.
  const ownerServer = (req.socket as unknown as { server?: import('http').Server }).server;
  const requiresAuth = ownerServer ? (serverAuthRequired.get(ownerServer) ?? false) : false;
  if (!requiresAuth) {
    next();
    return;
  }
  if (!remoteToken) {
    // Misconfiguration: a remote listener is up but no token was
    // provisioned. Fail closed.
    res.status(503).json({
      success: false,
      errorCode: 'auth.not-configured' satisfies ErrorCode,
      error: 'remote bearer auth not configured on this server',
    });
    return;
  }
  const header = req.header('authorization') || req.header('Authorization') || '';
  // Parse "Bearer <token>" without a quantified-overlap regex.
  // Earlier `/^Bearer\s+(.+)$/i.exec(...)` was flagged by CodeQL
  // (js/polynomial-redos): `\s+` and `.+` both match whitespace, so on
  // header values that are all whitespace the engine has to enumerate
  // every split between the two quantifiers — quadratic in the input
  // length. We substitute a single linear scan for the first
  // whitespace, verify the prefix is the literal "Bearer" token, then
  // take the suffix.
  const trimmed = header.trim();
  const wsIndex = trimmed.search(/\s/);
  if (wsIndex < 0 || trimmed.slice(0, wsIndex).toLowerCase() !== 'bearer') {
    res.status(401).json({ success: false, errorCode: 'auth.missing-bearer' satisfies ErrorCode, error: 'Missing Authorization: Bearer <token>' });
    return;
  }
  const tokenPart = trimmed.slice(wsIndex + 1).trim();
  if (!tokenPart) {
    res.status(401).json({ success: false, errorCode: 'auth.missing-bearer' satisfies ErrorCode, error: 'Missing Authorization: Bearer <token>' });
    return;
  }
  const presented = Buffer.from(tokenPart, 'utf8');
  if (!constantTimeEquals(presented, remoteToken)) {
    res.status(401).json({ success: false, errorCode: 'auth.invalid-token' satisfies ErrorCode, error: 'Invalid bearer token' });
    return;
  }
  next();
}

// Auth applies to /v1/* only. The dashboard HTML is intentionally
// unauthenticated: browsers cannot attach an Authorization header on a
// top-level navigation, so an authed /dashboard would 401 on every
// remote-bind deployment. Instead the SPA reads the token from
// localStorage and attaches it to all /v1/* fetches; an empty/wrong
// token still produces a 401 that the SPA can route into a token-prompt
// modal. /favicon.ico is unauthed (browsers fetch it before any header
// is set).
//
// Order on /v1/* is intentional:
//   1. bearerAuth   — reject unauthenticated requests with no body parse
//   2. apiLimiter   — rate-limit only authenticated traffic (so unauth
//                     attacker cannot drain the per-IP budget shared
//                     with legitimate clients)
//   3. express.json — body parse only after auth + rate-limit, so
//                     unauthenticated requests cannot force pre-auth
//                     CPU/memory work on a 1 MB JSON parse
app.use('/v1/', sameSiteOnly);
app.use('/v1/', bearerAuth);
app.use('/v1/', apiLimiter);
app.use('/v1/', express.json({ limit: '1mb' }));

// Convert express.json's PayloadTooLargeError into a clean 413 JSON
// response. Without this, clients receive Express's default HTML error
// page on oversize requests — hostile to programmatic API consumers,
// and inconsistent with the JSON-shaped errors every other handler
// emits. The 1MB limit is the documented contract (see
// docs/api/API_REFERENCE.md → "Request body limits"); this middleware
// surfaces it as data rather than markup.
//
// Implementation note: declared as a `function` expression (not an
// arrow) so that Express's 4-arg arity detection (used to distinguish
// error handlers from regular middleware) survives any downstream code
// transformation that might rename or drop unused parameters.
function payloadTooLargeHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (!err || typeof err !== 'object') return next(err);
  const e = err as { type?: string; status?: number; statusCode?: number; message?: string };
  // A body that is not valid JSON used to fall through to Express's default
  // error handler: an HTML page with a full stack trace and this machine's
  // absolute paths — served to remote callers under --allow-remote. Every
  // /v1 error is JSON; this one is no exception.
  if (e.type === 'entity.parse.failed' || (err instanceof SyntaxError && (e.status === 400 || e.statusCode === 400))) {
    res.status(400).json({
      success: false,
      errorCode: 'validation.bad-body' satisfies ErrorCode,
      error: 'Request body is not valid JSON.',
      hint: 'Send a JSON object with Content-Type: application/json.',
    });
    return;
  }
  const isTooLarge = e.type === 'entity.too.large' || e.status === 413 || e.statusCode === 413;
  if (!isTooLarge) return next(err);
  res.status(413).json({
    success: false,
    errorCode: 'payload.too-large' satisfies ErrorCode,
    error: 'Request body exceeds the 1MB limit',
    code: 'PAYLOAD_TOO_LARGE',
    limit: '1mb',
    hint: 'Split large exports/imports into smaller batches, or stream them via the CLI (`memesh export` / `memesh import`) which reads/writes files directly and is not subject to the per-request 1MB cap.',
  });
}
app.use('/v1/', payloadTooLargeHandler);

// --- Security headers ---
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// --- Health ---
app.get('/v1/health', (_req, res) => {
  try {
    const db = getDatabase();
    const count = db.prepare(`
      SELECT
        COUNT(*) AS c,
        SUM(CASE WHEN json_extract(metadata, '$.demo') = 1 THEN 1 ELSE 0 END) AS demo_c
      FROM entities
    `).get() as CountRow & { demo_c: number | null };
    res.json({
      success: true,
      data: {
        status: 'ok',
        version: packageVersion,
        entity_count: count.c,
        demo_entity_count: count.demo_c ?? 0,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // F15: Provide actionable error message for database initialization failures
    if (message === 'Database not opened') {
      res.status(503).json({
        success: false,
        errorCode: 'server.internal' satisfies ErrorCode,
        error: 'Database not initialized',
        details: 'MeMesh database failed to open at startup. Check server logs for details, or run "memesh doctor" to diagnose.',
      });
    } else {
      res.status(500).json({ success: false, errorCode: 'server.internal' satisfies ErrorCode, error: message });
    }
  }
});

// --- Doctor (structured diagnostics for the FeedbackWidget) ---
//
// The dashboard FeedbackWidget calls this when a user opts to
// "include system info" in a feedback issue. Returning the same
// `DoctorResult` shape the CLI emits with `--json` lets us evolve
// the diagnostic surface in one place without divergence.
//
// SecretSafe defence: doctor itself never reads secret-bearing fields, but
// a regex sweep belt-and-suspenders any future check that accidentally
// includes one. Shared with the CLI's `memesh feedback` egress —
// redactSecrets lives in core/paths.ts, the module that owns redaction.

function dashboardDoctorReport(result: DoctorResult): DoctorResult {
  const checks = result.checks.map(check => (
    check.fixId === 'plugin-cache-refresh' && !currentPluginCacheHost(packageRoot, packageVersion, check)
      ? { ...check, fixId: undefined }
      : check
  ));
  return { ...result, checks };
}

app.get('/v1/doctor', (_req, res) => handleGet(res, async () => {
  const { runDoctor } = await import('../../core/doctor.js');
  const result = await runDoctor({
    packageRoot,
    packageVersion,
  });
  // Two redactions, in order, before anything leaves the server.
  //
  // `redactSecrets` catches credential shapes (sk-*, ghp_*, AKIA*, Bearer).
  // `redactUserPaths` catches the account name, which no credential pattern
  // matches: doctor names the database, the config file and the PATH entry,
  // and on a normal install all three begin with the home directory. The
  // dashboard's feedback widget builds a PUBLIC GitHub issue body out of
  // this route's output, so an unredacted path here is published verbatim —
  // the CLI half of that leak was closed first, and this is the other half.
  // Redacting server-side rather than in the widget covers every consumer of
  // the route at once, and the browser cannot do it: it does not know the
  // server's HOME.
  //
  // Credentials are redacted in each decoded string value (#523): in the
  // serialised form a line break inside a pasted key is the two characters
  // `\r\n` or `\n\t`, which the key pattern did not see, and the key body
  // was published whole. Only the string values: a pass over the whole
  // serialised report would read it as one document, and one summary
  // holding a lone END line would mask every id and status in it.
  return JSON.parse(redactUserPaths(JSON.stringify(redactTextValues(dashboardDoctorReport(result)))));
}));

const DoctorFixBody = z.object({ id: z.string().min(1).max(100) }).strict();

/**
 * Apply one doctor-prescribed repair after an explicit Dashboard action.
 * GET /v1/doctor remains read-only; the route re-runs doctor before applying
 * so a stale browser cannot turn an unrelated check into a mutation.
 */
app.post('/v1/doctor/fix', (req, res) => handlePost(DoctorFixBody, req, res, async ({ id }) => {
  const { runDoctor } = await import('../../core/doctor.js');
  const before = await runDoctor({ packageRoot, packageVersion });
  const check = before.checks.find((candidate) => candidate.id === id);
  if (!check || !check.fixId) {
    throw new HttpError(400, 'operation.failed', 'This diagnostic has no automatic repair.');
  }

  let action: unknown;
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
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isDoctorFixPermissionError(error)) {
      throw new HttpError(
        500,
        'operation.permission-denied',
        'MeMesh cannot modify the local files required for this repair. Start `memesh serve` from your own Terminal, and retry. If it still fails, run `memesh doctor`.',
      );
    }
    throw error;
  }

  const after = await runDoctor({ packageRoot, packageVersion });
  const safe = (value: unknown) => JSON.parse(redactUserPaths(JSON.stringify(redactTextValues(value))));
  return {
    action: safe(action),
    before: safe({ status: before.status, checks: [check] }),
    after: safe(dashboardDoctorReport(after)),
    restartRequired: check.fixId === 'plugin-cache-refresh',
  };
}, { errorStatus: 500, errorCode: 'server.internal' }));

// DX: every POST endpoint used to repeat a 10-line safeParse + 400
// error mapping + try/catch + 200/400 block. handlePost factors that
// into one place. Async handlers are fine — Promise.resolve unifies
// sync (remember/forget) and async (consolidate) code paths.
/**
 * express.json() only parses Content-Type: application/json; anything else
 * leaves req.body undefined, and the Zod message for that ("expected object,
 * received undefined") sent users off to fix their BODY when the problem was
 * the header. One owner: the review of the first version found the guard in
 * handlePost while the three hand-rolled POST routes (recall, config,
 * config/test) still emitted the confusing message.
 */
function requireJsonBody(req: Request, res: Response): boolean {
  if (req.body !== undefined) return true;
  res.status(400).json({
    success: false,
    errorCode: 'validation.bad-body' satisfies ErrorCode,
    error: 'No JSON body was parsed from this request.',
    hint: 'Send the payload with Content-Type: application/json.',
  });
  return false;
}

/**
 * A handler-thrown error that already knows its HTTP mapping. Both envelope
 * owners (handleGet / handlePost) translate it verbatim, so a route whose
 * failure semantics differ from the default (404 not-found, a domain 400
 * with its own errorCode) states that INSIDE its handler instead of
 * re-implementing the whole envelope — which is how the validation-error
 * text forked into four formats and `/v1/entities` ended up JSON-dumping
 * raw Zod internals at clients.
 */
class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function sendError(res: Response, err: unknown, fallbackStatus: number, fallbackCode: ErrorCode): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ success: false, errorCode: err.code, error: err.message });
    return;
  }
  res.status(fallbackStatus).json({
    success: false,
    errorCode: fallbackCode,
    // A write refused because the data folder is read-only names the folder and the fix, not SQLite's bare sentence.
    error: failureMessage(err),
  });
}

/** The one rendering of a Zod failure — `path: message` joined by '; '.
 *  Every validation error on the HTTP surface goes through here. */
function zodErrorText(error: z.ZodError): string {
  return error.issues.map(i => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

/** Validate query params. On failure answers 400 `validation.bad-param`
 *  (same text rule as bodies) and returns null — the route returns. */
function parseQuery<T>(schema: z.ZodType<T>, req: Request, res: Response): T | null {
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ success: false, errorCode: 'validation.bad-param' satisfies ErrorCode, error: zodErrorText(parsed.error) });
    return null;
  }
  return parsed.data;
}

/** The `:id` route-param guard — used to be pasted at three sites. */
function requireIdParam(req: Request, res: Response): number | null {
  const id = parseInt(String(req.params.id), 10);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ success: false, errorCode: 'validation.bad-param' satisfies ErrorCode, error: 'invalid id' });
    return null;
  }
  return id;
}

function handlePost<T>(
  schema: z.ZodType<T>,
  req: Request,
  res: Response,
  handler: (data: T) => unknown | Promise<unknown>,
  opts?: {
    /** Route accepts an absent body (all-defaults schema): `{}` is parsed
     *  instead of answering 400 for the missing Content-Type. */
    allowEmptyBody?: boolean;
    /** HTTP mapping for a non-HttpError throw. Defaults to the POST
     *  convention 400 `operation.failed`; probe-style routes whose failures
     *  are genuinely server-side pass 500 `server.internal`. */
    errorStatus?: number;
    errorCode?: ErrorCode;
  },
): void {
  if (!opts?.allowEmptyBody && !requireJsonBody(req, res)) return;
  const parsed = schema.safeParse(req.body ?? (opts?.allowEmptyBody ? {} : undefined));
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      errorCode: 'validation.bad-body' satisfies ErrorCode,
      error: zodErrorText(parsed.error),
    });
    return;
  }
  // `Promise.resolve().then(() => handler(...))`, not
  // `Promise.resolve(handler(...))`. The second form CALLS the handler before
  // the promise exists, so a SYNCHRONOUS throw escapes past the `.catch` below
  // and lands in Express's default error handler — which answers with an HTML
  // page. Measured (on the since-retired `POST /v1/verify`, whose handler
  // threw synchronously on a nonexistent workdir): a `500 text/html` response
  // carrying a stack trace and the absolute install path, to a client that
  // every other route has taught to expect JSON. Any handler passed here that
  // throws before its first await reproduces it — the guard is
  // load-bearing for every POST route, not for that one example. `handleGet`
  // already uses this shape; this one did not.
  Promise.resolve()
    .then(() => handler(parsed.data))
    .then((data) => res.json({ success: true, data }))
    .catch((err: unknown) => sendError(res, err, opts?.errorStatus ?? 400, opts?.errorCode ?? ('operation.failed' satisfies ErrorCode)));
}

// DX: read-only GET endpoints that just compute-a-value-and-return used to
// each hand-roll the identical `try { res.json({success,data}) } catch { 500 }`
// block. handleGet factors that into one place so the server-error response
// shape (500 + `success:false`) can never drift between endpoints. Promise
// support unifies the sync (graph/stats) and async (dynamic-import) handlers.
// (Also used by the two POST /v1/demo routes — they take no body, and their
// response contract is exactly this shape.)
function handleGet<T>(res: Response, produce: () => T | Promise<T>): void {
  Promise.resolve()
    .then(produce)
    .then((data) => res.json({ success: true, data }))
    .catch((err: unknown) => sendError(res, err, 500, 'server.internal' satisfies ErrorCode));
}

// --- Remember ---
app.post('/v1/remember', (req, res) => handlePost(RememberBody, req, res, (data) => remember({ ...data, sourceHost: 'http' })));

// --- Recall ---
app.post('/v1/recall', (req, res) => handlePost(RecallBody, req, res, async (data) => {
  // FTS5 recall and conflict annotation are owned by core so transports
  // cannot drift on the wrapping rule.
  // HTTP has no project binding: a word recall here spans every project, and so
  // does a recall by id (it used to be limited to memories with no project, so a
  // memory the word search returned could not be fetched by its own id).
  const result = await recallWithConflicts(data);
  const { entities, conflicts, retrieval } = result;
  // Always return {data_notice, entities, retrieval, results?, conflicts?}
  // to match API_REFERENCE.md and MCP's documented envelope (issue #159).
  // `retrieval` reports mode / degraded / truncated in-band.
  return { data_notice: MEMORY_DATA_NOTICE, entities, retrieval, ...('results' in result ? { results: result.results } : {}), ...(conflicts.length > 0 ? { conflicts } : {}) };
}));

// --- Forget / Consolidate / Export / Import / Learn / Verify ---
// All 6 follow the same shape; handlePost above does the heavy lifting.
app.post('/v1/forget', (req, res) => handlePost(ForgetBody, req, res, (data) => {
  const result = forget(data);
  // Match CLI/MCP failure semantics: removing nothing is not a success.
  // Keep the core's archive/removal and selector safety rules unchanged.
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
    res.status(410).json({ success: false, errorCode: 'route.retired' satisfies ErrorCode, error });
  });
}
app.post('/v1/export',      (req, res) => handlePost(ExportBody, req, res, exportMemories));
app.post('/v1/import',      (req, res) => handlePost(ImportBody, req, res, importMemories));
app.post('/v1/learn',       (req, res) => handlePost(LearnBody, req, res, (data) => learn({ ...data, sourceHost: 'http' })));
// --- Why --- file attribution from the graph side only. Commit hashes come
// from the caller (see WhySchema) — this route runs no git, ever.
app.post('/v1/why', (req, res) => handlePost(WhyBody, req, res, async (data) => {
  const { explainCommits } = await import('../../core/why.js');
  return explainCommits(getDatabase(), {
    file: data.file,
    // `(data.commits ?? [])` filled a missing field in, and that erased the
    // one distinction this route cannot recover: `commits` is OPTIONAL, so a
    // caller who forgot it got `{commits: [], abstentions: []}` — success
    // shaped, and indistinguishable from "this file has no remembered
    // commits". Pass the absence through undefined and core answers
    // `no_commits_supplied`. The route still runs no git, ever.
    commits: data.commits?.map((hash) => ({ hash })),
    project: data.project ?? null,
    limit: data.limit,
  });
}));
// Codex review round 1, item 2: GET used to re-validate a READ through the
// same strict enum POST writes are validated against, so a `briefing` value
// already on disk that predates this version's known levels (or a
// hand-edited config.json) made `ConfigBody.strip().parse(readConfig())`
// throw a ZodError, which `handleGet` turns into a 500 — a user with a bad
// stored value could not even read their own config to see what was wrong.
// `core/config.ts`'s `readConfig()` already passes `briefing` through
// UNVALIDATED on purpose (see that file's `MeMeshConfig.briefing` comment);
// the strict enum belongs on WRITE only. `ConfigReadBody` mirrors
// `ConfigBody` with that one field loosened — still typed, still stripped
// of genuinely unknown TOP-LEVEL keys, just not re-validated against the
// finite level list a read must survive regardless.
//
// Round 3 re-review, item 2: `z.string()` was still a re-validation — it
// made `readConfig()`'s widened `briefing?: unknown` throw HERE instead,
// for exactly the non-string case (`{"briefing":42}`) round 3 found: GET
// would still 500 on a number even after `readConfig()` stopped discarding
// it. `z.unknown()` accepts whatever `readConfig()` now hands back —
// including `null`, which round 5 (Codex round 4 re-review, item 2) made
// `resolveBriefingLevel` classify as an INVALID stored value (default level
// + a recorded reason), not "not set" (only the key being genuinely absent
// means that; this schema's job is unchanged either way — accept the raw
// value on read, whatever it is, and let the resolver decide validity) —
// so GET can never throw on this field again, on any JSON type. `sessionLimit`
// (#431) gets the same split just below it: a stored value is returned as
// given, never re-validated on read.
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
  // #431 — the documented range, enforced on write only.
  sessionLimit: z.number().int().min(SESSION_LIMIT_MIN).max(SESSION_LIMIT_MAX).optional(),
  autoUpdate: z.enum(['off', 'patch', 'minor', 'major']).optional(),
  setupCompleted: z.boolean().optional(),
  // #360 — same key as `memesh config set briefing`. Strict here: this is
  // the WRITE path, and an unknown level must be a loud 400, not a value
  // silently accepted and only reported as wrong later, at read time.
  briefing: z.enum(BRIEFING_LEVELS as [string, ...string[]]).optional(),
}).strict();

// The response is a READ of what `updateConfig` stored, so it is parsed with
// the read schema: the write-side enum must not turn an already-saved change
// into a 400 just because some other stored `briefing` (or `sessionLimit`) is
// invalid.
app.post('/v1/config', (req, res) => handlePost(ConfigBody, req, res, (data) =>
  ConfigReadBody.parse(updateConfig(data))));

// --- Update status ---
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
        // Codex rounds 32 / 34 / 35: suppress the recommended command
        // ONLY when we're certain the maintainer-deprecated install
        // has no upgrade target on npm yet. "Certain" means:
        //   1. latestVersion is the SAME as the installed version, AND
        //   2. that equality came from a FRESH lookup (round 35).
        // Cached/stale equality could be wrong if a replacement was
        // published since the last successful check. Null-latest
        // (round 34, version-lookup failed) is also unknown. In
        // every uncertain case we keep the command so the dashboard
        // has an actionable path — `memesh update` resolves @latest
        // at install time and will succeed if a replacement exists.
        recommendedCommand: (
          update?.currentVersionDeprecated
          && update.latestVersion
          && update.latestVersion === update.currentVersion
          && update.freshness === 'fresh'
        ) ? null : installSupport.recommendedCommand,
        // Surface deprecation state so the dashboard can render the
        // security warning. Without these the SettingsTab only shows
        // generic update-available text and a deprecated install
        // appears healthy in the UI.
        currentVersionDeprecated: update?.currentVersionDeprecated ?? false,
        deprecationMessage: update?.deprecationMessage ?? null,
    };
}));

// --- Stats / Analytics ---
// Read-only aggregations from the DB; the query shapes live in
// src/core/{stats,analytics}.ts so CLI/MCP can call the same logic without
// re-implementing the SQL. (`/v1/graph` and `/v1/graph/evidence` were removed
// with the dashboard's Knowledge Graph tab, #237 — no other client called them.)

// --- Task state (Project tab) ---
// What the owner STATED about a project with `memesh task` — goal / next /
// blocked / done — read straight from the task-state entity. Absent fields are
// returned absent: the dashboard renders "not stated", never a guess.
// The key is used exactly as sent — no trimming, no path handling. Reads must
// keep reaching a legacy project key already stored (even a path-shaped one);
// only WRITES refuse a path (#527). Blank and over-long are still refused.
const TaskStateQuerySchema = z.object({
  project: z.string().max(AGENT_SCOPE_ID_MAX_LENGTH).refine((value) => value.trim().length > 0, 'project must not be empty'),
});
app.get('/v1/task-state', (req, res) => {
  const parsed = TaskStateQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      errorCode: 'validation.bad-param' satisfies ErrorCode,
      error: 'project query parameter is required (the project name as shown by /v1/projects)',
    });
    return;
  }
  handleGet(res, () => getTaskState(parsed.data.project));
});
// --- Briefing index (Project tab, #323) ---
// The durable-memory index the briefing and the SessionStart block close
// with at `standard`/`full` (#360; `minimal` never includes it) — one line
// per decision / lesson / pattern / reference, newest first, capped — for
// the same project name /v1/task-state takes. This endpoint itself is not
// level-gated: it always returns the index for a project regardless of the
// configured `briefing` level, same as `memesh briefing --index`. Rendered
// by the same leaf, so the dashboard shows exactly what an agent is given.
app.get('/v1/briefing-index', (req, res) => {
  const parsed = TaskStateQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      errorCode: 'validation.bad-param' satisfies ErrorCode,
      error: 'project query parameter is required (the project name as shown by /v1/projects)',
    });
    return;
  }
  handleGet(res, () => ({
    project: parsed.data.project,
    // The staleness window travels with the data so the dashboard's copy
    // cannot restate a frozen number and drift from it.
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
// --- Demo seeder ---
//
// SDD plan SPEC-4: a fresh install renders empty charts. The dashboard
// onboarding banner POSTs to these endpoints so the user gets a
// one-click tour without leaving the GUI to run `memesh demo` from a
// terminal. The CLI command remains for headless / CI flows.
// handleGet on a POST route is deliberate: these take no body, and their
// response contract (success envelope, 500 server.internal on failure) is
// exactly the compute-and-return shape handleGet owns.
app.post('/v1/demo/seed', (_req, res) => handleGet(res, async () => {
  const { seedDemo } = await import('../../core/demo.js');
  return seedDemo(getDatabase());
}));
app.post('/v1/demo/reset', (_req, res) => handleGet(res, async () => {
  const { seedDemo } = await import('../../core/demo.js');
  return seedDemo(getDatabase(), { reset: true });
}));

// --- Projects ---
//
// Lists distinct projects extracted from entity tags (`project:*`) and entity
// name prefixes. Used by the dashboard Browse / Lessons tabs to populate
// per-project filter chips so users can scope memory exploration to one
// codebase at a time.
app.get('/v1/projects', (_req, res) => handleGet(res, () => computeProjects(getDatabase())));

// --- Patterns ---
// `categories` is the MCP tool's filter: comma-separated or repeated.
const PatternsQuerySchema = z.object({
  categories: z.union([z.string(), z.array(z.string())]).optional()
    .transform((v) => (v === undefined ? undefined : (Array.isArray(v) ? v : [v]).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean)))
    .pipe(UserPatternsSchema.shape.categories),
});
app.get('/v1/patterns', (req, res) => {
  // `categories[]=x` and `categories[a]=x` are other keys to this parser; ignored,
  // they would answer 200 with every category, as if no filter had been asked for.
  if (Object.keys(req.query).some((key) => key.startsWith('categories['))) {
    res.status(400).json({ success: false, errorCode: 'validation.bad-param' satisfies ErrorCode, error: 'categories: use ?categories=a,b or repeat ?categories=a&categories=b' });
    return;
  }
  const query = parseQuery(PatternsQuerySchema, req, res);
  if (!query) return;
  handleGet(res, () => computePatterns(getDatabase(), query.categories));
});

// --- Dream proposals (Insights tab) ---
//
// Backs the dashboard's Insights surface, replacing CLI-only
// `memesh dream list` / `accept` / `reject`. The dreamer's propose-
// then-review pattern (see src/core/dreamer.ts) only generates value
// when there is an interactive review surface; without these endpoints
// proposals piled up indefinitely in the dream_proposals table, which
// is why the maintainer reported "knowledge graph 很多memory沒有
//被好好消化".
const DreamProposalsQuerySchema = z.object({
  status: z.enum(['pending', 'applied', 'rejected', 'all']).default('pending'),
});
app.get('/v1/dream/proposals', (req, res) => {
  const query = parseQuery(DreamProposalsQuerySchema, req, res);
  if (!query) return;
  handleGet(res, async () => {
    const { listProposals } = await import('../../core/dreamer.js');
    const db = getDatabase();
    // listProposals takes a single status; for 'all' we run the
    // pending+applied+rejected union.
    return query.status === 'all'
      ? [...listProposals(db, 'pending'), ...listProposals(db, 'applied'), ...listProposals(db, 'rejected')]
      : listProposals(db, query.status);
  });
});

// Full proposed_digest content (observations, tags, source_ids) for the
// detail view in the Insights tab — listProposals only returns a
// truncated preview.
//
// Older proposals may carry validation warnings inside the digest blob.
// This endpoint JSON-parses the blob and returns it whole, so the
// `validation_warnings` field passes through untouched and is the
// channel the dashboard reads to render its "Flagged claims" section.
// No additional projection is needed — adding/removing fields on the
// digest blob automatically flows through here.
app.get('/v1/dream/proposals/:id', (req, res) => {
  const id = requireIdParam(req, res);
  if (id === null) return;
  handleGet(res, () => {
    const row = getDatabase().prepare(
      'SELECT id, project, cluster_key, source_ids, proposed_digest, prompt_version, status, reason, created_at, reviewed_at, source_kind, kind FROM dream_proposals WHERE id = ?'
    ).get(id) as { proposed_digest: string; source_ids: string; [k: string]: unknown } | undefined;
    if (!row) {
      throw new HttpError(404, 'resource.not-found', `proposal #${id} not found`);
    }
    let digest: unknown = null;
    let sourceIds: unknown = [];
    try { digest = JSON.parse(row.proposed_digest); } catch { /* corrupt — surface as null */ }
    try { sourceIds = JSON.parse(row.source_ids); } catch { /* leave empty */ }
    return { ...row, proposed_digest: digest, source_ids: sourceIds };
  });
});

app.post('/v1/dream/proposals/:id/accept', (req, res) => {
  const id = requireIdParam(req, res);
  if (id === null) return;
  handleGet(res, async () => {
    // The import happens FIRST, alone: if the module fails to load, the
    // throw below is the import error and falls through to 500 — which is
    // then the truth. Domain outcomes are re-thrown as HttpError so the
    // envelope owner maps them without a hand-rolled catch chain.
    const dreamer = await import('../../core/dreamer.js');
    try {
      const kg = new KnowledgeGraph(getDatabase());
      return dreamer.applyProposal(getDatabase(), id, kg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // NothingToClaimError is an outcome, not a failure: the server resolved
      // the proposal (to rejected) and is reporting that accepting it is
      // impossible. As a 500 it read as "the server broke": generic client
      // retry logic retried the 5xx, and the retry — the proposal now being
      // rejected — got a 404, two contradictory errors for one click. 400
      // `operation.failed` is the code already defined as "valid request, but
      // the operation itself rejected it".
      if (err instanceof dreamer.NothingToClaimError) {
        throw new HttpError(400, 'operation.failed', msg);
      }
      if (/not found or not pending/.test(msg)) {
        // applyProposal throws "proposal #X not found or not pending" for
        // invalid IDs — surface as 404 rather than a 500.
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
  if (id === null) return;
  handlePost(RejectBodySchema, req, res, async (data) => {
    const { rejectProposal } = await import('../../core/dreamer.js');
    try {
      rejectProposal(getDatabase(), id, data.reason);
    } catch (err) {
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
  // Cap at 5000 — Browse legitimately fetches the full set for client-side
  // filter / sort / search across the whole DB.
  limit: z.coerce.number().int().min(1).max(5000).default(20),
  // Paging: skip this many of the newest matches. The Project page loads one
  // project's memories a page at a time instead of the newest 2000 of the
  // whole library.
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  // Only this project's memories (the rule `/v1/projects` counts with).
  project: z.string().min(1).max(300).optional(),
  status: z.enum(['all', 'active']).optional(),
}).refine((q) => !(q.type && q.project), {
  message: 'type and project cannot be combined',
  path: ['project'],
});

// --- List entities ---
app.get('/v1/entities', (req, res) => {
  // parseQuery renders the failure as `path: message` like every other
  // validation error — the old inline copy dumped `parsed.error.message`
  // (raw Zod internals JSON) at clients.
  const query = parseQuery(EntitiesQuerySchema, req, res);
  if (!query) return;
  handleGet(res, () => {
    const { type: typeFilter, limit, offset, project, status } = query;
    const includeArchived = status === 'all';
    const kg = new KnowledgeGraph(getDatabase());
    // Neither branch counts as a use.
    //
    // `listByType` never has (it documents itself as "a type browse is a
    // catalogue read"), and `listRecent` did — so the SAME route re-ranked
    // memories or not depending on whether a filter was set. This is the
    // dashboard's Browse listing, and `EntitiesQuerySchema` caps `limit` at
    // 5000 because "Browse legitimately fetches the full set": opening a tab
    // bumped `access_count` and stamped `last_accessed_at = now` on up to
    // five thousand memories, which is the export defect five times over and
    // triggered by looking rather than by taking a backup.
    // Shown like recall (#523): a credential stored before redaction is
    // masked here, the stored row is not touched.
    return (project
      ? kg.listByProject(project, limit, includeArchived, undefined, offset)
      : typeFilter
        ? kg.listByType(typeFilter, limit, includeArchived, undefined, offset)
        : kg.listRecent(limit, includeArchived, undefined, false, offset)).map(shownEntity);
  });
});

// --- Get single entity ---
app.get('/v1/entities/:name', (req, res) => handleGet(res, () => {
  const kg = new KnowledgeGraph(getDatabase());
  const entity = kg.getEntity(String(req.params.name));
  if (!entity) {
    throw new HttpError(404, 'resource.not-found', `Entity "${String(req.params.name)}" not found`);
  }
  return shownEntity(entity);
}));

// --- Start server ---
const HOST = process.env.MEMESH_HTTP_HOST || '127.0.0.1';
const PORT = parseInt(process.env.MEMESH_HTTP_PORT || '3737');
const ALLOW_REMOTE_BY_ENV = /^(1|true|yes)$/i.test(process.env.MEMESH_HTTP_ALLOW_REMOTE || '');

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

/**
 * Loopback by name or by address. An IPv6 address is compared in its canonical
 * form, so `0:0:0:0:0:0:0:1` and `::ffff:7f00:1` count like `::1` and
 * `::ffff:127.0.0.1`; a name that merely starts with `127.` (`127.evil.example`)
 * is a hostname, not an address, and does not.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (normalized === 'localhost') return true;
  const family = isIP(normalized);
  if (family === 4) return normalized.startsWith('127.');
  if (family !== 6) return false;
  let canonical: string;
  try {
    canonical = new URL(`http://[${normalized}]/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (canonical === '::1') return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(canonical);
  return mapped !== null && (parseInt(mapped[1], 16) >> 8) === 127;
}

// JSON 404 catch-all — MUST be registered after every route + middleware.
// Without this, Express falls back to its default text/html 404 page,
// which breaks the JSON contract every other route honors: clients
// (CLI, dashboard, third-party) that pipe responses into `JSON.parse`
// choke on `<!DOCTYPE html>`. Loopback /v1/health, /favicon.ico, and
// /dashboard are matched above and never reach this layer.
app.use((req, res) => {
  res.status(404).json({
    success: false,
    errorCode: 'route.not-found' satisfies ErrorCode,
    code: 'NOT_FOUND',
    error: `No route for ${req.method} ${req.path}`,
  });
});

export function startServer(
  host = HOST,
  port = PORT,
  opts?: {
    allowRemote?: boolean;
    /**
     * Opt-IN to the background update-cache fill. Only the CLI `serve`
     * command sets this — a user-launched, long-lived, online server.
     * Inference from VITEST/NODE_ENV was tried first and was wrong twice
     * over: `npm run build`'s smoke test and the packaged-dashboard e2e
     * both start real servers outside any test runner, and were making
     * live npm-registry calls (the local one writing into the
     * developer's real ~/.memesh) on every build.
     */
    autoUpdateCheck?: boolean;
    /** Test seams for the background update-cache fill. */
    updateCheckImpl?: typeof checkForUpdate;
    lastUpdateCheckImpl?: typeof getLastUpdateCheck;
  }
): ReturnType<typeof app.listen> {
  // Before the first file this server would create (the remote token below, the data folder): a Node that cannot run
  // MeMesh leaves nothing behind.
  assertNodeSupported();
  const allowRemote = opts?.allowRemote ?? ALLOW_REMOTE_BY_ENV;
  const isRemote = !isLoopbackHost(host);
  if (!allowRemote && isRemote) {
    throw new Error(
      `Refusing to bind MeMesh HTTP server to non-loopback host "${host}" without explicit remote access opt-in. Use --allow-remote or MEMESH_HTTP_ALLOW_REMOTE=true.`
    );
  }
  if (allowRemote && !isRemote) {
    // The opt-in is about the ADDRESS, and on a loopback bind it changes
    // nothing: no token, no auth, reachable only from this machine. Someone
    // who typed it meant to expose the server, so say plainly that it did not
    // happen rather than letting them assume it did.
    process.stderr.write(
      `MeMesh HTTP: --allow-remote has no effect on loopback host "${host}" — the server stays local ` +
      'and no bearer token is generated. Add --host <address> to bind somewhere reachable.\n'
    );
  }
  if (isRemote) {
    // F3: non-loopback bind requires bearer-token auth on every request.
    // We load (or generate-and-persist) the token before app.listen so a
    // freshly-installed user is not silently exposed during the moment
    // between listen() resolving and the first 401-emitting request.
    const loaded = loadOrCreateRemoteToken();
    remoteToken = loaded.token;
    process.stderr.write(remoteTokenStartupNotice(loaded));
  }
  // NB: previously this `else` branch unconditionally set `remoteToken
  // = null`, which would silently de-authenticate any *already-running*
  // remote listener attached to the same Express app. Auth is now
  // decided per listener in `bearerAuth` (`serverAuthRequired`, keyed on the
  // http.Server a request arrived on), so the token only matters for
  // connections that arrived on a remote-bound listener. Leaving the token in place is
  // safe: loopback requests skip the check before it's read.

  // F15: Startup health check — fail fast with actionable error if DB
  // cannot be opened. Previously, openDatabase() failure was an uncaught
  // promise rejection in CLI async action, leaving the server running
  // but returning 500 on every request with cryptic "Database not opened"
  // message. Now we validate and provide clear remediation steps.
  try {
    openDatabase();
    // Verify DB is actually usable (schema exists, can query)
    const db = getDatabase();
    db.prepare('SELECT COUNT(*) FROM entities').get();
  } catch (err) {
    // A Node below the floor is one sentence, said once: the caller prints the
    // thrown error. The path, diagnosis and fix below would repeat it.
    if (isUnsupportedNode(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(databaseOpenFailureReport(err, getDbPath()));
    throw new Error(`Database initialization failed: ${message}`, { cause: err });
  }

  // A running server IS online, so it fills the npm update-check cache
  // itself instead of asking the user to. The doctor used to WARN "no
  // cached npm update check yet — run `memesh status` once while online",
  // and the dashboard nagged it on every tab; the user's verdict on being
  // told to run a command whose only effect the server can produce itself:
  // 「脫褲子放屁」. Fire-and-forget: never delays listen, skips when the
  // cache is already fresh, and stays silent on failure — doctor and
  // `memesh status` keep reporting the cache state honestly, so a
  // swallowed error here hides nothing. Strictly opt-in (see the option
  // doc above) with an env kill-switch for automation that spawns the
  // real CLI, e.g. the packaged-dashboard e2e smoke.
  const injectedUpdateSeam = Boolean(opts?.updateCheckImpl || opts?.lastUpdateCheckImpl);
  const updateCheckWanted = opts?.autoUpdateCheck === true || injectedUpdateSeam;
  if (updateCheckWanted && !process.env.MEMESH_SKIP_UPDATE_CHECK) {
    void (async () => {
      const readLast = opts?.lastUpdateCheckImpl ?? getLastUpdateCheck;
      const refresh = opts?.updateCheckImpl ?? checkForUpdate;
      const cached = readLast(packageVersion);
      if (cached && (cached.freshness === 'fresh' || cached.freshness === 'cached')) return;
      await refresh(packageVersion);
    })().catch(() => { /* offline is fine */ });
  }

  const server = app.listen(port, host, () => {
    // F15: Show actual bound address, not the input parameter. When port=0
    // (random port), the input shows "http://127.0.0.1:0" which is confusing.
    //
    // There is no `else` branch any more, and its absence is the fix. It
    // printed the REQUESTED host:port whenever `server.address()` came back
    // null — which is exactly what happens when the bind failed. Measured: with
    // another process holding the port, `memesh serve` printed
    // "running at http://127.0.0.1:3972", printed the dashboard URL, and exited
    // 0. The user opens that URL and sees somebody else's knowledge graph, with
    // nothing anywhere saying why, and any supervisor or CI step records a
    // successful start. Announcing a server we did not bind is worse than
    // saying nothing.
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      console.log(`MeMesh HTTP server running at http://${addr.address}:${addr.port}`);
    }
  });

  // And the reason the bind failed has to reach the user. Without this there
  // was no 'error' listener at all, so Node's default took over — the process
  // died (or, worse, the callback above had already claimed success).
  server.on('error', (err: NodeJS.ErrnoException) => {
    const where = `${host}:${port}`;
    if (err.code === 'EADDRINUSE') {
      console.error(`MeMesh: cannot start — ${where} is already in use.`);
      console.error(`MeMesh: stop whatever is listening there, or pick another port with --port <n>.`);
    } else if (err.code === 'EACCES') {
      console.error(`MeMesh: cannot start — not permitted to bind ${where}.`);
      console.error(`MeMesh: ports below 1024 need elevated privileges; pick a port above 1024 with --port <n>.`);
    } else {
      console.error(`MeMesh: cannot start on ${where} — ${err.message}`);
    }
    process.exit(1);
  });
  // Tag this listener as auth-required-or-not. bearerAuth reads this
  // back via `req.socket.server` so the requirement is per-listener,
  // not process-global.
  serverAuthRequired.set(server, isRemote);
  return server;
}

// Exported for tests only. Lets a test fixture inject a known token
// without going through the file-system persistence path.
export function __setRemoteTokenForTest(value: Buffer | null): void {
  remoteToken = value;
}

// If run directly (not imported)
const isMain = process.env.MEMESH_CLI_SERVE !== '1'
  && process.argv[1]
  && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain || process.argv[1]?.endsWith('memesh-http')) {
  let server: ReturnType<typeof startServer>;
  try {
    server = startServer();
  } catch (err) {
    // Same treatment as the CLI `serve` path: the refusal message is
    // actionable on its own and does not need a stack trace wrapped round it.
    console.error(`MeMesh: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  function shutdown() {
    server.close();
    try { closeDatabase(); } catch {}
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export { app };  // for testing
