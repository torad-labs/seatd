import type { Command } from "./programs.ts";

interface Host {
  signal: AbortSignal;
  changed(run: string): void;
  failed(error: unknown): void;
}
interface Controller {
  submit(command: Command): Promise<unknown> | undefined;
  wake(id: string): void;
}

export type { Controller, Host };
