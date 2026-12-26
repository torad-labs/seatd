import { controlLine } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import {
  DEFAULT_EDGES,
  EARLIER_CONVERSATION,
  type Edges,
  endTurn,
  firstMessageRunning,
  gate,
  initialized,
  RENAME,
  renameLine,
  userLine,
  type World,
} from "./_codex-send-now-world.ts";

/*
 * How a Send now test holds a Codex session in each phase Send now can arrive in, and lets it go on. Each hold says
 * what Codex is given before the messages Send now concerns: the first message `u-1` when one is being given to Codex, or a rename being served.
 */

type Phase =
  | "not-initialized"
  | "codex-starting"
  | "before-turn"
  | "user-turn-running"
  | "after-turn"
  | "codex-restarting"
  | "idle-with-queue"
  | "idle-empty";

interface PhaseHold {
  readonly edges: Edges;
  readonly before: readonly string[];
  reach(world: World): Promise<void>;
  release(world: World): void;
}

const noRelease = (): void => undefined;

function holdNotInitialized(): PhaseHold {
  const start = gate();
  return {
    edges: {
      ...DEFAULT_EDGES,
      startCodex: async (_call: number, codex: FakeRpc): Promise<FakeRpc> => {
        await start.wait();
        return codex;
      },
    },
    before: [],
    reach: async (world: World): Promise<void> => {
      world.stdin.push(controlLine("init-1", { subtype: "initialize" }));
      await waitUntil(start.isReached, "Codex being started for initialize");
    },
    release: start.open,
  };
}

function holdCodexStarting(): PhaseHold {
  const start = gate();
  return {
    edges: {
      ...DEFAULT_EDGES,
      // Codex cannot start for initialize, so it is started again, and held, for the person's first message.
      startCodex: async (call: number, codex: FakeRpc): Promise<FakeRpc | undefined> => {
        if (call === 1) {
          return undefined;
        }
        await start.wait();
        return codex;
      },
    },
    before: ["u-1"],
    reach: async (world: World): Promise<void> => {
      await initialized(world);
      world.stdin.push(userLine("u-1"));
      await waitUntil(start.isReached, "Codex being started for the first message");
    },
    release: start.open,
  };
}

function holdBeforeTurn(): PhaseHold {
  const busy = gate();
  let isHeld = false;
  return {
    edges: {
      ...DEFAULT_EDGES,
      argv: ["--resume=desktop-send-now"],
      existingTranscript: EARLIER_CONVERSATION,
      writeRecord: (isBusy: boolean): Promise<void> => {
        if (!isBusy || isHeld) {
          return Promise.resolve();
        }
        isHeld = true;
        return busy.wait();
      },
    },
    before: ["u-1"],
    reach: async (world: World): Promise<void> => {
      await initialized(world);
      world.stdin.push(userLine("u-1"));
      await waitUntil(busy.isReached, "the first message about to start its turn");
    },
    release: busy.open,
  };
}

function holdUserTurn(): PhaseHold {
  return { edges: DEFAULT_EDGES, before: ["u-1"], reach: firstMessageRunning, release: noRelease };
}

function holdAfterTurn(): PhaseHold {
  const idle = gate();
  let wasBusy = false;
  let isHeld = false;
  return {
    edges: {
      ...DEFAULT_EDGES,
      writeRecord: (isBusy: boolean): Promise<void> => {
        wasBusy ||= isBusy;
        if (isBusy || !wasBusy || isHeld) {
          return Promise.resolve();
        }
        isHeld = true;
        return idle.wait();
      },
    },
    before: ["u-1"],
    reach: async (world: World): Promise<void> => {
      await firstMessageRunning(world);
      endTurn(world, "turn-1");
      await waitUntil(idle.isReached, "the ended turn being recorded");
    },
    release: idle.open,
  };
}

function holdCodexRestarting(): PhaseHold {
  const start = gate();
  return {
    edges: {
      ...DEFAULT_EDGES,
      startCodex: async (call: number, codex: FakeRpc): Promise<FakeRpc> => {
        if (call > 1) {
          await start.wait();
        }
        return codex;
      },
    },
    before: [],
    reach: async (world: World): Promise<void> => {
      await initialized(world);
      const servers = { one: { command: "/bin/one" } };
      world.stdin.push(controlLine("servers-1", { subtype: "mcp_set_servers", servers }));
      await waitUntil(start.isReached, "Codex being restarted for a connector");
    },
    release: start.open,
  };
}

function holdIdleWithQueue(): PhaseHold {
  const rename = gate();
  return {
    edges: { ...DEFAULT_EDGES, rename: rename.wait },
    before: [RENAME],
    reach: async (world: World): Promise<void> => {
      await initialized(world);
      world.stdin.push(renameLine("rename-0"));
      await waitUntil(rename.isReached, "a rename being served");
    },
    release: rename.open,
  };
}

function holdIdleEmpty(): PhaseHold {
  return { edges: DEFAULT_EDGES, before: [], reach: initialized, release: noRelease };
}

const HOLDS: readonly (readonly [Phase, () => PhaseHold])[] = [
  ["not-initialized", holdNotInitialized],
  ["codex-starting", holdCodexStarting],
  ["before-turn", holdBeforeTurn],
  ["user-turn-running", holdUserTurn],
  ["after-turn", holdAfterTurn],
  ["codex-restarting", holdCodexRestarting],
  ["idle-with-queue", holdIdleWithQueue],
  ["idle-empty", holdIdleEmpty],
];

function holdOf(phase: Phase): PhaseHold {
  const hold = HOLDS.find(([name]) => name === phase)?.[1];
  if (hold === undefined) {
    throw new Error(`no way to hold a session in ${phase}`);
  }
  return hold();
}

export type { Phase, PhaseHold };
export { holdOf };
