import type { SeatdClient } from "@seatd/client/seatd-client";
import { managed } from "@seatd/client/seatd-client";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { linuxPeerSupport } from "@seatd/host/linux/socket-peer.adapter";
import type { ManagedLaunch, ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import type { Cleanups } from "./_cleanups.ts";
import { PIPE_ENTRY } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";

const managedSettings: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: PIPE_ENTRY,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

function managedFixture(cleanups: Cleanups): {
  home(): Promise<PlainPlace>;
  boot(place: PlainPlace, env?: Readonly<Record<string, string>>): Promise<PlainDaemon>;
} {
  async function home(): Promise<PlainPlace> {
    const place = await plainPlace("private");
    cleanups.add(() => removePlace(place));
    return place;
  }
  async function boot(place: PlainPlace, env: Readonly<Record<string, string>> = {}): Promise<PlainDaemon> {
    const daemon = await bootPlainDaemon(place, { ...managedSettings, ...env });
    cleanups.add(() => daemon.close());
    return daemon;
  }
  return { home, boot };
}

const launchKey = "managed-fresh";
const DEADLINE = 30_000;
const STEP = 25;
type Ready = ManagedLaunch & Required<Pick<ManagedLaunch, "source" | "episode" | "child" | "generation">>;
async function ready(host: SeatdClient, key = launchKey): Promise<Ready> {
  const deadline = Date.now() + DEADLINE;
  let last = "unknown";
  do {
    const receipt = unwrap(await managed(host, { op: "inspect", launchKey: key }));
    const { source, episode, child, generation, status } = receipt;
    if (
      status === "ready" &&
      source !== undefined &&
      episode !== undefined &&
      child !== undefined &&
      generation !== undefined
    ) {
      return { ...receipt, source, episode, child, generation };
    }
    last = status;
    if (status === "exited" || status === "failed") {
      throw new Error(`launcher ended early: ${receipt.reason ?? status}`);
    }
    await Bun.sleep(STEP);
  } while (Date.now() < deadline);
  throw new Error(`launcher never became ready: ${last}`);
}
async function settle(host: SeatdClient, episode: string, key = launchKey): Promise<void> {
  await until(
    async () => {
      const row = unwrap(await managed(host, { op: "retire", launchKey: key, episode }));
      return row.status === "settled" || undefined;
    },
    "the managed retirement to settle",
    DEADLINE,
  );
}
/** The launcher's receipt for an action, once it says what became of it. */
async function receiptFor(host: SeatdClient, id: string, key = launchKey): Promise<ActionReceipt> {
  return await until(
    async () => {
      const { receipt } = unwrap(await managed(host, { op: "lookup", launchKey: key, id }));
      if (receipt !== null && receipt.outcome !== "accepted" && receipt.outcome !== "uncertain") {
        return receipt;
      }
    },
    `the outcome of ${id}`,
    DEADLINE,
  );
}
async function applied(host: SeatdClient): Promise<ActionReceipt["outcome"]> {
  return (await receiptFor(host, "brief")).outcome;
}

const SESSION = "run-a:producer";
const BUNDLE = { op: "reserve", bundle: "run-a", ids: ["producer", "review"] } as const;
const ASSIGN = {
  op: "assign",
  launchKey,
  id: "producer",
  goal: "reply",
  criteria: "receipt",
  bundle: "run-a",
} as const;
const task = { id: "producer", attempt: 1 } as const;

function restoreReservation(place: PlainPlace): void {
  // Reconstruct the durable commit immediately before spawn, leaving the real surviving scope,
  // launcher PID file, journal and credential behind. Nothing in the daemon gets a stub PID.
  using store = openFleetStore(`${place.root}/${ROOT_FILE.database}.fleet`);
  const row = store.launch(launchKey);
  if (row === undefined) {
    throw new Error("missing reservation");
  }
  const { receipt, request: original, owner, source, scope, seat } = row;
  if (scope === undefined) {
    throw new Error("missing scope");
  }
  const { session, declaration, cwd, directory } = receipt;
  store.saveLaunch({
    request: original,
    owner,
    source,
    scope,
    seat,
    receipt: { session, declaration, launchKey, seat, source, cwd, directory, status: "reserved" },
  });
}

function peerSupport(): "live" | "legacy" | "unavailable" {
  if (ofThisPlatform({ darwin: true, linux: false }) === true) {
    return "live";
  }
  return linuxPeerSupport(hostFacts());
}

function peer(pid: number): Extract<ManagedRequest, { op: "peerAuthority" }> {
  const life = hostFacts().identity(pid);
  if (life.kind !== "known") {
    throw new Error("expected a live peer");
  }
  return { op: "peerAuthority", pid, start: life.value.start };
}

function request(place: PlainPlace): Extract<ManagedRequest, { op: "launch" }> {
  return {
    op: "launch",
    launchKey,
    session: SESSION,
    seat: "writer",
    template: { id: "cat", workspace: "isolated", cwd: place.home, argv: ["/bin/cat"], adapter: "raw" },
  };
}
function input(row: Ready): Extract<ManagedRequest, { op: "action" }> {
  return {
    op: "action",
    launchKey,
    episode: row.episode,
    task,
    action: {
      id: "brief",
      sender: row.seat,
      source: row.source,
      expectedChild: row.child,
      expectedGeneration: row.generation,
      workId: "producer:1",
      class: "ordinary",
      kind: "input",
      payload: { text: "  hello    worker  " },
    },
  };
}

export {
  ASSIGN,
  applied,
  BUNDLE,
  DEADLINE,
  input,
  launchKey,
  managedFixture,
  managedSettings,
  peer,
  peerSupport,
  type Ready,
  ready,
  receiptFor,
  request,
  restoreReservation,
  SESSION,
  settle,
  task,
};
