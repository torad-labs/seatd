import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import type { DaemonConfig } from "#composition/daemon-config.ts";
import type { TestRoot } from "#composition/test-root.ts";

/** What a boot needs of the test root: where the daemon listens and the manual clock it runs on. */
type BootingRoot = Pick<TestRoot, "config" | "clock">;

/** How many tries a boot gets to be answered, and how far each try moves the manual clock. */
const MAX_BOOT_ATTEMPTS = 2000;
const BOOT_TICK_MS = 5;

/** Where a daemon listens, and where it publishes its host token. */
type DaemonPlace = Pick<DaemonConfig, "hostTokenPath" | "socketPath">;

/** One try: the published token, when there is one, offered to the daemon's handshake. */
export async function tryHandshake(place: DaemonPlace): Promise<HostLink | undefined> {
  const file = Bun.file(place.hostTokenPath);
  if (!(await file.exists())) {
    return undefined;
  }
  const token = (await file.text()).trim();
  if (token.length === 0) {
    return undefined;
  }
  const connected = await createSeatdClient({ socketPath: place.socketPath, token });
  if (!connected.ok) {
    return undefined;
  }
  return { host: connected.value, token };
}

/** A host client connected to the daemon, and the token it connected with. */
export interface HostLink {
  readonly host: SeatdClient;
  readonly token: string;
}

/** Reads the daemon's exit code once it has one, rethrowing if the run promise itself rejected. */
export function watchExit(exited: Promise<number>): () => number | undefined {
  let code: number | undefined;
  let failure: unknown;
  void exited.then(
    (exitCode) => {
      code = exitCode;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  return (): number | undefined => {
    if (failure !== undefined) {
      throw failure;
    }
    return code;
  };
}

/**
 * Readiness is an answered handshake, not the token file: a rebooted home still holds the previous run's
 * token until this run publishes its own, and the listener binds on its own schedule. Retries with a fresh
 * token read until a client connects, or the run ends first (`exitCode` answers its code once it has).
 */
export async function connectHostWhenReady(
  root: BootingRoot,
  exitCode: () => number | undefined,
): Promise<HostLink> {
  for (let attempt = 0; attempt < MAX_BOOT_ATTEMPTS; attempt += 1) {
    root.clock.advance(BOOT_TICK_MS);
    const code = exitCode();
    if (code !== undefined) {
      throw new Error(`the daemon exited during boot with code ${code}`);
    }
    const link = await tryHandshake(root.config);
    if (link !== undefined) {
      return link;
    }
    await Bun.sleep(1);
  }
  throw new Error("the daemon never answered a host handshake");
}
