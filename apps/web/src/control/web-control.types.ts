import type { WebAccessMemory } from "./web-access.memory.ts";

export interface ControlOptions {
  readonly hostname: string;
  readonly port: number;
  readonly rootDir: string;
  readonly publicOrigin: string;
  readonly access: WebAccessMemory;
}
