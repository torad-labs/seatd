import type { Batch, ProgramPlan } from "@seatd/program/reactions";

interface LinkCommand {
  action: string;
  id: string;
  port: string;
  trigger: string;
  revision?: number;
  child?: ProgramPlan;
  batch?: Batch;
  epoch?: number;
}

function fingerprint({ port, trigger, revision, child, batch }: LinkCommand): string {
  return Bun.SHA256.hash(
    JSON.stringify({ port, trigger, revision, child, ...(batch !== undefined && { batch }) }),
    "hex",
  );
}

function named(key: string): boolean {
  return typeof key === "string" && key.trim().length > 0 && !key.includes("\0");
}

export { fingerprint, type LinkCommand, named };
