import type { WebAccessMemory } from "../control/web-access.memory.ts";
import type { WebGrant } from "../control/web-access.types.ts";

export type { GatewayOptions } from "./gateway-options.adapter.ts";

export interface RunningGateway {
  readonly port: number;
  stop(): Promise<void>;
}

export interface BrowserPeer {
  readonly credential: string;
  readonly grant: WebGrant;
  readonly rootDir: string;
  readonly access: WebAccessMemory;
  bridge: BrowserBridge | undefined;
}

export interface BrowserBridge {
  receive(chunk: Uint8Array): void;
  resume(): void;
  close(): void;
}
