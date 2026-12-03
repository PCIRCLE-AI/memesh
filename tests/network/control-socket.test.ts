// The control socket, starting and stopping, with stand-in bridges: no native file.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBridge, stopBridge } from '../../src/network/bridge-control.js';
import { readStatus, statusPath, writeStatus } from '../../src/network/bridge-state.js';
import { controlPath, holdControlSocket, identityOf, probeBridge, removeStaleSocket, takeOverStaleLock } from '../../src/network/control-socket.js';
import { ensureIdentity, ensureNetworkDir } from '../../src/network/identity.js';
import { parseLink } from '../../src/network/invites.js';
import { bridgeUp, createLink, createNetwork, getNetworkStatus } from '../../src/network/operations.js';
import { createRoster, signRoster } from '../../src/network/roster.js';
import { insertConfig, openNetworkStore } from '../../src/network/store.js';
import { childEnv, networkMetadataPath, type NetworkContext } from '../../src/network/types.js';
import { readFileSnapshot } from '../helpers/fs-snapshot.js';
import { buildTree, contextFor, makeHome, removeTree, type Tree } from './helpers.js';

const NETWORK_ID = '0123456789abcdef0123456789abcdef';
const FAKE_SOURCE = path.resolve(import.meta.dirname, 'fixtures/fake-bridge.mjs');
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Windows named pipes are unverified: nobody has run this path there.
describe.skipIf(process.platform === 'win32')('the bridge control socket', () => {
  let tree: Tree;
  let scratch: string;
  let fakeBridge: string;
  let home: string;
  let ctx: NetworkContext;
  const children: ChildProcess[] = [];

  /** A process holding this data dir's socket, behaving as `mode` says. */
  const startFake = async (mode: string, target: NetworkContext = ctx): Promise<ChildProcess> => {
    const child = spawn(process.execPath, [fakeBridge, 'serve'], { stdio: 'ignore', env: { ...childEnv(target), FAKE_MODE: mode } });
    children.push(child);
    await expect.poll(() => fs.existsSync(controlPath(target.dataDir)), { timeout: 10_000 }).toBe(true);
    return child;
  };

  const seedJoined = (target: NetworkContext, relay = 'off'): void => {
    const identity = ensureIdentity(target.dataDir);
    const signed = signRoster(identity, createRoster(NETWORK_ID, {
      machine_id: identity.machineId, name: 'mac', person: 'kt', joined_at: new Date().toISOString(),
    }));
    const db = openNetworkStore(networkMetadataPath(target.dataDir));
    insertConfig(db, {
      network_id: NETWORK_ID, owner_id: identity.machineId, machine_id: identity.machineId,
      machine_name: 'mac', person: 'kt', relay_url: relay, roster_json: signed.roster_json, roster_signature: signed.signature,
    }, Date.now());
    db.close();
  };

  /** A socket file nobody holds: what a killed process leaves behind. */
  const leaveStaleSocket = async (target: NetworkContext): Promise<void> => {
    const child = await startFake('running', target);
    child.kill('SIGKILL');
    await expect.poll(() => alive(child.pid as number)).toBe(false);
    expect(fs.lstatSync(controlPath(target.dataDir)).isSocket()).toBe(true);
  };

  beforeAll(async () => {
    tree = await buildTree({ cli: true });
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-sock-'));
    fakeBridge = path.join(scratch, 'fake-bridge.mjs');
    fs.copyFileSync(FAKE_SOURCE, fakeBridge);
  });
  beforeEach(() => {
    home = makeHome('sk-');
    ctx = { ...contextFor(tree, home), bridgeEntry: fakeBridge };
    fs.mkdirSync(path.join(ctx.dataDir, 'network'), { recursive: true });
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    removeTree(home);
  });
  afterAll(() => {
    removeTree(tree.root);
    removeTree(scratch);
  });

  describe('what a probe says', () => {
    it('no socket: not running', async () => {
      expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'not-running' });
    });

    it('the same data dir in other letter case is the same bridge on a case-insensitive disk', async () => {
      const upper = path.join(path.dirname(ctx.dataDir), path.basename(ctx.dataDir).toUpperCase());
      const caseInsensitive = upper !== ctx.dataDir && fs.existsSync(upper);
      if (!caseInsensitive) return; // Nothing to compare on a case-sensitive disk.
      const child = await startFake('running');
      expect(await probeBridge(upper)).toEqual({ kind: 'running', pid: child.pid, ready: true });
    });

    it('a socket file nobody holds: not running', async () => {
      await leaveStaleSocket(ctx);
      expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'not-running' });
    });

    it('a valid reply naming this data dir: running, with the pid it gave', async () => {
      const child = await startFake('running');
      expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'running', pid: child.pid, ready: true });
    });

    it('connected and silent: unresponsive, within the deadline', async () => {
      await startFake('silent');
      const started = Date.now();
      expect(await probeBridge(ctx.dataDir, 300)).toEqual({ kind: 'unresponsive' });
      expect(Date.now() - started).toBeLessThan(3000);
    });

    it('a reply naming another data dir, or nonsense, is not this bridge', async () => {
      const reply = { current: '' };
      const server = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('data', () => socket.end(reply.current));
      });
      await new Promise<void>((resolve) => { server.listen(controlPath(ctx.dataDir), resolve); });
      try {
        reply.current = `${JSON.stringify({ data_dir: '/some/other/dir', pid: 1, ready: true })}\n`;
        expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'unresponsive' });
        reply.current = 'not json\n';
        expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'unresponsive' });
        reply.current = `${JSON.stringify({ data_dir: fs.realpathSync(ctx.dataDir) })}\n`;
        expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'unresponsive' });
        for (const pid of [-5, 0, 1.5]) {
          reply.current = `${JSON.stringify({ data_dir: fs.realpathSync(ctx.dataDir), pid, ready: true })}\n`;
          expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'unresponsive' });
        }
      } finally {
        server.close();
      }
    });

    it.each(['with space', 'q"uo\'te', '測試 café', 'trail '])('a data dir called %j works, whatever the locale', async (name) => {
      const dataDir = path.join(home, name);
      const weird: NetworkContext = { ...ctx, dataDir, dbPath: path.join(dataDir, 'k.db'), env: { ...ctx.env, LC_ALL: 'C', LANG: 'C' } };
      fs.mkdirSync(path.join(dataDir, 'network'), { recursive: true });
      const child = await startFake('running', weird);
      expect(await probeBridge(dataDir)).toEqual({ kind: 'running', pid: child.pid, ready: true });
      expect(await stopBridge(weird)).toEqual({ stopped: true, pid: child.pid });
    });

    it('a real symlink to the folder is the same bridge', async () => {
      const child = await startFake('running');
      const linked = path.join(home, 'via-link');
      fs.symlinkSync(ctx.dataDir, linked);
      expect(linked).not.toBe(ctx.dataDir);
      expect(await probeBridge(linked)).toEqual({ kind: 'running', pid: child.pid, ready: true });
    });
  });

  describe('holding the socket', () => {
    const handlers = { isReady: () => true, stop: () => {}, onProblem: () => {} };
    /** Send raw bytes to the socket and return everything that came back. */
    const raw = (text: string): Promise<string> => new Promise((resolve) => {
      let received = '';
      const socket = net.createConnection(controlPath(ctx.dataDir), () => socket.write(text));
      socket.on('data', (chunk) => { received += chunk.toString(); });
      socket.on('error', () => resolve(received));
      socket.on('close', () => resolve(received));
    });

    it('takes a free socket in a private folder, and removes it on close', async () => {
      ensureNetworkDir(ctx.dataDir);
      const held = await holdControlSocket(ctx.dataDir, handlers);
      if (held.kind !== 'held') throw new Error(held.kind);
      expect(fs.statSync(path.dirname(controlPath(ctx.dataDir))).mode & 0o777).toBe(0o700);
      expect(await probeBridge(ctx.dataDir)).toEqual({ kind: 'running', pid: process.pid, ready: true });
      held.close();
      await expect.poll(() => fs.existsSync(controlPath(ctx.dataDir))).toBe(false);
    });

    it('replaces a stale socket file', async () => {
      await leaveStaleSocket(ctx);
      const held = await holdControlSocket(ctx.dataDir, handlers);
      expect(held.kind).toBe('held');
      if (held.kind === 'held') held.close();
    });

    it('leaves a live holder alone: answered or silent', async () => {
      const answering = await startFake('running');
      expect((await holdControlSocket(ctx.dataDir, handlers)).kind).toBe('already-running');
      expect(alive(answering.pid as number)).toBe(true);
      expect(await probeBridge(ctx.dataDir)).toMatchObject({ kind: 'running', pid: answering.pid });
      answering.kill('SIGKILL');
      await expect.poll(() => alive(answering.pid as number)).toBe(false);
      fs.rmSync(controlPath(ctx.dataDir), { force: true });

      const silent = await startFake('silent');
      expect((await holdControlSocket(ctx.dataDir, handlers)).kind).toBe('holder-unresponsive');
      expect(alive(silent.pid as number)).toBe(true);
      expect(fs.existsSync(controlPath(ctx.dataDir))).toBe(true);
    }, 30_000);

    it('a startup lock left by a dead process does not block; a live one does', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      fs.writeFileSync(lock, `${2 ** 30}\n`, { mode: 0o600 });
      const held = await holdControlSocket(ctx.dataDir, handlers);
      expect(held.kind).toBe('held');
      if (held.kind === 'held') held.close();

      fs.writeFileSync(lock, `${process.pid}\n`, { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lock, old, old);
      await expect(holdControlSocket(ctx.dataDir, handlers)).rejects.toThrowError(/is starting/);
      fs.rmSync(lock);
    }, 20_000);

    it('a path over the socket limit is refused plainly, before anything is installed', () => {
      const dataDir = path.join(home, 'x'.repeat(120));
      const long: NetworkContext = { ...ctx, dataDir, dbPath: path.join(dataDir, 'k.db') };
      expect(() => createNetwork(long, { name: 'mac', person: 'kt', relay: 'off' })).toThrowError(/too long/);
      expect(fs.existsSync(dataDir)).toBe(false);
      return expect(probeBridge(dataDir)).resolves.toEqual({ kind: 'not-running' });
    });

    it('junk on the socket is dropped: nothing is stopped, and the bridge goes on answering', async () => {
      const stop = vi.fn();
      const held = await holdControlSocket(ctx.dataDir, { ...handlers, stop });
      if (held.kind !== 'held') throw new Error(held.kind);
      const token = fs.readFileSync(path.join(ctx.dataDir, 'network/control.token'), 'utf8');
      for (const junk of ['nonsense\n', `{"op":"format","token":"${token}"}\n`, 'x'.repeat(4096)]) {
        await raw(junk);
      }
      expect(stop).not.toHaveBeenCalled();
      expect(await probeBridge(ctx.dataDir)).toMatchObject({ kind: 'running', pid: process.pid });
      held.close();
    });

    it('without the token a request gets no data dir, no pid and no action', async () => {
      const stop = vi.fn();
      const held = await holdControlSocket(ctx.dataDir, { ...handlers, stop });
      if (held.kind !== 'held') throw new Error(held.kind);
      const token = fs.readFileSync(path.join(ctx.dataDir, 'network/control.token'), 'utf8');
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(fs.statSync(path.join(ctx.dataDir, 'network/control.token')).mode & 0o777).toBe(0o600);
      for (const request of [{ op: 'stop' }, { op: 'hello' }, { op: 'stop', token: 'f'.repeat(64) }, { op: 'hello', token: 'f'.repeat(64) }, { op: 'stop', token: 123 }, { op: 'stop', token: token.slice(1) }]) {
        expect(await raw(`${JSON.stringify(request)}\n`)).toBe('');
      }
      expect(stop).not.toHaveBeenCalled();
      // The right one does get an answer, which is what makes the empties above mean something.
      const reply = JSON.parse(await raw(`${JSON.stringify({ op: 'hello', token })}\n`)) as { pid: number };
      expect(reply.pid).toBe(process.pid);
      await raw(`${JSON.stringify({ op: 'stop', token })}\n`);
      await expect.poll(() => stop.mock.calls.length).toBe(1);
      held.close();
    });

    it('a token file left by a crash, or one that is damaged, does not stop a restart', async () => {
      await leaveStaleSocket(ctx);
      const file = path.join(ctx.dataDir, 'network/control.token');
      fs.writeFileSync(file, 'b'.repeat(64), { mode: 0o600 });
      const first = await holdControlSocket(ctx.dataDir, handlers);
      if (first.kind !== 'held') throw new Error(first.kind);
      expect(await probeBridge(ctx.dataDir)).toMatchObject({ kind: 'running', pid: process.pid });
      first.close();
      await expect.poll(() => fs.existsSync(controlPath(ctx.dataDir))).toBe(false);

      fs.writeFileSync(file, 'not a token', { mode: 0o600 });
      const second = await holdControlSocket(ctx.dataDir, handlers);
      if (second.kind !== 'held') throw new Error(second.kind);
      expect(await probeBridge(ctx.dataDir)).toMatchObject({ kind: 'running', pid: process.pid });
      expect(fs.readFileSync(file, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
      second.close();
    });

    it('a holder knows when its path is gone or replaced, and its close leaves the newer socket alone', async () => {
      const older = await holdControlSocket(ctx.dataDir, handlers);
      if (older.kind !== 'held') throw new Error(older.kind);
      expect(older.stillOurs()).toBe(true);
      fs.rmSync(controlPath(ctx.dataDir));
      expect(older.stillOurs()).toBe(false);
      const newer = await holdControlSocket(ctx.dataDir, handlers);
      if (newer.kind !== 'held') throw new Error(newer.kind);
      expect(older.stillOurs()).toBe(false);
      expect(newer.stillOurs()).toBe(true);
      older.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fs.existsSync(controlPath(ctx.dataDir))).toBe(true);
      expect(await probeBridge(ctx.dataDir)).toMatchObject({ kind: 'running' });
      newer.close();
    });

    it('a stale socket is removed only if it is still the file that was judged', async () => {
      await leaveStaleSocket(ctx);
      const target = controlPath(ctx.dataDir);
      const judged = identityOf(target);
      if (!judged) throw new Error('no socket');
      removeStaleSocket(target, { dev: judged.dev, ino: judged.ino + 1000000 });
      expect(fs.existsSync(target)).toBe(true);
      removeStaleSocket(target, judged);
      expect(fs.existsSync(target)).toBe(false);
      removeStaleSocket(target, judged); // Already gone is fine.
    });

    it('publishes a nonempty private startup lock and releases only its own claim', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      const realRename = fs.renameSync;
      let published = false;
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === lock) {
          const claims = fs.readdirSync(from);
          expect(claims).toHaveLength(1);
          expect(claims[0]).toMatch(new RegExp(`^${process.pid}-[0-9a-f]{32}$`));
          expect(fs.statSync(from).mode & 0o777).toBe(0o700);
          published = true;
        }
        realRename(from, to);
      });
      try {
        const held = await holdControlSocket(ctx.dataDir, handlers);
        expect(held.kind).toBe('held');
        if (held.kind === 'held') held.close();
      } finally {
        rename.mockRestore();
      }
      expect(published).toBe(true);
      expect(fs.readdirSync(path.dirname(lock)).filter((name) => name.includes('startup.lock'))).toEqual([]);
    });

    it('a starter that lost its startup lock does not touch the socket', async () => {
      await leaveStaleSocket(ctx);
      const target = controlPath(ctx.dataDir);
      const lock = `${target}.startup.lock`;
      const realLstat = fs.lstatSync;
      let done = false;
      // Right after it finds the socket in use, another starter takes the lock over.
      const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string) => {
        if (file === target && !done) {
          done = true;
          fs.renameSync(lock, `${lock}.displaced`);
          fs.mkdirSync(lock, { mode: 0o700 });
          fs.writeFileSync(path.join(lock, `${process.pid}-${'a'.repeat(32)}`), '', { mode: 0o600 });
        }
        return realLstat(file);
      }) as typeof fs.lstatSync);
      try {
        await expect(holdControlSocket(ctx.dataDir, handlers)).rejects.toThrowError(/is starting/);
      } finally {
        stat.mockRestore();
      }
      expect(done).toBe(true);
      expect(fs.lstatSync(target).isSocket()).toBe(true);
      expect(fs.existsSync(lock)).toBe(true);
      fs.rmSync(lock, { recursive: true });
    }, 20_000);

    it('retries when a competing lock is released just after rename reports it in use', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      const realRename = fs.renameSync;
      let released = false;
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === lock && !released) {
          fs.mkdirSync(lock, { mode: 0o700 });
          fs.writeFileSync(path.join(lock, `${process.pid}-${'c'.repeat(32)}`), '');
          try {
            realRename(from, to);
          } catch (err) {
            fs.rmSync(lock, { recursive: true });
            released = true;
            throw err;
          }
        }
        realRename(from, to);
      });
      try {
        const held = await holdControlSocket(ctx.dataDir, handlers);
        if (held.kind !== 'held') throw new Error(held.kind);
        expect(await probeBridge(ctx.dataDir)).toMatchObject({ kind: 'running', pid: process.pid });
        held.close();
      } finally {
        rename.mockRestore();
      }
      expect(released).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);
    });

    it('an empty startup lock older than a moment is stale: no wait for a starter that never wrote its pid', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      fs.writeFileSync(lock, '', { mode: 0o600 });
      const past = new Date(Date.now() - 3_000);
      fs.utimesSync(lock, past, past);
      const started = Date.now();
      const held = await holdControlSocket(ctx.dataDir, handlers);
      expect(held.kind).toBe('held');
      expect(Date.now() - started).toBeLessThan(2_000);
      if (held.kind === 'held') held.close();
      expect(fs.existsSync(lock)).toBe(false);
    }, 20_000);

    it('a stale lock replaced by another starter while it is judged is not deleted (through the real start path)', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      fs.writeFileSync(lock, `${2 ** 30}\n`, { mode: 0o600 });
      const original = fs.statSync(lock);
      const realRead = fs.readFileSync;
      let swapped = false;
      // As this starter reads the dead pid, another starter takes the lock over and writes its own, live.
      const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
        const result = realRead(file, options as BufferEncoding);
        const opened = typeof file === 'number' ? fs.fstatSync(file) : null;
        if (opened?.dev === original.dev && opened.ino === original.ino && !swapped) {
          swapped = true;
          fs.writeFileSync(`${lock}.fresh`, `${process.pid}\n`, { mode: 0o600 });
          fs.renameSync(`${lock}.fresh`, lock);
        }
        return result;
      }) as typeof fs.readFileSync);
      try {
        await expect(holdControlSocket(ctx.dataDir, handlers)).rejects.toThrowError(/is starting/);
      } finally {
        read.mockRestore();
      }
      expect(swapped).toBe(true);
      // The fresh lock survived, so this starter never got in.
      expect(readFileSnapshot(lock).bytes.toString('utf8')).toBe(`${process.pid}\n`);
      expect(fs.existsSync(controlPath(ctx.dataDir))).toBe(false);
      fs.rmSync(lock);
    }, 20_000);

    it('a stale-lock judge never opens an acquisition gap in a replacement lock', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      fs.writeFileSync(lock, `${2 ** 30}\n`, { mode: 0o600 });
      const original = fs.statSync(lock);
      const realRead = fs.readFileSync;
      const realRename = fs.renameSync;
      let fresh: ReturnType<typeof identityOf> = null;
      let acquisitionGap = false;
      const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
        const result = realRead(file, options as BufferEncoding);
        const opened = typeof file === 'number' ? fs.fstatSync(file) : null;
        if (opened?.dev === original.dev && opened.ino === original.ino && fresh === null) {
          fs.writeFileSync(`${lock}.fresh`, `${process.pid}\n`, { mode: 0o600 });
          realRename(`${lock}.fresh`, lock);
          fresh = identityOf(lock);
        }
        return result;
      }) as typeof fs.readFileSync);
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        realRename(from, to);
        if (from === lock && fresh !== null) {
          // A third starter can acquire the canonical path while the live lock is aside.
          try {
            fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
            acquisitionGap = true;
          } catch (error) {
            if (!['EEXIST', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          }
        }
      });
      try {
        await expect(holdControlSocket(ctx.dataDir, handlers)).rejects.toThrowError(/is starting/);
      } finally {
        read.mockRestore();
        rename.mockRestore();
      }
      expect(acquisitionGap).toBe(false);
      expect(identityOf(lock)).toEqual(fresh);
      expect(fs.existsSync(controlPath(ctx.dataDir))).toBe(false);
    }, 20_000);

    it('reclaims a dead generation and an empty orphan, but never an old live generation', async () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      for (const deadOwner of [`${2 ** 30}-${'a'.repeat(32)}`, null]) {
        fs.mkdirSync(lock, { mode: 0o700 });
        if (deadOwner !== null) fs.writeFileSync(path.join(lock, deadOwner), '');
        const held = await holdControlSocket(ctx.dataDir, handlers);
        if (held.kind !== 'held') throw new Error(held.kind);
        held.close();
        await expect.poll(() => fs.existsSync(controlPath(ctx.dataDir))).toBe(false);
        expect(fs.existsSync(lock)).toBe(false);
      }
      fs.mkdirSync(lock, { mode: 0o700 });
      const live = `${process.pid}-${'b'.repeat(32)}`;
      fs.writeFileSync(path.join(lock, live), '');
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lock, old, old);
      await expect(holdControlSocket(ctx.dataDir, handlers)).rejects.toThrowError(/is starting/);
      expect(fs.readdirSync(lock)).toEqual([live]);
    }, 20_000);

    it('a delayed dead-generation cleanup cannot remove a fresh generation or its socket', async () => {
      await leaveStaleSocket(ctx);
      const target = controlPath(ctx.dataDir);
      const socket = identityOf(target);
      const lock = `${target}.startup.lock`;
      const dead = `${2 ** 30}-${'a'.repeat(32)}`;
      const fresh = `${process.pid}-${'b'.repeat(32)}`;
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, dead), '');
      const realRead = fs.readdirSync;
      let swapped = false;
      const read = vi.spyOn(fs, 'readdirSync').mockImplementation(((file: fs.PathLike, options?: unknown) => {
        const result = realRead(file, options as undefined);
        if (file === lock && !swapped) {
          swapped = true;
          fs.renameSync(lock, `${lock}.dead`);
          fs.mkdirSync(`${lock}.fresh`, { mode: 0o700 });
          fs.writeFileSync(path.join(`${lock}.fresh`, fresh), '');
          fs.renameSync(`${lock}.fresh`, lock);
        }
        return result;
      }) as typeof fs.readdirSync);
      try {
        await expect(holdControlSocket(ctx.dataDir, handlers)).rejects.toThrowError(/is starting/);
      } finally {
        read.mockRestore();
      }
      expect(swapped).toBe(true);
      expect(fs.readdirSync(lock)).toEqual([fresh]);
      expect(identityOf(target)).toEqual(socket);
    }, 20_000);

    it('a read error on the socket path is "unreadable", not "lost"', async () => {
      const held = await holdControlSocket(ctx.dataDir, handlers);
      if (held.kind !== 'held') throw new Error(held.kind);
      const folder = path.dirname(controlPath(ctx.dataDir));
      fs.chmodSync(folder, 0o000);
      try {
        expect(held.ownership()).toBe('unreadable');
        expect(held.stillOurs()).toBe(true);
      } finally {
        fs.chmodSync(folder, 0o700);
      }
      expect(held.ownership()).toBe('ours');
      held.close();
    });

    it('taking over a stale startup lock leaves a lock another starter just took', () => {
      const lock = `${controlPath(ctx.dataDir)}.startup.lock`;
      fs.writeFileSync(lock, '111\n');
      const judged = identityOf(lock);
      if (!judged) throw new Error('no lock');
      takeOverStaleLock(lock, judged);
      // This succeeds only if the old lock was removed and the path is still free.
      fs.writeFileSync(lock, '222\n', { flag: 'wx', mode: 0o600 });
      const fresh = identityOf(lock);
      takeOverStaleLock(lock, { dev: judged.dev, ino: judged.ino + 1000000 });
      expect(readFileSnapshot(lock).bytes.toString('utf8')).toBe('222\n');
      expect(identityOf(lock)).toEqual(fresh);
      expect(fs.readdirSync(path.dirname(lock)).filter((name) => name.includes('.stale-'))).toEqual([]);
      fs.rmSync(lock);
    });
  });

  describe('starting', () => {
    it('waits for another starter\'s bridge to be ready', async () => {
      const child = await startFake('starting-then-running');
      expect(await probeBridge(ctx.dataDir)).toMatchObject({ ready: false });
      expect(await startBridge(ctx)).toEqual({ pid: child.pid, started: false });
      expect(readStatus(ctx.dataDir)?.state).toBe('running');
    });

    it('if that bridge dies instead, it starts one of its own', async () => {
      const first = await startFake('starting-then-die');
      const result = await startBridge({ ...ctx, env: { ...ctx.env, FAKE_MODE: 'running' } });
      expect(result.started).toBe(true);
      expect(result.pid).not.toBe(first.pid);
      process.kill(result.pid, 'SIGKILL');
    });

    it('its own slow child is simply waited for, with no ps on PATH', async () => {
      const result = await startBridge({ ...ctx, env: { ...ctx.env, FAKE_MODE: 'slow-running', PATH: scratch } });
      expect(result.started).toBe(true);
      expect(alive(result.pid)).toBe(true);
      process.kill(result.pid, 'SIGKILL');
    });

    it('a holder that never answers: refused with how to stop it, and left alone', async () => {
      const holder = await startFake('silent');
      await expect(startBridge(ctx)).rejects.toMatchObject({ code: 'bridge_unresponsive', message: expect.stringMatching(/did not answer/) });
      expect(alive(holder.pid as number)).toBe(true);
    }, 40_000);

    it('a failed start names what the log holds when there is no status of its own', async () => {
      const bad = path.join(scratch, 'exits.mjs');
      fs.writeFileSync(bad, 'process.exit(9);');
      await expect(startBridge({ ...ctx, bridgeEntry: bad })).rejects.toMatchObject({ message: expect.stringMatching(/status 9.*bridge\.log/) });
    });
  });

  describe('stopping', () => {
    it('nothing running: says so', async () => {
      expect(await stopBridge(ctx)).toEqual({ stopped: false, pid: null });
    });

    it('asks over the socket and waits until it has gone, signalling nothing', async () => {
      const child = await startFake('running');
      const kills = vi.spyOn(process, 'kill');
      try {
        expect(await stopBridge(ctx)).toEqual({ stopped: true, pid: child.pid });
      } finally {
        expect(kills).not.toHaveBeenCalled();
        kills.mockRestore();
      }
      await expect.poll(() => alive(child.pid as number)).toBe(false);
    });

    it('a bridge that does not leave: says so with its pid, and sends no signal', async () => {
      const child = await startFake('ignore-stop');
      const kills = vi.spyOn(process, 'kill');
      try {
        await expect(stopBridge(ctx)).rejects.toMatchObject({
          code: 'bridge_unresponsive',
          message: expect.stringContaining(`end process ${child.pid}`),
        });
      } finally {
        expect(kills).not.toHaveBeenCalled();
        kills.mockRestore();
      }
      expect(alive(child.pid as number)).toBe(true);
    }, 30_000);

    it('a holder that does not answer: says so with the pid from its own status, and sends no signal', async () => {
      const child = await startFake('silent');
      const kills = vi.spyOn(process, 'kill');
      try {
        await expect(stopBridge(ctx)).rejects.toMatchObject({ code: 'bridge_unresponsive', message: expect.stringContaining(String(child.pid)) });
      } finally {
        expect(kills).not.toHaveBeenCalled();
        kills.mockRestore();
      }
      expect(alive(child.pid as number)).toBe(true);
    });

    it('--reinstall while the bridge runs refuses, and says to stop it first', async () => {
      seedJoined(ctx);
      const child = await startFake('running');
      await expect(bridgeUp(ctx, { force: true })).rejects.toMatchObject({ message: expect.stringMatching(/Stop it first/) });
      expect(alive(child.pid as number)).toBe(true);
    });

    it('--reinstall against a holder that does not answer refuses too, and leaves the files alone', async () => {
      seedJoined(ctx);
      await startFake('silent');
      const keep = path.join(ctx.dataDir, 'network/runtime/KEEP');
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.writeFileSync(keep, 'x');
      await expect(bridgeUp(ctx, { force: true })).rejects.toMatchObject({ message: expect.stringMatching(/Stop it first/) });
      expect(fs.existsSync(keep)).toBe(true);
    }, 30_000);
  });

  describe('status', () => {
    it('says a bridge is not answering, with the pid from its own earlier status', async () => {
      seedJoined(ctx);
      const child = await startFake('silent');
      const status = await getNetworkStatus(ctx);
      expect(status.joined && status.bridge).toMatchObject({ running: false, unresponsive: true, pid: child.pid });
    });

    it('the real CLI says not answering, and calls the pid what it is', async () => {
      seedJoined(ctx);
      const child = await startFake('silent');
      const { MEMESH_DIR: _dir, MEMESH_DB_PATH: _db, ...env } = process.env;
      const result = spawnSync(process.execPath, [tree.cli, 'network', 'status'], { encoding: 'utf8', env: { ...env, HOME: home, USERPROFILE: home }, timeout: 30_000 });
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Bridge: +not answering/);
      expect(result.stdout).toContain(`last reported is ${child.pid}; check that it really is the bridge`);
    }, 40_000);

    it.each([['"abc"'], ['-5'], ['0'], ['1.5'], ['"1; rm -rf /"'], ['null']])('a status file claiming pid %s prints no pid', async (claimed) => {
      seedJoined(ctx);
      // These cases vary the recorded pid. The silent-holder tests above cover the probe timeout.
      await startFake('close-without-reply');
      const raw = JSON.parse(fs.readFileSync(statusPath(ctx.dataDir), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(statusPath(ctx.dataDir), JSON.stringify({ ...raw, pid: JSON.parse(claimed) as unknown }));
      const status = await getNetworkStatus(ctx);
      expect(status.joined && status.bridge).toMatchObject({ unresponsive: true, pid: null });
      await expect(stopBridge(ctx)).rejects.toMatchObject({ message: expect.not.stringMatching(/last reported is/) });
    });

    it('ignores live fields from a status file whose pid is not the one that answered', async () => {
      seedJoined(ctx);
      const child = await startFake('running');
      const written = readStatus(ctx.dataDir);
      if (!written) throw new Error('no status');
      writeStatus(ctx.dataDir, { ...written, pid: 1, relay_state: 'online', started_at: 'stale', joins_accepted: 9 });
      const status = await getNetworkStatus(ctx);
      expect(status.joined && status.bridge).toMatchObject({ running: true, pid: child.pid, started_at: null, relay_state: null, joins_accepted: 0 });
    });

    it('after a crash, the dead bridge\'s last error is not shown as current', async () => {
      seedJoined(ctx);
      await leaveStaleSocket(ctx);
      const raw = JSON.parse(fs.readFileSync(statusPath(ctx.dataDir), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(statusPath(ctx.dataDir), JSON.stringify({ ...raw, last_error: 'the relay went away', last_error_at: '2026-11-08T00:00:00.000Z' }));
      const status = await getNetworkStatus(ctx);
      expect(status.joined && status.bridge).toMatchObject({ running: false, last_error: null, earlier_error: 'the relay went away' });
      const { MEMESH_DIR: _dir, MEMESH_DB_PATH: _db, ...env } = process.env;
      const result = spawnSync(process.execPath, [tree.cli, 'network', 'status'], { encoding: 'utf8', env: { ...env, HOME: home, USERPROFILE: home }, timeout: 30_000 });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toMatch(/Last error:/);
      expect(result.stdout).toMatch(/Bridge: +not running/);
      expect(result.stdout).toMatch(/Before it stopped: the relay went away/);
    }, 40_000);

    it('a status file that says "stopped" gives no pid to act on, even if something holds the socket', async () => {
      seedJoined(ctx);
      await startFake('silent');
      const raw = JSON.parse(fs.readFileSync(statusPath(ctx.dataDir), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(statusPath(ctx.dataDir), JSON.stringify({ ...raw, state: 'stopped' }));
      const status = await getNetworkStatus(ctx);
      expect(status.joined && status.bridge).toMatchObject({ unresponsive: true, pid: null });
      await expect(stopBridge(ctx)).rejects.toMatchObject({ message: expect.not.stringMatching(/last reported is/) });
    });

    it('a stale socket and a stale status file read as not running', async () => {
      seedJoined(ctx);
      await leaveStaleSocket(ctx);
      expect(fs.existsSync(statusPath(ctx.dataDir))).toBe(true);
      const status = await getNetworkStatus(ctx);
      expect(status.joined && status.bridge).toMatchObject({ running: false, unresponsive: false, pid: null });
    });
  });

  it('--include-addresses with none found says so, and the link has none', async () => {
    seedJoined(ctx, 'https://relay.example/');
    await startFake('running');
    const result = await createLink(ctx, { includeAddresses: true });
    expect(result.addressesMissing).toBe(true);
    expect(parseLink(result.link).addrs).toBeUndefined();
    expect((await createLink(ctx)).addressesMissing).toBe(false);
  }, 30_000);

  it('a fractional --ttl-hours still makes a link join can read', async () => {
    seedJoined(ctx, 'https://relay.example/');
    await startFake('running');
    const { link, expiresAtMs } = await createLink(ctx, { ttlHours: 0.123456 });
    expect(Number.isSafeInteger(expiresAtMs)).toBe(true);
    expect(parseLink(link).expires_at_ms).toBe(expiresAtMs);
  });
});
