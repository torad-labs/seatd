import { afterAll, expect, test } from "bun:test";
import { stopNamed, under } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  isProcessRunning,
  type Launched,
  ownLaunched,
  recorded,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, own } from "./_acp-owned-processes.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createBunAcpConnection } from "./acp-channel.adapter.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import type { CommandStopResult, ConnectionLaunches } from "./acp-session-deps.types.ts";

afterAll(endOwned);

const PATH_VARIABLE = "PATH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const COMMAND = "exec sleep 600";

interface World {
  readonly connection: NonNullable<ReturnType<typeof createBunAcpConnection>["connection"]>;
  readonly witness: NonNullable<ReturnType<ReturnType<typeof createConnectionWitnesses>["start"]>>;
  readonly witnesses: ReturnType<typeof createConnectionWitnesses>;
}

function makeWorld(): World {
  const witnesses = createConnectionWitnesses({
    env: Bun.env,
    isScheduleDenied: false,
    log: () => undefined,
  });
  const witness = witnesses.start(Bun.env);
  if (witness === undefined) {
    throw new Error("no launch witness could be made");
  }
  const bridge = parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", "--acp-arg=exec sleep 30"]);
  const { connection } = createBunAcpConnection(parseClaudeArgs([]), {
    bridge,
    cwd: "/tmp",
    env: { [PATH_VARIABLE]: Bun.env.PATH ?? "/usr/bin:/bin" },
    witness,
  });
  if (connection === undefined) {
    witnesses.closeAll();
    throw new Error("connection could not be made");
  }
  const world: World = { connection, witness, witnesses };
  own(() => {
    connection.close();
    witnesses.closeAll();
  });
  return world;
}

function launchesOf(world: World): ConnectionLaunches {
  const { launches } = world.connection;
  if (launches === undefined) {
    throw new Error("the connection has no launches");
  }
  return under(launches, world.witness.dir);
}

/** One call as `agy` makes it: the hook binds it, and the shim on PATH records the shell that runs it. */
async function launchRecorded(world: World, callId: string): Promise<Launched> {
  const command = await announcedCommand(world.witness, commandCall(callId, COMMAND));
  const child = Bun.spawn(["bash", "-c", command], {
    env: {
      ...Bun.env,
      [PATH_VARIABLE]: `${world.witness.binDir}:${Bun.env.PATH ?? ""}`,
      [CONVERSATION_VARIABLE]: CONVERSATION,
    },
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  ownLaunched(child, true);
  await recorded(world.witness, callId);
  return child;
}

/**
 * Whether the stop signalled the command and saw it end. The connection waits its own bound for the exit: within it
 * the stop is `stopped`, and past it `pending` until the exit is seen.
 */
async function isSeenEnded(result: CommandStopResult | undefined): Promise<boolean> {
  if (result?.outcome === "pending") {
    return await result.ended;
  }
  return result?.outcome === "stopped";
}

test("the connection stops a witnessed background command through its own witness", async () => {
  const world = makeWorld();
  const child = await launchRecorded(world, "call-wire-1");
  expect(isProcessRunning(child.pid)).toBe(true);
  const result = await stopNamed(launchesOf(world), "call-wire-1");
  expect(await isSeenEnded(result)).toBe(true);
  expect(isProcessRunning(child.pid)).toBe(false);
  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
});

test("the connection refuses a task no launch of which was recorded, and a running command is left alone", async () => {
  const world = makeWorld();
  const child = await launchRecorded(world, "call-wire-2");
  const result = await stopNamed(launchesOf(world), "never-recorded");
  expect(result).toEqual({ outcome: "unidentified" });
  expect(isProcessRunning(child.pid)).toBe(true);
});
