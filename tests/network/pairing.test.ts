import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { sshPairTransport } from '../../src/network/command.js';
import { PairTransportUncertainError, acceptPairRequest, pairNetwork, PAIR_PROTOCOL, type PairOperations, type PairPublicStatus, type PairResponse, type PairTransport } from '../../src/network/pairing.js';
import type { JoinedStatus, NetworkStatus } from '../../src/network/operations.js';
import type { NetworkContext } from '../../src/network/types.js';
import { makeHome, removeTree } from './helpers.js';

const dataDir = makeHome('mn-pair-');
afterAll(() => removeTree(dataDir));
const ctx = {
  dataDir,
  dbPath: path.join(dataDir, 'knowledge-graph.db'),
  bridgeEntry: path.join(dataDir, 'bridge.js'),
  assetsDir: dataDir,
} satisfies NetworkContext;
const owner = { joined: true, network_id: 'a'.repeat(32), machine_id: 'owner-id', machine_name: 'owner', person: 'alex', role: 'owner', relay: 'https://relay.example/', roster_version: 2,
  members: [{ machine_id: 'owner-id', name: 'owner', person: 'alex', joined_at: '2026-01-01T00:00:00.000Z' }, { machine_id: 'peer-id', name: 'peer', person: 'blair', joined_at: '2026-01-01T00:00:00.000Z' }], bridge: { running: true, unresponsive: false } } as unknown as JoinedStatus;
const empty = { joined: false } as const;
const target: PairPublicStatus = { joined: true, network_id: 'a'.repeat(32), machine_id: 'peer-id', machine_name: 'peer', person: 'blair', role: 'member',
  members: [{ machine_id: 'owner-id', name: 'owner', person: 'alex' }, { machine_id: 'peer-id', name: 'peer', person: 'blair' }], bridge: { running: true, unresponsive: false } } as const;
const targetOtherNetwork: PairPublicStatus = { ...target, joined: true, network_id: 'b'.repeat(32) };
const ok = (status: PairPublicStatus): PairResponse => ({ v: 1, ok: true, protocol: PAIR_PROTOCOL, status });

function ops(statuses: NetworkStatus[] = [owner, owner]): PairOperations {
  let cursor = 0;
  return {
    createLink: vi.fn(async () => ({ link: 'memesh://join/not-printed', expiresAtMs: 1, addressesMissing: false, bridgeStarted: true, bridgePid: 1 })),
    joinNetwork: vi.fn(),
    bridgeUp: vi.fn(async () => ({ pid: 1, started: false })),
    getNetworkStatus: vi.fn(async () => statuses[Math.min(cursor++, statuses.length - 1)]),
  } as unknown as PairOperations;
}

describe('network pair protocol', () => {
  it('accepts only a simple preconfigured SSH alias', () => {
    expect(() => sshPairTransport('trusted-laptop')).not.toThrow();
    expect(() => sshPairTransport('host; touch /tmp/nope')).toThrow(/preconfigured SSH alias/);
  });

  it('preflight is read-only and returns only public status', async () => {
    const local = ops([owner]);
    await expect(acceptPairRequest(ctx, JSON.stringify({ v: 1, op: 'preflight' }), local)).resolves.toMatchObject({ ok: true, protocol: PAIR_PROTOCOL, status: { network_id: owner.network_id } });
    expect(local.joinNetwork).not.toHaveBeenCalled();
    expect(local.bridgeUp).not.toHaveBeenCalled();
  });

  it('does not replace a target already in another network', async () => {
    const local = ops([owner]);
    const reply = await acceptPairRequest(ctx, JSON.stringify({ v: 1, op: 'join', link: 'memesh://join/secret', name: 'peer', person: 'blair' }), local);
    expect(reply).toMatchObject({ ok: false, code: 'already_joined' });
    expect(JSON.stringify(reply)).not.toContain('secret');
    expect(local.joinNetwork).not.toHaveBeenCalled();
  });

  it('preflights before creating an invite and refuses a target in another network', async () => {
    const local = ops();
    const transport: PairTransport = { request: vi.fn(async () => ok(targetOtherNetwork)) };
    await expect(pairNetwork(ctx, transport, { name: 'peer', person: 'blair' }, local)).rejects.toMatchObject({ code: 'already_joined' });
    expect(local.createLink).not.toHaveBeenCalled();
  });

  it('confirms an exact existing membership without minting an invite', async () => {
    const local = ops();
    const transport: PairTransport = { request: vi.fn(async () => ok(target)) };
    await expect(pairNetwork(ctx, transport, { name: 'peer', person: 'blair' }, local)).resolves.toEqual({ networkId: owner.network_id, machineId: 'peer-id', recovered: false });
    expect(local.createLink).not.toHaveBeenCalled();
  });

  it('reports partial membership when the remote bridge is not confirmed running', async () => {
    const local = ops();
    const down: PairPublicStatus = { ...target, joined: true, bridge: { running: false, unresponsive: false } };
    const transport: PairTransport = { request: vi.fn(async () => ok(down)) };
    await expect(pairNetwork(ctx, transport, { name: 'peer', person: 'blair' }, local)).rejects.toMatchObject({ code: 'bridge_failed' });
    expect(local.createLink).not.toHaveBeenCalled();
  });

  it('uses one invite after a lost reply when a status read proves the peer joined', async () => {
    const local = ops();
    const request = vi.fn()
      .mockResolvedValueOnce(ok(empty))
      .mockRejectedValueOnce(new PairTransportUncertainError())
      .mockResolvedValueOnce(ok(target))
      .mockResolvedValueOnce(ok(target));
    const result = await pairNetwork(ctx, { request }, { name: 'peer', person: 'blair' }, local);
    expect(result).toEqual({ networkId: owner.network_id, machineId: 'peer-id', recovered: true });
    const joins = request.mock.calls.map(([input]) => JSON.parse(input as string)).filter((input: { op: string }) => input.op === 'join');
    expect(joins).toHaveLength(1);
    expect(local.createLink).toHaveBeenCalledTimes(1);
  });

  it('retries the same invite once only when the post-failure status is still unjoined', async () => {
    const local = ops();
    const request = vi.fn()
      .mockResolvedValueOnce(ok(empty))
      .mockRejectedValueOnce(new PairTransportUncertainError())
      .mockResolvedValueOnce(ok(empty))
      .mockResolvedValueOnce(ok(target))
      .mockResolvedValueOnce(ok(target));
    await pairNetwork(ctx, { request }, { name: 'peer', person: 'blair' }, local);
    const joins = request.mock.calls.map(([input]) => JSON.parse(input as string)).filter((input: { op: string; link?: string }) => input.op === 'join');
    expect(joins).toHaveLength(2);
    expect(joins[0].link).toBe(joins[1].link);
    expect(local.createLink).toHaveBeenCalledTimes(1);
  });

  it('uses direct addresses for a relay-off owner before the same-invite transport recovery', async () => {
    const ownerOff = { ...owner, relay: 'off' } as JoinedStatus;
    const local = ops([ownerOff, ownerOff]);
    const request = vi.fn()
      .mockResolvedValueOnce(ok(empty))
      .mockRejectedValueOnce(new PairTransportUncertainError())
      .mockResolvedValueOnce(ok(empty))
      .mockResolvedValueOnce(ok(target))
      .mockResolvedValueOnce(ok(target));
    await expect(pairNetwork(ctx, { request }, { name: 'peer', person: 'blair' }, local)).resolves.toMatchObject({ recovered: true });
    expect(local.createLink).toHaveBeenCalledWith(ctx, { ttlHours: undefined, includeAddresses: true });
  });

  it('does not retry after a structured target refusal', async () => {
    const local = ops();
    const request = vi.fn()
      .mockResolvedValueOnce(ok(empty))
      .mockResolvedValueOnce({ v: 1, ok: false, protocol: PAIR_PROTOCOL, code: 'name_taken', message: 'ignored' } satisfies PairResponse)
      .mockResolvedValueOnce(ok(empty));
    await expect(pairNetwork(ctx, { request }, { name: 'peer', person: 'blair' }, local)).rejects.toMatchObject({ code: 'bad_request' });
    const joins = request.mock.calls.map(([input]) => JSON.parse(input as string)).filter((input: { op: string }) => input.op === 'join');
    expect(joins).toHaveLength(1);
  });
});
