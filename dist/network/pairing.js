import { assertValidName } from './roster.js';
import { bridgeUp, createLink, getNetworkStatus, joinNetwork } from './operations.js';
import { NetworkError, RELAY_OFF } from './types.js';
export const PAIR_PROTOCOL = 'memesh-network-pair/1';
const MAX_REQUEST_BYTES = 20 * 1024;
export class PairTransportUncertainError extends Error {
    constructor() {
        super('The preconfigured SSH target did not complete the pairing request. Check its host key, MeMesh installation and network status.');
        this.name = 'PairTransportUncertainError';
    }
}
const operations = { createLink, joinNetwork, bridgeUp, getNetworkStatus };
function publicStatus(status) {
    if (!status.joined)
        return { joined: false };
    return {
        joined: true,
        network_id: status.network_id,
        machine_id: status.machine_id,
        machine_name: status.machine_name,
        person: status.person,
        role: status.role,
        members: status.members.map(({ machine_id, name, person }) => ({ machine_id, name, person })),
        bridge: { running: status.bridge.running, unresponsive: status.bridge.unresponsive },
    };
}
function exactKeys(value, keys) {
    return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function parseRequest(input) {
    if (Buffer.byteLength(input, 'utf8') > MAX_REQUEST_BYTES)
        throw new NetworkError('bad_request', 'Pair request is too large.');
    let raw;
    try {
        raw = JSON.parse(input);
    }
    catch {
        throw new NetworkError('bad_request', 'Pair request is not valid JSON.');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new NetworkError('bad_request', 'Pair request has an invalid shape.');
    const value = raw;
    if (value.v !== 1 || typeof value.op !== 'string')
        throw new NetworkError('bad_request', 'Pair request has an unsupported version.');
    if (value.op === 'preflight' && exactKeys(value, ['v', 'op']))
        return { v: 1, op: 'preflight' };
    if (value.op === 'join' && (exactKeys(value, ['v', 'op', 'link', 'name', 'person']) || exactKeys(value, ['v', 'op', 'link', 'name', 'person', 'relay']))
        && typeof value.link === 'string' && typeof value.name === 'string' && typeof value.person === 'string' && (value.relay === undefined || typeof value.relay === 'string')) {
        return { v: 1, op: 'join', link: value.link, name: value.name, person: value.person, ...(typeof value.relay === 'string' ? { relay: value.relay } : {}) };
    }
    throw new NetworkError('bad_request', 'Pair request has an invalid shape.');
}
export async function acceptPairRequest(ctx, input, ops = operations) {
    try {
        const request = parseRequest(input);
        if (request.op === 'preflight')
            return { v: 1, ok: true, protocol: PAIR_PROTOCOL, status: publicStatus(await ops.getNetworkStatus(ctx)) };
        assertValidName('machine name', request.name);
        assertValidName('person', request.person);
        const before = await ops.getNetworkStatus(ctx);
        if (before.joined)
            return { v: 1, ok: false, protocol: PAIR_PROTOCOL, code: 'already_joined', message: 'The target already belongs to a network; it was not changed.' };
        await ops.joinNetwork(ctx, request);
        await ops.bridgeUp(ctx);
        return { v: 1, ok: true, protocol: PAIR_PROTOCOL, status: publicStatus(await ops.getNetworkStatus(ctx)) };
    }
    catch (error) {
        const known = error instanceof NetworkError;
        return { v: 1, ok: false, protocol: PAIR_PROTOCOL, code: known ? error.code : 'internal', message: known ? error.message : 'The target could not complete pairing.' };
    }
}
function requiresOwner(status) {
    if (!status.joined)
        throw new NetworkError('not_joined', 'This machine is not in a network. Run `memesh network create` before pairing another machine.');
    if (status.role !== 'owner')
        throw new NetworkError('not_owner', 'Only the network owner can pair another machine.');
    return status;
}
function validPreflight(reply) {
    if (reply.protocol !== PAIR_PROTOCOL)
        throw new NetworkError('bad_request', 'The SSH target does not support MeMesh network pairing. Install the same supported MeMesh version there.');
    if (!reply.ok) {
        if (reply.code === 'already_joined')
            throw new NetworkError('already_joined', 'The SSH target already belongs to a network; it was not changed.');
        throw new NetworkError('bad_request', 'The SSH target rejected the pairing request; it was not changed.');
    }
    return reply.status;
}
function memberMatches(status, networkId, name, person) {
    return status.joined && status.network_id === networkId && status.machine_name === name && status.person === person
        && status.members.some(member => member.machine_id === status.machine_id && member.name === name && member.person === person);
}
function requireConfirmedPair(owner, target, name, person) {
    if (!memberMatches(target, owner.network_id, name, person) || !target.joined)
        throw new NetworkError('bad_request', 'Pairing could not be confirmed from the target status.');
    if (!owner.members.some(member => member.machine_id === target.machine_id && member.name === name && member.person === person)) {
        throw new NetworkError('bad_request', 'Pairing could not be confirmed from the owner roster.');
    }
    if (!target.bridge.running || target.bridge.unresponsive) {
        throw new NetworkError('bridge_failed', 'Membership is recorded, but the SSH target bridge is not confirmed running. No new invite was created; check that target with `memesh network status`.');
    }
}
export async function pairNetwork(ctx, transport, options, ops = operations) {
    assertValidName('machine name', options.name);
    assertValidName('person', options.person);
    const owner = requiresOwner(await ops.getNetworkStatus(ctx));
    const targetBefore = validPreflight(await transport.request(JSON.stringify({ v: 1, op: 'preflight' })));
    if (targetBefore.joined) {
        if (targetBefore.network_id !== owner.network_id)
            throw new NetworkError('already_joined', 'The SSH target belongs to a different network; it was not changed.');
        requireConfirmedPair(owner, targetBefore, options.name, options.person);
        return { networkId: owner.network_id, machineId: targetBefore.machine_id, recovered: false };
    }
    const invite = await ops.createLink(ctx, { ttlHours: options.ttlHours, includeAddresses: owner.relay === RELAY_OFF });
    const join = JSON.stringify({ v: 1, op: 'join', link: invite.link, name: options.name, person: options.person, ...(options.relay ? { relay: options.relay } : {}) });
    let recovered = false;
    try {
        const reply = await transport.request(join);
        const target = validPreflight(reply);
        if (!memberMatches(target, owner.network_id, options.name, options.person))
            throw new NetworkError('bad_request', 'The SSH target reported a pairing result for a different machine or network.');
    }
    catch (firstError) {
        const observed = validPreflight(await transport.request(JSON.stringify({ v: 1, op: 'preflight' })));
        if (memberMatches(observed, owner.network_id, options.name, options.person))
            recovered = true;
        else if (observed.joined)
            throw new NetworkError('already_joined', 'The SSH target belongs to a different network after pairing; it was not changed again.');
        else if (firstError instanceof PairTransportUncertainError) {
            const retry = validPreflight(await transport.request(join));
            if (!memberMatches(retry, owner.network_id, options.name, options.person))
                throw firstError;
            recovered = true;
        }
        else
            throw firstError;
    }
    const ownerAfter = requiresOwner(await ops.getNetworkStatus(ctx));
    const targetAfter = validPreflight(await transport.request(JSON.stringify({ v: 1, op: 'preflight' })));
    requireConfirmedPair(ownerAfter, targetAfter, options.name, options.person);
    await ops.bridgeUp(ctx);
    return { networkId: ownerAfter.network_id, machineId: targetAfter.machine_id, recovered };
}
//# sourceMappingURL=pairing.js.map