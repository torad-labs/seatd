import { expect, test } from "bun:test";
import { encodeHello, encodeObserveWait, encodeSpawn } from "@seatd/holder-protocol/holder-encoders";
import type { HolderMessage } from "@seatd/holder-protocol/holder-messages.types";
import {
  EXACT_STOP_CAPABILITY,
  HOLDER_CAPABILITIES,
  OUTPUT_GAP_CAPABILITY,
  PROTECTED_CONTROL,
} from "@seatd/holder-protocol/holder-protocol";
import { testsOn } from "@seatd/host/_platform-tests";
import { SEATED_PLATFORMS } from "@seatd/host/host-platform";
import { connect, freshHome, startHolder } from "./_holder-controller.ts";

/*
 * The real holder given no terminal evidence, as on a host that has none (macOS, milestone 06): it offers no wait
 * capability (only exact stop, which needs no evidence) and proves no wait, however its controller asks, while it holds terminals as ever.
 */

const ENTRY = `${import.meta.dir}/_holder-without-evidence.ts`;
const TEST_MS = 15_000;
/** Any start: a holder offering no wait evidence answers before it would compare one. */
const ANY_START = "1";

testsOn(SEATED_PLATFORMS, () => {
  test(
    "a holder with no evidence welcomes with no wait capability, and answers every wait request as not waiting",
    async () => {
      const home = freshHome();
      const holder = await startHolder(home.root, { entry: ENTRY });
      const controller = await connect(holder.socketPath);
      try {
        controller.send(
          encodeHello({ protocol: 1, token: await holder.token(), capabilities: HOLDER_CAPABILITIES }),
        );
        const welcome = await controller.waitFor((message: HolderMessage) => message.kind === "welcome");
        if (welcome.kind !== "welcome") {
          throw new Error("No welcome");
        }
        expect(welcome.capabilities).toEqual([
          EXACT_STOP_CAPABILITY,
          OUTPUT_GAP_CAPABILITY,
          PROTECTED_CONTROL,
        ]);
        controller.send(
          encodeSpawn({
            request: 1,
            argv: ["/bin/sh"],
            cwd: "/tmp",
            env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
            cols: 80,
            rows: 24,
            terminalName: "xterm-256color",
            tag: {},
          }),
        );
        const spawned = await controller.waitFor((message: HolderMessage) => message.kind === "spawned");
        if (spawned.kind !== "spawned") {
          throw new Error("No launched terminal");
        }
        controller.send(
          encodeObserveWait({
            request: 2,
            id: spawned.id,
            pid: spawned.pid,
            startIdentity: ANY_START,
            holderInstance: welcome.holder.instance,
          }),
        );
        const observed = await controller.waitFor(
          (message: HolderMessage) => message.kind === "waitObserved" && message.request === 2,
        );
        expect(observed).toMatchObject({ kind: "waitObserved", hasTerminalInputWait: false });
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
