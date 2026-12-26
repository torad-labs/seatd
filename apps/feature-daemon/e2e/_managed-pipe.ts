import type { SeatdClient } from "@seatd/client/seatd-client";
import { managed } from "@seatd/client/seatd-client";
import type { ManagedLaunch, ManagedRequest } from "@seatd/protocol/managed-pipes";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { unwrap } from "./_harness.ts";
import type { PlainPlace } from "./_plain-daemon.ts";

const launchKey = "managed-fresh";
const DEADLINE = 30_000;
const STEP = 25;
type Ready = ManagedLaunch & Required<Pick<ManagedLaunch, "source" | "episode" | "child" | "generation">>;
async function ready(host: SeatdClient, key = launchKey): Promise<Ready> {
  const until = Date.now() + DEADLINE;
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
  } while (Date.now() < until);
  throw new Error(`launcher never became ready: ${last}`);
}
async function settle(host: SeatdClient, episode: string, key = launchKey): Promise<void> {
  const until = Date.now() + DEADLINE;
  do {
    const row = unwrap(await managed(host, { op: "retire", launchKey: key, episode }));
    if (row.status === "settled") {
      return;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error("managed retirement never settled");
}
async function applied(host: SeatdClient): Promise<string> {
  const until = Date.now() + DEADLINE;
  do {
    const { receipt } = unwrap(await managed(host, { op: "lookup", launchKey, id: "brief" }));
    if (receipt !== null && receipt.outcome !== "accepted" && receipt.outcome !== "uncertain") {
      return receipt.outcome;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error("input never applied");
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
  peer,
  type Ready,
  ready,
  request,
  SESSION,
  settle,
  task,
};
