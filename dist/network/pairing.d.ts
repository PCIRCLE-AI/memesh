import { bridgeUp, createLink, getNetworkStatus, joinNetwork } from './operations.js';
import { type NetworkContext } from './types.js';
export declare const PAIR_PROTOCOL = "memesh-network-pair/1";
export declare class PairTransportUncertainError extends Error {
    constructor();
}
export type PairPublicStatus = {
    joined: false;
} | {
    joined: true;
    network_id: string;
    machine_id: string;
    machine_name: string;
    person: string;
    role: 'owner' | 'member';
    members: Array<{
        machine_id: string;
        name: string;
        person: string;
    }>;
    bridge: {
        running: boolean;
        unresponsive: boolean;
    };
};
export type PairResponse = {
    v: 1;
    ok: true;
    protocol: typeof PAIR_PROTOCOL;
    status: PairPublicStatus;
} | {
    v: 1;
    ok: false;
    protocol: typeof PAIR_PROTOCOL;
    code: string;
    message: string;
};
export interface PairTransport {
    request(input: string): Promise<PairResponse>;
}
export interface PairOperations {
    createLink: typeof createLink;
    joinNetwork: typeof joinNetwork;
    bridgeUp: typeof bridgeUp;
    getNetworkStatus: typeof getNetworkStatus;
}
export declare function acceptPairRequest(ctx: NetworkContext, input: string, ops?: PairOperations): Promise<PairResponse>;
export interface PairOptions {
    name: string;
    person: string;
    relay?: string;
    ttlHours?: number;
}
export interface PairResult {
    networkId: string;
    machineId: string;
    recovered: boolean;
}
export declare function pairNetwork(ctx: NetworkContext, transport: PairTransport, options: PairOptions, ops?: PairOperations): Promise<PairResult>;
//# sourceMappingURL=pairing.d.ts.map