import { afterAll, expect, test } from "bun:test";
import { announceLaunchSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { endOwned, own, ownChild } from "./_acp-owned-processes.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createBunAcpConnection } from "./acp-channel.adapter.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";

afterAll(endOwned);

const PATH_VARIABLE = "PATH";
const SECOND_MS = 1000;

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

/** Launches a detached `bash -c` as `agy` does, bound to `callId` with its launch record written as the shim writes it. */
async function launchRecorded(
  world: World,
  callId: string,
): Promise<Bun.Subprocess<"ignore", "pipe", "pipe">> {
  const child = Bun.spawn(["bash", "-c", "sleep 600"], {
    env: { ...Bun.env, [PATH_VARIABLE]: `${world.witness.binDir}:${Bun.env.PATH ?? ""}` },
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  ownChild(child);
  const token = announceLaunchSync(world.witness.dir, {
    conversationId: "conv-wire",
    callId,
    names: [callId, "conv-wire/task-7"],
    command: "sleep 600",
  });
  await Bun.write(
    `${world.witness.dir}/launches/${token}`,
    `${child.pid} ${Math.floor(Date.now() / SECOND_MS)}\n`,
  );
  return child;
}

test("the connection stops a witnessed background command through its own witness", async () => {
  const world = makeWorld();
  const child = await launchRecorded(world, "call-wire-1");
  expect(child.exitCode).toBeNull();
  const result = await world.connection.launches?.stopCommand({
    taskId: "call-wire-1",
    command: "sleep 600",
  });
  expect(result).toMatchObject({ outcome: "stopped" });
  expect(result?.knownAs).toContain("call-wire-1");
  await child.exited;
  expect(child.signalCode).toBeDefined();
});

test("the connection refuses a task no launch of which was recorded", async () => {
  const world = makeWorld();
  const result = await world.connection.launches?.stopCommand({
    taskId: "never-recorded",
    command: "sleep 600",
  });
  expect(result).toEqual({ outcome: "unidentified" });
});
