import { encodeHello, encodeSpawn, encodeStopExact } from "@seatd/holder-protocol/holder-encoders";
import type { HolderMessage, SpawnFields } from "@seatd/holder-protocol/holder-messages.types";
import {
  EXACT_STOP_CAPABILITY,
  HOLDER_CAPABILITIES,
  HOLDER_PROTOCOL_VERSION,
} from "@seatd/holder-protocol/holder-protocol";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import {
  connect,
  freshHome,
  type RunningHolder,
  startHolder,
  type TestController,
  WAIT_MS,
} from "./_holder-controller.ts";

/*
 * Exact stop, end to end: a real holder on its real socket kills the process a terminal holds, through that
 * terminal's handle, and says delivered only for a process it saw end by that kill.
 */

const WAITS_PER_TEST = 4;
const TEST_MS: number = WAIT_MS * WAITS_PER_TEST;
const FIRST_STOP = 11;
const SECOND_STOP = 12;
const UNHELD_ID = 4040;

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function holderForTest(): Promise<RunningHolder> {
  const home = freshHome();
  const holder = await startHolder(home.root);
  cleanups.push(home.remove);
  cleanups.push(async (): Promise<number> => {
    holder.signal("SIGKILL");
    return await holder.exited;
  });
  return holder;
}

async function controllerOffering(
  holder: RunningHolder,
  capabilities: readonly string[],
): Promise<{ readonly controller: TestController; readonly capabilities: readonly string[] }> {
  const controller = await connect(holder.socketPath);
  controller.send(
    encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: await holder.token(), capabilities }),
  );
  const welcome = await controller.waitFor((message: HolderMessage): boolean => message.kind === "welcome");
  if (welcome.kind !== "welcome") {
    throw new Error("No welcome");
  }
  await controller.waitFor((message: HolderMessage): boolean => message.kind === "heldEnd");
  return { controller, capabilities: welcome.capabilities };
}

function spawnOf(request: number, script: string): SpawnFields {
  return {
    request,
    argv: ["/bin/sh", "-c", script],
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
    cols: 80,
    rows: 24,
    terminalName: "xterm-256color",
    tag: { seat: `e2e-${request}` },
  };
}

async function spawned(controller: TestController, spawn: SpawnFields): Promise<number> {
  controller.send(encodeSpawn(spawn));
  const answer = await controller.waitFor(
    (message: HolderMessage): boolean => message.kind === "spawned" && message.request === spawn.request,
  );
  if (answer.kind !== "spawned") {
    throw new Error("the spawn was not answered spawned");
  }
  return answer.id;
}

async function answerTo(controller: TestController, request: number): Promise<HolderMessage> {
  return await controller.waitFor(
    (message: HolderMessage): boolean => message.kind === "stopAnswered" && message.request === request,
  );
}

describe("the holder's exact stop", () => {
  test(
    "advertises the capability, kills a process that ignores SIGTERM and SIGHUP, and reports its exit as SIGKILL",
    async () => {
      const holder = await holderForTest();
      const { controller, capabilities } = await controllerOffering(holder, HOLDER_CAPABILITIES);
      expect(capabilities).toContain(EXACT_STOP_CAPABILITY);
      const id = await spawned(
        controller,
        spawnOf(1, "trap '' TERM HUP; printf ready; while :; do sleep 1; done"),
      );
      await controller.waitFor(
        (message: HolderMessage): boolean => message.kind === "data" && message.id === id,
      );
      controller.send(encodeStopExact({ request: FIRST_STOP, id }));
      expect(await answerTo(controller, FIRST_STOP)).toEqual({
        kind: "stopAnswered",
        request: FIRST_STOP,
        id,
        isDelivered: true,
      });
      expect(
        await controller.waitFor(
          (message: HolderMessage): boolean => message.kind === "exited" && message.id === id,
        ),
      ).toEqual({ kind: "exited", id, code: undefined, signal: "SIGKILL" });
      controller.send(encodeStopExact({ request: SECOND_STOP, id }));
      expect(await answerTo(controller, SECOND_STOP)).toMatchObject({ id, isDelivered: false });
    },
    TEST_MS,
  );

  test(
    "answers not delivered for a terminal it does not hold, and for a controller that did not offer the capability",
    async () => {
      const holder = await holderForTest();
      const offering = await controllerOffering(holder, HOLDER_CAPABILITIES);
      offering.controller.send(encodeStopExact({ request: FIRST_STOP, id: UNHELD_ID }));
      expect(await answerTo(offering.controller, FIRST_STOP)).toMatchObject({
        id: UNHELD_ID,
        isDelivered: false,
      });
      const id = await spawned(offering.controller, spawnOf(1, "sleep 30"));
      offering.controller.close();
      const silent = await controllerOffering(holder, []);
      silent.controller.send(encodeStopExact({ request: SECOND_STOP, id }));
      expect(await answerTo(silent.controller, SECOND_STOP)).toMatchObject({ id, isDelivered: false });
      silent.controller.send(encodeStopExact({ request: SECOND_STOP + 1, id }));
      expect(await answerTo(silent.controller, SECOND_STOP + 1)).toMatchObject({ isDelivered: false });
      expect(silent.controller.messages.some((message) => message.kind === "exited")).toBe(false);
    },
    TEST_MS,
  );
});
