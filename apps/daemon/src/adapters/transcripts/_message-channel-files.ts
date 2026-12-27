import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createDarwinHostFacts } from "@seatd/host/darwin/host-facts.adapter";
import type { HostFacts } from "@seatd/host/host-facts.port";
import { createLinuxHostFacts } from "@seatd/host/linux/host-facts.adapter";
import { claudeRecordedStartOf, hostFacts } from "./_process-scope-fixtures.ts";
import { claudeTranscriptPath } from "./_transcript-locator-fixtures.ts";

const OWNER_ONLY = 0o600;
type TranscriptChange = "missing" | "replaced";
interface Inbox {
  readonly server: ReturnType<typeof Bun.listen>;
  readonly received: Promise<void>;
  readonly frames: string[];
}

/** The host's own machine facts, its platform's adapter. */
function hostMachine(): HostFacts {
  return ofThisPlatform({
    linux: (): HostFacts => createLinuxHostFacts(),
    darwin: (): HostFacts => createDarwinHostFacts(),
  })();
}

/** The pid space this host's records name (HostFacts' `pidDomain`), which the daemon gives its message channels. */
function hostPidDomain(): string | undefined {
  return hostMachine().pidDomain();
}

function register(records: string, pid: number, sessionId: string, socketPath: string): void {
  mkdirSync(records, { recursive: true, mode: 0o700 });
  writeFileSync(
    `${records}/${pid}.json`,
    JSON.stringify({
      pid,
      sessionId,
      procStart: claudeRecordedStartOf(pid),
      pidDomain: hostPidDomain(),
      messagingSocketPath: socketPath,
      peerProtocol: 1,
      version: "fixture",
    }),
  );
}

/**
 * The key file Claude Code and the `seatd-pipe` bridge write beside a registration for the socket it names:
 * `<pid>.<sha256(socket)>.key`, owner-only, holding the token a frame to that socket opens with.
 */
function registerPeerKey(
  records: string,
  key: { readonly pid: number; readonly socketPath: string; readonly token: string },
): void {
  const hash = new Bun.CryptoHasher("sha256").update(key.socketPath).digest("hex");
  mkdirSync(records, { recursive: true, mode: 0o700 });
  writeFileSync(`${records}/${key.pid}.${hash}.key`, JSON.stringify({ peerToken: key.token }), {
    mode: OWNER_ONLY,
  });
}

function inbox(path: string): Inbox {
  const frames: string[] = [];
  let arrived: (() => void) | undefined;
  const received = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket: Bun.Socket, bytes: Uint8Array): void {
        frames.push(new TextDecoder().decode(bytes));
        socket.end();
        arrived?.();
      },
    },
  });
  chmodSync(path, OWNER_ONLY);
  return { server, received, frames };
}

function transcript(home: string, sessionId: string): string {
  const path = claudeTranscriptPath(home, home, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

function removePath(path: string): void {
  unlinkSync(path);
}
function invalidateTranscript(path: string, change: TranscriptChange): void {
  if (change === "missing") {
    removePath(path);
    return;
  }
  writeFileSync(`${path}.replacement`, "replacement");
  renameSync(`${path}.replacement`, path);
}

function processWithEnvironment<T extends { readonly pid: number }>(
  candidates: readonly T[],
  key: string,
  value: string,
): T | undefined {
  const facts = hostFacts();
  return candidates.find((candidate) => {
    const read = facts.environment(candidate.pid, [key]);
    return read.kind === "known" && read.value.get(key) === value;
  });
}

function mismatchIdentityFields(
  path: string,
  fields: { readonly pidField: string; readonly procStartField: string },
): void {
  const record: Record<string, unknown> = JSON.parse(readFileSync(path, "utf8"));
  record[fields.pidField] = 0;
  record[fields.procStartField] = "";
  writeFileSync(path, JSON.stringify(record));
}

export type { Inbox, TranscriptChange };
export {
  hostPidDomain,
  inbox,
  invalidateTranscript,
  mismatchIdentityFields,
  processWithEnvironment,
  register,
  registerPeerKey,
  removePath,
  transcript,
};
