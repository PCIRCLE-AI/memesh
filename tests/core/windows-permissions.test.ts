import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { makeWindowsMessageStorePrivate, makeWindowsPathsPrivate, verifyWindowsPathsPrivate } from '../../src/core/windows-permissions.js';
import { databaseFiles, requirePrivateWritableDirectory } from '../../src/core/file-mode.js';
import { ConversationMessages } from '../../src/core/conversation-messages.js';
import { removeTempDir } from '../helpers/temp-dir.js';
import { windowsAclFixture } from '../helpers/permissions.js';
import { withWindowsPermissionTrace } from '../helpers/windows-permission-trace.js';
import { parseTraceLine, traceScript } from '../../scripts/diagnose-windows-messages-entry.mjs';
import { claimWindowsHookState, prepareWindowsHookState, windowsHookStateDeadline } from '../../scripts/hooks/_shared.js';

const roots: string[] = [];
function directory(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-acl-')));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) removeTempDir(root);
});

describe('Windows permissions bridge', () => {
  it('passes literal Unicode, quotes and shell metacharacters only as encoded stdin data', () => {
    const dir = path.join(directory(), "空 白 ' $(not-a-command); marker");
    fs.mkdirSync(dir);
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('{"ok":true}');
    makeWindowsPathsPrivate([dir, path.join(dir, 'missing.db')], dir);
    const [command, args, options] = exec.mock.calls[0];
    expect(command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)]);
    const script = Buffer.from((args as string[])[4], 'base64').toString('utf16le');
    expect(script).not.toContain('not-a-command');
    expect(script).toContain("Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop");
    const frame = String((options as { input: string }).input);
    expect(frame).toMatch(/^[A-Za-z0-9+/=]+\n$/);
    expect(JSON.parse(Buffer.from(frame.trim(), 'base64').toString('utf8'))).toEqual({ paths: [dir], writableDirectory: dir, readOnly: false });
    expect(options).toMatchObject({ timeout: 15000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  });

  it.each(['{"ok":false}', '{}', 'not JSON'])('refuses an unverified response: %s', output => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    vi.spyOn(childProcess, 'execFileSync').mockReturnValue(output);
    expect(() => makeWindowsPathsPrivate([directory()])).toThrow(/Cannot verify private Windows permissions/);
  });

  it('fails closed when PowerShell cannot run, without adding permissions or a shell fallback', () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const exec = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => { throw new Error('access denied'); });
    expect(() => makeWindowsPathsPrivate([directory()])).toThrow(/Cannot verify private Windows permissions/);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it.each([
    [-2147024894, ' (-2147024894)'],
    [2147483648, ''],
    [1.5, ''],
  ] as const)('reports only valid Windows error codes in the public ACL diagnostic (%s)', (hresult, suffix) => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const outcome = { ok: false, phase: 'file-acl', role: 'wal', type: 'FileNotFoundException', hresult };
    const exec = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw Object.assign(new Error('private runner detail'), {
        stdout: JSON.stringify({ ...outcome, path: 'private operand' }), stderr: 'private diagnostic', status: 1,
      });
    });
    let error: unknown;
    try { makeWindowsPathsPrivate([directory()]); } catch (cause) { error = cause; }
    expect(error).toMatchObject({ code: 'MEMESH_PRIVATE_PATH' });
    expect(String(error)).toContain(`file-acl/wal: FileNotFoundException${suffix}.`);
    expect(String(error)).not.toContain('private runner detail');
    expect(String(error)).not.toContain('private operand');
    expect(String(error)).not.toContain('private diagnostic');
    expect(exec).toHaveBeenCalledOnce();
  });

  it('reports a PowerShell timeout and still refuses the path', () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw Object.assign(new Error('controlled timeout'), { code: 'ETIMEDOUT' });
    });
    expect(() => makeWindowsPathsPrivate([directory()])).toThrow(/PowerShell check timed out/);
  });

  it('does not launch a process for absent optional SQLite sidecars', () => {
    const exec = vi.spyOn(childProcess, 'execFileSync');
    makeWindowsPathsPrivate([path.join(directory(), 'absent.db')]);
    expect(exec).not.toHaveBeenCalled();
  });

  it('sends readonly verification without a write probe', () => {
    const dir = directory();
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('{"ok":true}');
    verifyWindowsPathsPrivate([dir]);
    const frame = String((exec.mock.calls[0][2] as { input: string }).input);
    expect(JSON.parse(Buffer.from(frame.trim(), 'base64').toString('utf8'))).toEqual({ paths: [dir], readOnly: true });
  });

  it('passes a shorter hook timeout through to both permission subprocesses', () => {
    const dir = directory();
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('{"ok":true}');
    verifyWindowsPathsPrivate([dir], 1200);
    makeWindowsPathsPrivate([dir], undefined, 450);
    expect(exec.mock.calls.map(call => call[2])).toEqual([
      expect.objectContaining({ timeout: 1200 }),
      expect.objectContaining({ timeout: 450 }),
    ]);
  });

  it.each([0, -1, NaN, Infinity])('refuses an invalid timeout without starting PowerShell: %s', timeout => {
    const dir = directory();
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const exec = vi.spyOn(childProcess, 'execFileSync');
    expect(() => verifyWindowsPathsPrivate([dir], timeout)).toThrow(/Cannot verify private Windows permissions/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('retries a first-time Windows hook state leaf after a transient ACL timeout', () => {
    const root = fs.realpathSync.native(directory());
    const leaf = path.join(root, 'decision-nudge-flags');
    const file = path.join(leaf, 'first-ExitPlanMode.flag');
    vi.stubEnv('MEMESH_DB_PATH', path.join(root, 'test.db'));
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const readOnlyChecks: boolean[] = [];
    vi.spyOn(childProcess, 'execFileSync').mockImplementation(((_, __, options: { input: string }) => {
      const request = JSON.parse(Buffer.from(options.input.trim(), 'base64').toString());
      readOnlyChecks.push(request.readOnly);
      if (readOnlyChecks.length === 1) throw Object.assign(new Error('controlled ACL timeout'), { code: 'ETIMEDOUT' });
      if (request.readOnly) throw new Error('controlled inherited ACL rejection');
      return '{"ok":true}';
    }) as typeof childProcess.execFileSync);

    const prepare = () => prepareWindowsHookState(file, windowsHookStateDeadline(5000), true);
    expect(prepare).toThrow(expect.objectContaining({
      code: 'MEMESH_PRIVATE_PATH', cause: expect.objectContaining({ code: 'ETIMEDOUT' }),
    }));
    expect(fs.existsSync(leaf)).toBe(false);
    const state = prepare();
    expect(claimWindowsHookState(state, '123')).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('123');
    expect(readOnlyChecks).toEqual([false, false, false]);
  });
});

const fixture = windowsAclFixture;

describe('Windows permission diagnostic projection', () => {
  it('instruments the separate protection persist and reread phases', () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('{"ok":true}');
    makeWindowsPathsPrivate([directory()]);
    const encoded = (exec.mock.calls[0][1] as string[])[4];
    const traced = traceScript(encoded);
    expect(traced).not.toBeNull();
    const script = Buffer.from(traced!, 'base64').toString('utf16le');
    expect(script).toContain("Trace-Phase 'ps-acl-protect-set'");
    expect(script).toContain("Trace-Phase 'ps-acl-protect-read-done'");
  });

  it('keeps only bounded reason and ACL-shape fields', () => {
    expect(parseTraceLine('ps-reason-rights-changed 12')).toEqual({ phase: 'ps-reason-rights-changed', elapsedMs: 12 });
    expect(parseTraceLine('shape 12 expected,1,other,allow,-2147483648,3,0')).toEqual({ phase: 'ps-acl-shape', elapsedMs: 12, side: 'expected', total: 1, rules: [{ subject: 'other', type: 'allow', rights: -2147483648, inherit: 3, propagation: 0 }] });
    expect(parseTraceLine('shape 12 expected,1,other,allow,7,3,0 secret')).toBeNull();
    expect(parseTraceLine('shape 12 expected,1,unknown,allow,7,4,0')).toBeNull();
  });

  it.each(['setup', 'cleanup'])('keeps the original error when trace %s fails', fault => {
    const prior = process.env.MEMESH_WINDOWS_MESSAGES_PHASE_FILE;
    const error = new Error('original failure');
    if (fault === 'setup') vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('trace setup failed'); });
    else vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw new Error('trace cleanup failed'); });
    let caught: unknown;
    try { withWindowsPermissionTrace(directory, () => { throw error; }); } catch (failure) { caught = failure; }
    expect(caught).toBe(error);
    expect(process.env.MEMESH_WINDOWS_MESSAGES_PHASE_FILE).toBe(prior);
    expect(vi.isMockFunction(childProcess.execFileSync)).toBe(false);
  });

});

describe.runIf(process.platform === 'win32')('actual Windows private paths', () => {
  it('compares split and combined Windows allows while retaining scope, rights and deny rules', () => {
    const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('{"ok":true}');
    makeWindowsPathsPrivate([directory()]);
    const [command, args, options] = exec.mock.calls[0];
    exec.mockRestore();
    const script = Buffer.from((args as string[])[4], 'base64').toString('utf16le');
    const pathLoop = '  foreach ($file in $request.paths) {';
    expect(script).toContain(pathLoop);
    const comparison = String.raw`
  function Get-Keys($sddl) {
    $fixture = [Security.AccessControl.DirectorySecurity]::new()
    $fixture.SetSecurityDescriptorSddlForm($sddl)
    return Rule-Keys $fixture $true
  }
  $unchanged = 'D:AI(D;;0x2;;;WD)(A;OICI;FA;;;SY)'
  $split = '(A;;FA;;;BA)(A;OICIID;FA;;;SY)(A;OICIIOID;FA;;;BA)'
  @{
    split = Get-Keys ('D:AI(D;;0x2;;;WD)' + $split)
    repeated = Get-Keys ('D:AI(D;;0x2;;;WD)' + $split + '(A;OICIIOID;FA;;;BA)(A;OICIIOID;FA;;;BA)')
    combined = Get-Keys ($unchanged + '(A;OICI;FA;;;BA)')
    reducedScope = Get-Keys ($unchanged + '(A;OICIIO;FA;;;BA)')
    shallowScope = Get-Keys ($unchanged + '(A;OICINP;FA;;;BA)')
    reducedRights = Get-Keys ($unchanged + '(A;OICI;FR;;;BA)')
    changedDeny = Get-Keys 'D:AI(D;;0x4;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
  } | ConvertTo-Json -Compress
  exit
`;
    const encoded = Buffer.from(script.replace(pathLoop, comparison + pathLoop), 'utf16le').toString('base64');
    const keys = JSON.parse(childProcess.execFileSync(command, [...(args as string[]).slice(0, 4), encoded], options).toString());
    expect(keys.split).toBe(keys.combined);
    expect(keys.repeated).toBe(keys.combined);
    for (const changed of [keys.reducedScope, keys.shallowScope, keys.reducedRights, keys.changedDeny]) {
      expect(changed).not.toBe(keys.combined);
    }
  });

  it('accepts a safe inherited ACL and rejects a public inherited ACL without changing either', () => {
    const privateParent = directory();
    makeWindowsPathsPrivate([privateParent], privateParent);
    const safe = path.join(privateParent, 'safe.db');
    fs.writeFileSync(safe, 'fixture');
    const safeBefore = fixture(safe, 'read');
    expect(safeBefore.protected).toBe(false);
    expect(() => verifyWindowsPathsPrivate([safe])).not.toThrow();
    expect(fixture(safe, 'read')).toEqual(safeBefore);

    const publicParent = directory();
    fixture(publicParent, 'public');
    const publicFile = path.join(publicParent, 'public.db');
    fs.writeFileSync(publicFile, 'fixture');
    const publicBefore = fixture(publicFile, 'read');
    expect(publicBefore.protected).toBe(false);
    expect(publicBefore.rules).toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
    expect(() => verifyWindowsPathsPrivate([publicFile])).toThrow(/Cannot verify private Windows permissions/);
    expect(fixture(publicFile, 'read')).toEqual(publicBefore);
  });

  it('refuses a public DACL without repairing it', () => {
    const file = path.join(directory(), 'public.db');
    fs.writeFileSync(file, 'fixture');
    fixture(file, 'public');
    expect(() => verifyWindowsPathsPrivate([file])).toThrow(/Cannot verify private Windows permissions/);
    expect(fixture(file, 'read').rules).toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
  });

  it('protects new message sidecars and repairs explicitly public existing message files', () => {
    const dir = path.join(directory(), "空 白 ' $(literal); path");
    fs.mkdirSync(dir);
    const db = path.join(dir, 'messages.db');
    expect(fixture(dir, 'public').rules).toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
    const first = new ConversationMessages({ file: db });
    let reopened: ConversationMessages | undefined;
    try {
      for (const id of ['A', 'B']) first.register({ id, host: 'codex', machine: first.machine, pid: process.pid, wake: {} });
      const sent = first.send('A', { recipient: 'B', kind: 'task', body: 'retained message' }).message;
      for (const file of [dir, ...databaseFiles(db)]) {
        expect(fs.existsSync(file)).toBe(true);
        expect(fixture(file, 'read').rules).not.toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
      }
      for (const file of [dir, ...databaseFiles(db)]) {
        expect(fixture(file, 'public').rules).toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
      }
      reopened = new ConversationMessages({ file: db });
      for (const file of [dir, ...databaseFiles(db)]) {
        const acl = fixture(file, 'read');
        expect(acl.protected).toBe(true);
        expect(acl.rules).not.toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
      }
      expect(reopened.read('B', sent.id).body).toBe('retained message');
      expect(fs.readdirSync(dir).sort()).toEqual(['messages.db', 'messages.db-shm', 'messages.db-wal']);
    } finally { reopened?.close(); first.close(); }
  });

  it.each([
    ['wal', '[IO.File]::Delete($file.path)', null],
    ['shm', '[IO.File]::Delete($file.path)', null],
    ['db', '[IO.File]::Delete($file.path)', /file-acl\/db: FileNotFoundException/],
    ['wal', "throw [IO.FileNotFoundException]::new('fixture: sidecar is still present')", /file-acl\/wal: FileNotFoundException/],
    ['wal', "throw [System.UnauthorizedAccessException]::new('fixture: access denied')", /file-acl\/wal: UnauthorizedAccessException/],
  ] as const)('handles a %s ACL race only when it is a vanished sidecar (%s)', (role, fault, error) => {
    const dir = directory();
    const db = path.join(dir, 'messages.db');
    for (const file of databaseFiles(db)) fs.writeFileSync(file, 'fixture');
    const realExec = childProcess.execFileSync;
    vi.spyOn(childProcess, 'execFileSync').mockImplementation(((command, args, options) => {
      if (!Array.isArray(args)) throw new Error('expected an encoded PowerShell invocation');
      const script = Buffer.from(args[4], 'base64').toString('utf16le');
      const protect = '        Protect-Path $file.path';
      expect(script).toContain(protect);
      const injected = script.replace(protect, `        if ($role -eq '${role}') { ${fault} }\n${protect}`);
      return realExec(command, [...args.slice(0, 4), Buffer.from(injected, 'utf16le').toString('base64')], options);
    }) as typeof childProcess.execFileSync);
    const protect = () => makeWindowsMessageStorePrivate(db);
    if (error) {
      expect(protect).toThrow(error);
    } else {
      expect(protect()).toBe(true);
      const sidecar = `${db}-${role}`;
      expect(fs.existsSync(sidecar)).toBe(false);
      vi.restoreAllMocks();
      verifyWindowsPathsPrivate([dir, ...databaseFiles(db).filter(file => file !== sidecar)]);
    }
  });

  it('preserves an owner write denial and rejects the actual directory write probe', () => {
    const dir = directory();
    fixture(dir, 'deny');
    try {
      const before = fixture(dir, 'read').rules.filter(rule => rule.type === 'Deny');
      expect(before.length).toBeGreaterThan(0);
      expect(() => withWindowsPermissionTrace(directory, () => requirePrivateWritableDirectory(dir, 'messages must remain owner-private'))).toThrow(/Cannot verify private Windows permissions/);
      expect(fixture(dir, 'read').rules.filter(rule => rule.type === 'Deny')).toEqual(before);
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally { fixture(dir, 'restore'); }
  });

  it('does not restore write access to a read-only file', () => {
    const dir = directory();
    const db = path.join(dir, 'readonly.db');
    fs.writeFileSync(db, 'fixture');
    fs.chmodSync(db, 0o444);
    try {
      withWindowsPermissionTrace(directory, () => {
        makeWindowsPathsPrivate([db]);
        expect(fs.statSync(db).mode & 0o200).toBe(0);
      });
    } finally { fs.chmodSync(db, 0o600); }
  });

  it('protects a fresh inherited message-store directory', () => {
    const parent = directory();
    fixture(parent, 'public');
    const dir = path.join(parent, 'inherited');
    fs.mkdirSync(dir);
    let store: ConversationMessages | undefined;
    try {
      const before = fixture(dir, 'read');
      expect(before.protected).toBe(false);
      expect(before.rules).toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
      withWindowsPermissionTrace(directory, () => {
        store = new ConversationMessages({ file: path.join(dir, 'messages.db') });
        const acl = fixture(dir, 'read');
        expect(acl.protected).toBe(true);
        expect(acl.rules).not.toContainEqual(expect.objectContaining({ sid: 'S-1-1-0', type: 'Allow' }));
      });
    } finally { store?.close(); }
  });
});
