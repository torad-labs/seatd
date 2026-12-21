import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { createAcpAdapter } from "./acp/acp-adapter.service.ts";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { createCodexAdapter } from "./codex/codex-adapter.service.ts";
import { declarativeAdapter } from "./declarative-adapter.service.ts";
import { executableAdapter } from "./executable-adapter.adapter.ts";
import { jsonlAdapter } from "./jsonl-adapter.service.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";

interface Selection {
  open(owner: string, signal?: AbortSignal): Promise<PipeAdapter | undefined>;
  readonly identity?: string;
  readonly definition?: string;
}
interface ProfileSource {
  read(): unknown;
  rejected(error: unknown): void;
}
interface Subscription {
  open(owner: string, signal?: AbortSignal): Promise<PipeAdapter | undefined>;
  close(): void;
}
function selection(
  profile: unknown,
  verifyRevision: (identity: string, definition: string) => void,
): Selection {
  if (!isObject(profile)) {
    throw new Error("expected profile");
  }
  const spec = profile.pipeAdapter;
  if (spec === undefined || spec === null || spec === "raw") {
    return { open: () => Promise.resolve(undefined) };
  }
  if (spec === "claude-stream") {
    return { open: (owner: string) => Promise.resolve(claudeStreamAdapter(owner)) };
  }
  if (spec === "acp" || spec === "agy") {
    return { open: (owner: string) => Promise.resolve(createAcpAdapter({ owner, cwd: process.cwd() })) };
  }
  if (spec === "codex") {
    return { open: (owner: string) => Promise.resolve(createCodexAdapter({ owner, cwd: process.cwd() })) };
  }
  if (!isObject(spec)) {
    throw new Error("invalid pipeAdapter");
  }
  const definition = JSON.stringify(spec);
  if (
    spec.kind === "executable" &&
    Array.isArray(spec.argv) &&
    spec.argv.length > 0 &&
    spec.argv.every(isName)
  ) {
    const argv: string[] = [...spec.argv];
    return {
      open: async (_owner: string, signal?: AbortSignal): Promise<PipeAdapter> => {
        const adapter = await executableAdapter(argv, signal);
        const identity = JSON.stringify([adapter.catalog.adapter, adapter.catalog.revision]);
        try {
          verifyRevision(identity, JSON.stringify([definition, adapter.catalog]));
        } catch (error: unknown) {
          await adapter.driver.close();
          throw error;
        }
        return adapter;
      },
    };
  }
  const { catalog, field } = spec;
  if (!isAdapterCatalog(catalog)) {
    throw new Error("invalid profile catalog");
  }
  const identity = JSON.stringify([catalog.adapter, catalog.revision]);
  if (spec.kind === "jsonl" && isName(field)) {
    return { identity, definition, open: () => Promise.resolve(jsonlAdapter(catalog, field)) };
  }
  if (spec.kind !== "declarative") {
    throw new Error("unknown adapter kind");
  }
  declarativeAdapter(spec);
  return { identity, definition, open: () => Promise.resolve(declarativeAdapter(spec)) };
}

/** Subscribe at the composition edge. read supplies one resolved JSON profile, without sharing mutable objects. */
function watchAdapterProfile(source: ProfileSource): Subscription {
  const revisions = new Map<string, string>();
  function verifyRevision(identity: string, definition: string): void {
    if (revisions.has(identity) && revisions.get(identity) !== definition) {
      throw new Error("changed adapter needs new revision");
    }
    revisions.set(identity, definition);
  }
  function read(): Selection {
    const next = selection(structuredClone(source.read()), verifyRevision);
    const { identity, definition } = next;
    if (identity !== undefined && definition !== undefined) {
      verifyRevision(identity, definition);
    }
    return next;
  }
  let current = read();
  function reload(): void {
    try {
      current = read();
    } catch (error) {
      source.rejected(error);
    }
  }
  process.on("SIGHUP", reload);
  return {
    open: (owner: string, signal?: AbortSignal) => current.open(owner, signal),
    close(): void {
      process.off("SIGHUP", reload);
    },
  };
}

export { watchAdapterProfile };
