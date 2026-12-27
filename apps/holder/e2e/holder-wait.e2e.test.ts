import { expect, test } from "bun:test";
import {
  encodeHello,
  encodeObserveWait,
  encodeRelease,
  encodeSpawn,
} from "@seatd/holder-protocol/holder-encoders";
import type {
  HolderMessage,
  ObserveWaitFields,
  SpawnedMessage,
  WaitObservedMessage,
} from "@seatd/holder-protocol/holder-messages.types";
import { HOLDER_CAPABILITIES } from "@seatd/holder-protocol/holder-protocol";
import { testsOn } from "@seatd/host/_platform-tests";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { connect, freshHome, startHolder, type TestController } from "./_holder-controller.ts";

/* The real holder's input-wait proof, which only Linux's terminal evidence gives (milestone 06), so Linux's alone. */

const POLL_MS = 20;
const WAIT_MS = 5000;
const TEST_MS = 15_000;
const ENV = Object.fromEntries([
  ["PATH", "/usr/bin:/bin"],
  ["HOME", "/tmp"],
  ["TERM", "xterm-256color"],
]);

async function observe(controller: TestController, fields: ObserveWaitFields): Promise<WaitObservedMessage> {
  controller.send(encodeObserveWait(fields));
  const answer = await controller.waitFor(
    (message: HolderMessage) => message.kind === "waitObserved" && message.request === fields.request,
  );
  if (answer.kind !== "waitObserved") {
    throw new Error("No correlated wait reply");
  }
  return answer;
}
async function spawnOrdinary(controller: TestController): Promise<SpawnedMessage> {
  controller.send(
    encodeSpawn({
      request: 1,
      argv: ["/usr/bin/bash", "--noprofile", "--norc"],
      cwd: "/tmp",
      env: ENV,
      cols: 80,
      rows: 24,
      terminalName: "xterm-256color",
      tag: {},
    }),
  );
  const answer = await controller.waitFor((message: HolderMessage) => message.kind === "spawned");
  if (answer.kind !== "spawned") {
    throw new Error("No launched terminal");
  }
  return answer;
}
function startOf(pid: number): string {
  const read = createLinuxProcessFacts().fact(pid);
  if (read.kind !== "known") {
    throw new Error(`No process start identity: ${JSON.stringify(read)}`);
  }
  return read.value.start;
}

testsOn("linux", () => {
  test(
    "real holder refuses stale terminal, PID/start and holder identities at its authenticated socket",
    async () => {
      const home = freshHome();
      const holder = await startHolder(home.root);
      const controller = await connect(holder.socketPath);
      try {
        controller.send(
          encodeHello({ protocol: 1, token: await holder.token(), capabilities: HOLDER_CAPABILITIES }),
        );
        const welcome = await controller.waitFor((message: HolderMessage) => message.kind === "welcome");
        if (welcome.kind !== "welcome") {
          throw new Error("No welcome identity");
        }
        const spawned = await spawnOrdinary(controller);
        const startIdentity = startOf(spawned.pid);
        let request = 2;
        const fields = {
          request,
          id: spawned.id,
          pid: spawned.pid,
          startIdentity,
          holderInstance: welcome.holder.instance,
        };
        const deadline = Date.now() + WAIT_MS;
        let observed = await observe(controller, fields);
        while (!observed.hasTerminalInputWait && Date.now() < deadline) {
          await Bun.sleep(POLL_MS);
          request += 1;
          observed = await observe(controller, { ...fields, request });
        }
        expect(observed).toMatchObject({ hasTerminalInputWait: true });
        for (const change of [
          { id: spawned.id + 1 },
          { pid: spawned.pid + 1 },
          { startIdentity: `${startIdentity}0` },
          { holderInstance: "previous-holder" },
        ]) {
          request += 1;
          expect(await observe(controller, { ...fields, ...change, request })).toMatchObject({
            hasTerminalInputWait: false,
          });
        }
        controller.send(encodeRelease({ id: spawned.id }));
        request += 1;
        expect(await observe(controller, { ...fields, request })).toMatchObject({
          hasTerminalInputWait: false,
        });
      } finally {
        controller.close();
        holder.signal("SIGTERM");
        await holder.exited;
        await home.remove();
      }
    },
    TEST_MS,
  );
});
