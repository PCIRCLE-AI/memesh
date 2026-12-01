// `memesh network ...`: argument parsing and printing only. `link` and `join`
// refuse to run without a terminal, with no override: an invite is something a
// person hands to a person. This slows an agent down rather than stops it: an
// agent could allocate a terminal, so it is not a security boundary.

import { Command, Option } from 'commander';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDbPath, getMemeshDirFromDbPath } from '../core/paths.js';
import { stopBridge } from './bridge-control.js';
import { DEFAULT_INVITE_TTL_HOURS } from './invites.js';
import { bridgeUp, createLink, createNetwork, getNetworkStatus, joinNetwork, changeMembership, type NetworkStatus } from './operations.js';
import { PAIR_PROTOCOL, PairTransportUncertainError, acceptPairRequest, pairNetwork, type PairResponse, type PairTransport } from './pairing.js';
import { NetworkError, errorMessage, safeForTerminal, type NetworkContext } from './types.js';

function contextFrom(networkDistDir: URL): NetworkContext {
  const assetsDir = fileURLToPath(networkDistDir);
  return {
    dataDir: path.resolve(getMemeshDirFromDbPath()),
    dbPath: getDbPath(),
    bridgeEntry: path.join(assetsDir, 'bridge.js'),
    assetsDir,
  };
}

export function assertPersonAtTerminal(
  command: 'link' | 'join',
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
): void {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new NetworkError('needs_person', `\`memesh network ${command}\` is meant for a person: run it yourself in a terminal. An invite is something one person hands to another, so this does not run from a pipe or a script.`);
  }
}

const LINK_INPUT_MAX_CHARS = 16 * 1024;
/** Terminals with bracketed paste wrap a paste in ESC[200~ ... ESC[201~; neither is part of the link. */
const PASTE_WRAPPERS = new RegExp(`${String.fromCharCode(0x1b)}\\[20[01]~`, 'g');
const pasted = (text: string): string => text.replace(PASTE_WRAPPERS, '').trim();

/**
 * Ask for the invite link with no echo. It never goes on the command line: there
 * it could be read by any process through `ps`, and it would stay in the shell's
 * history as a working invite until it expires.
 */
export function promptForLink(
  stdin: NodeJS.ReadStream = process.stdin,
  stderr: NodeJS.WritableStream = process.stderr,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const finish = (settle: () => void): void => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.setRawMode?.(false);
      stdin.pause();
      stderr.write('\n');
      settle();
    };
    const onEnd = (): void => finish(() => resolve(pasted(text)));
    const onData = (chunk: Buffer | string): void => {
      for (const character of chunk.toString()) {
        if (character === '\u0003' || character === '\u0004') {
          finish(() => reject(new NetworkError('needs_person', 'Cancelled. Nothing was changed.')));
          return;
        }
        if (character === '\r' || character === '\n') {
          if (text.length === 0) continue;
          finish(() => resolve(pasted(text)));
          return;
        }
        if (character === '\u007f' || character === '\b') text = text.slice(0, -1);
        else if (text.length < LINK_INPUT_MAX_CHARS) text += character;
      }
    };
    // Echo goes off before the prompt shows: a link pasted the moment the prompt
    // appears would otherwise be printed by the terminal itself.
    stdin.setRawMode?.(true);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.resume();
    stderr.write('Paste the invite link (it will not be shown), then press Enter: ');
  });
}

const progress = (message: string): void => { process.stderr.write(`${message}\n`); };

const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PAIR_STDIN_MAX_BYTES = 20 * 1024;
const PAIR_STDOUT_MAX_BYTES = 64 * 1024;
const PAIR_DEADLINE_MS = 120_000;
const PAIR_REMOTE_COMMAND = 'PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH" exec memesh network pair --accept';

function readPairStdin(stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    stdin.on('data', (chunk: Buffer | string) => {
      const data = Buffer.from(chunk);
      bytes += data.length;
      if (bytes > PAIR_STDIN_MAX_BYTES) {
        stdin.pause();
        reject(new NetworkError('bad_request', 'Pair request is too large.'));
      } else chunks.push(data);
    });
    stdin.once('error', () => reject(new NetworkError('bad_request', 'Pair request could not be read.')));
    stdin.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stdin.resume();
  });
}

function parsePairResponse(text: string): PairResponse {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new NetworkError('bad_request', 'The SSH target did not return a valid pairing response.'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NetworkError('bad_request', 'The SSH target did not return a valid pairing response.');
  const value = raw as Record<string, unknown>;
  if (value.v !== 1 || value.protocol !== PAIR_PROTOCOL || typeof value.ok !== 'boolean') throw new NetworkError('bad_request', 'The SSH target does not support MeMesh network pairing.');
  if (value.ok === false && typeof value.code === 'string' && typeof value.message === 'string') return value as PairResponse;
  if (value.ok === true && validPairStatus(value.status)) return value as PairResponse;
  throw new NetworkError('bad_request', 'The SSH target did not return a valid pairing response.');
}

function validPairStatus(status: unknown): boolean {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return false;
  const value = status as Record<string, unknown>;
  if (value.joined === false) return Object.keys(value).length === 1;
  return value.joined === true && typeof value.network_id === 'string' && typeof value.machine_id === 'string'
    && typeof value.machine_name === 'string' && typeof value.person === 'string' && (value.role === 'owner' || value.role === 'member')
    && Array.isArray(value.members) && value.members.every(member => member && typeof member === 'object' && !Array.isArray(member)
      && typeof (member as Record<string, unknown>).machine_id === 'string' && typeof (member as Record<string, unknown>).name === 'string'
      && typeof (member as Record<string, unknown>).person === 'string')
    && value.bridge !== null && typeof value.bridge === 'object' && !Array.isArray(value.bridge)
    && typeof (value.bridge as Record<string, unknown>).running === 'boolean' && typeof (value.bridge as Record<string, unknown>).unresponsive === 'boolean';
}

/** No shell and no user-controlled remote command: only a preconfigured alias is accepted. */
export function sshPairTransport(alias: string): PairTransport {
  if (!SSH_ALIAS.test(alias)) throw new NetworkError('invalid_option', '--ssh must be the name of a preconfigured SSH alias.');
  return {
    request(input: string): Promise<PairResponse> {
      return new Promise((resolve, reject) => {
        const child = spawn('ssh', [
          '-o', 'BatchMode=yes', '-o', 'NumberOfPasswordPrompts=0', '-o', 'KbdInteractiveAuthentication=no', '-o', 'PasswordAuthentication=no',
          '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'RequestTTY=no', '-o', 'PermitLocalCommand=no',
          '--', alias, PAIR_REMOTE_COMMAND,
        ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        let output = '';
        let exceeded = false;
        const timer = setTimeout(() => { child.kill('SIGKILL'); }, PAIR_DEADLINE_MS);
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          if (output.length + chunk.length > PAIR_STDOUT_MAX_BYTES) exceeded = true;
          else output += chunk;
        });
        child.once('error', () => {
          clearTimeout(timer);
          reject(new NetworkError('owner_unreachable', 'Could not start SSH for the preconfigured target. Nothing was changed on this machine.'));
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          if (exceeded) return reject(new NetworkError('bad_request', 'The SSH target returned too much pairing data.'));
          if (code !== 0) return reject(new PairTransportUncertainError());
          try { resolve(parsePairResponse(output)); } catch (error) { reject(error); }
        });
        child.stdin.on('error', () => undefined);
        // The only secret is the invite in this encrypted stdin stream, never argv or output.
        child.stdin.end(input);
      });
    },
  };
}

export function action<A extends unknown[]>(run: (...args: A) => void | Promise<void>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await run(...args);
    } catch (err) {
      // Expected or not, the message never holds the link: nothing here puts it in one.
      process.stderr.write(`Error: ${safeForTerminal(errorMessage(err))}\n`);
      process.exitCode = 1;
    }
  };
}

function printStatus(status: NetworkStatus): void {
  if (!status.joined) {
    console.log('This machine is not in a network. Single-machine MeMesh does not need one.');
    console.log('To start one: memesh network create --name <machine> --person <you>');
    return;
  }
  // The fields below were validated on the way in; a status file's error text was not.
  console.log(`Network:      ${status.network_id}`);
  console.log(`This machine: ${status.machine_name} (${status.person}), ${status.role}`);
  console.log(`Machine id:   ${status.machine_id}`);
  console.log(`Relay:        ${status.relay}`);
  console.log(`Members:      version ${status.roster_version}`);
  for (const member of status.members) {
    console.log(`  ${member.person}@${member.name}  ${member.machine_id.slice(0, 12)}...  joined ${member.joined_at}`);
  }
  const bridge = status.bridge;
  if (bridge.unresponsive) {
    console.log(`Bridge:       not answering. ${bridge.pid === null ? 'Its process id is not known.' : `The process id it last reported is ${bridge.pid}; check that it really is the bridge first.`} End it with your system's tools if it stays this way.`);
  } else {
    console.log(bridge.running
      ? `Bridge:       running (pid ${bridge.pid}, since ${bridge.started_at}), relay ${bridge.relay_state}`
      : 'Bridge:       not running. Start it with: memesh network up');
  }
  if (bridge.last_error) console.log(`Last error:   ${safeForTerminal(bridge.last_error)} (${bridge.last_error_at})`);
  if (bridge.earlier_error) console.log(`Before it stopped: ${safeForTerminal(bridge.earlier_error)}`);
}

export function registerNetworkCommand(program: Command, networkDistDir: URL): void {
  const network = program
    .command('network')
    .description('Connect this machine to other machines for agent messages. Memory is never shared.');
  const context = (): NetworkContext => contextFrom(networkDistDir);
  const relayOption = new Option('--relay <url>', 'Relay URL, or "off" for direct addresses only');

  network
    .command('create')
    .description('Start a new network on this machine')
    .requiredOption('--name <machine>', 'A name for this machine')
    .requiredOption('--person <me>', 'Your name')
    .addOption(relayOption)
    .action(action((opts: { name: string; person: string; relay?: string }) => {
      const { config } = createNetwork(context(), { ...opts, onProgress: progress });
      console.log(`Created a network with this machine (${config.machine_name}) as its owner.`);
      console.log('Next: memesh network link');
    }));

  network
    .command('link')
    .description('Make a single-use invite link (a person must run this)')
    .option('--ttl-hours <hours>', 'Hours until the link expires', String(DEFAULT_INVITE_TTL_HOURS))
    .option('--include-addresses', "Put this machine's direct addresses in the link (for use without a relay)")
    .action(action(async (opts: { ttlHours: string; includeAddresses?: boolean }) => {
      assertPersonAtTerminal('link');
      const result = await createLink(context(), {
        ttlHours: Number(opts.ttlHours),
        includeAddresses: opts.includeAddresses === true,
      });
      if (result.bridgeStarted) progress(`Started the network bridge (pid ${result.bridgePid}); it answers the link.`);
      if (result.addressesMissing) progress('No direct addresses were found, so this link has none. It works only through the relay.');
      console.log(result.link);
      progress(`Single use, expires ${new Date(result.expiresAtMs).toISOString()}. Whoever has it can join: send it privately.`);
    }));

  network
    .command('join')
    .description('Join a network with an invite link; it asks for the link (a person must run this)')
    .argument('[link]', 'Not accepted here: the link would be visible to other processes. It is asked for instead.')
    .requiredOption('--name <machine>', 'A name for this machine')
    .requiredOption('--person <me>', 'Your name')
    .addOption(relayOption)
    .action(action(async (positional: string | undefined, opts: { name: string; person: string; relay?: string }) => {
      if (positional !== undefined) {
        throw new NetworkError('invalid_option', 'Do not put the invite link on the command line, where other processes and your shell history can read it. Run the command without it and paste the link when asked. Nothing was done.');
      }
      assertPersonAtTerminal('join');
      const link = await promptForLink();
      const { roster, member, relayReached } = await joinNetwork(context(), { ...opts, link, onProgress: progress });
      console.log(`Joined as ${member.person}@${member.name}. The network has ${roster.members.length} machines.`);
      if (relayReached === false) progress('This machine could not reach its relay; the join went directly. Until the relay answers, it can only be reached directly.');
      console.log('Next: memesh network up');
    }));

  network
    .command('pair')
    .description('Owner: pair one machine through a preconfigured SSH alias')
    .option('--ssh <alias>', 'A preconfigured SSH alias for the other machine')
    .option('--name <machine>', 'The other machine name')
    .option('--person <person>', 'The other machine owner')
    .addOption(relayOption)
    .option('--ttl-hours <hours>', 'Hours until the internal single-use invite expires', String(DEFAULT_INVITE_TTL_HOURS))
    .addOption(new Option('--accept', 'Internal SSH endpoint').hideHelp())
    .action(action(async (opts: { ssh?: string; name?: string; person?: string; relay?: string; ttlHours: string; accept?: boolean }) => {
      if (opts.accept) {
        const reply = await acceptPairRequest(context(), await readPairStdin());
        process.stdout.write(JSON.stringify(reply));
        return;
      }
      if (!opts.ssh || !opts.name || !opts.person) throw new NetworkError('invalid_option', 'Pairing needs --ssh, --name and --person.');
      const result = await pairNetwork(context(), sshPairTransport(opts.ssh), {
        name: opts.name, person: opts.person, relay: opts.relay, ttlHours: Number(opts.ttlHours),
      });
      console.log(`Paired ${opts.person}@${opts.name} (${result.machineId.slice(0, 12)}...) with network ${result.networkId}.${result.recovered ? ' The original invite was recovered after its reply was lost.' : ''}`);
    }));

  network
    .command('status')
    .description('Show this machine, the member list and the bridge')
    .option('--json', 'Print JSON')
    .action(action(async (opts: { json?: boolean }) => {
      const status = await getNetworkStatus(context());
      if (opts.json) console.log(JSON.stringify(status, null, 2));
      else printStatus(status);
    }));

  network
    .command('up')
    .description('Start the bridge process')
    .option('--reinstall', 'Reinstall the networking component first')
    .action(action(async (opts: { reinstall?: boolean }) => {
      const { pid, started } = await bridgeUp(context(), { force: opts.reinstall === true, onProgress: progress });
      console.log(started ? `Started the network bridge (pid ${pid}).` : `The network bridge is already running (pid ${pid}).`);
    }));

  network
    .command('remove <machine>')
    .description('Owner: revoke another machine; report peers not yet synchronized')
    .option('--json', 'Print JSON')
    .action(action(async (machine: string, opts: { json?: boolean }) => {
      const result = await changeMembership(context(), 'remove', machine);
      if (opts.json) console.log(JSON.stringify(result));
      else console.log(`Removed ${result.removed}; roster version ${result.roster_version}. Not yet synchronized: ${result.unsynchronized?.length ?? 'unknown'}.`);
    }));

  network
    .command('leave')
    .description('Leave after the owner confirms revocation; keep local messages and memory')
    .option('--json', 'Print JSON')
    .action(action(async (opts: { json?: boolean }) => {
      const result = await changeMembership(context(), 'leave');
      if (opts.json) console.log(JSON.stringify(result));
      else console.log(`Owner confirmed departure at roster version ${result.roster_version}. Local history is preserved; propagation to other peers is not confirmed here.`);
    }));

  network
    .command('down')
    .description('Stop the bridge process')
    .action(action(async () => {
      const { stopped, pid } = await stopBridge(context());
      console.log(stopped ? `Stopped the network bridge (pid ${pid}).` : 'The network bridge is not running.');
    }));
}
