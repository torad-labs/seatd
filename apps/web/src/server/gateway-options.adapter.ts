import type { HTMLBundle } from "bun";

export interface GatewayOptions {
  readonly rootDir: string;
  readonly hostname: string;
  readonly port: number;
  readonly publicOrigin: string;
  readonly page: HTMLBundle;
}
