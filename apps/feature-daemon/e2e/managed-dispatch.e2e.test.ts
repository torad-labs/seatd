import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import { readActionRequest } from "@seatd/protocol/pipe-actions";
import type { ActionRequest } from "@seatd/protocol/pipe-actions.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { exchangeAction } from "#adapters/unix-socket/managed-action.adapter.ts";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, launchKey, ready, settle } from "./_managed-pipe.ts";
import { bootPlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const settings: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
const task = { id: "brief", attempt: 1 };
const dispatch = { action: "dispatch", ...task, text: "exact brief" } as const;

async function run(args: string[]): Promise<void> {
  if ((await Bun.spawn(args).exited) !== 0) {
    throw new Error("cannot prepare isolated receiver socket");
  }
}

// Forward the request to the actual launcher and hold its successful reply
// outside the daemon. Its only surviving evidence is the receiver journal.
async function intercept(directory: string, relay: string): Promise<PromiseWithResolvers<ActionRequest>> {
  const path = `${directory}/actions.sock`;
  await run(["mv", path, `${relay}/actions.sock`]);
  const request = Promise.withResolvers<ActionRequest>();
  const decoder = new FrameDecoder();
  const listener = Bun.listen({
    unix: path,
    socket: {
      data(_socket: Bun.Socket, bytes: Uint8Array): void {
        for (const frame of decoder.push(bytes).frames) {
          if (frame.kind === "payload") {
            const result = readActionRequest(frame.payload);
            if (result.ok) {
              request.resolve(result.value);
              return;
            }
          }
          request.reject(new Error("invalid managed action"));
        }
      },
    },
  });
  cleanups.add(() => listener.stop(true));
  await run(["chmod", "600", path]);
  return request;
}

test(
  "a committed Fleet brief survives daemon SIGKILL before the launcher's reply and worker exit",
  async () => {
    const place = await plainPlace("private");
    cleanups.add(() => removePlace(place));
    const first = await bootPlainDaemon(place, settings);
    cleanups.add(() => first.close());
    const { host } = first;
    const template = {
      id: "cat",
      argv: ["/bin/cat"],
      cwd: place.home,
      workspace: "shared",
      adapter: "raw",
    } as const;
    const launch = { op: "launch", launchKey, seat: "worker", session: "session", template } as const;
    unwrap(await managed(host, launch));
    const { directory, episode } = await ready(host);
    const bundle = "reserved";
    unwrap(await managed(host, { op: "reserve", bundle, ids: [task.id] }));
    const assign = { launchKey, id: task.id, episode, bundle, goal: "test", criteria: "echo" };
    unwrap(await managed(host, { ...assign, op: "assign" }));
    const request = await intercept(directory, place.home);
    const pending = host.call("fleet", { args: dispatch, read: readFleetReply });
    const committed = await exchangeAction(place.home, await request.promise);
    if (committed === null || committed.outcome === "refused") {
      throw new Error("receiver never committed the brief");
    }
    await first.kill();
    expect((await pending).ok).toBe(false);
    await run(["mv", "-f", `${place.home}/actions.sock`, `${directory}/actions.sock`]);
    const second = await bootPlainDaemon(place, settings);
    cleanups.add(() => second.close());
    await settle(second.host, (await ready(second.host)).episode);
    const messageId = committed.id;
    const expected = { task: { ...task, messageId, deliveryState: "confirmed" } };
    const show = { action: "show", ...task };
    const saved = unwrap(await second.host.call("fleet", { args: show, read: readFleetReply }));
    expect(saved).toMatchObject(expected);
    const replay = unwrap(await second.host.call("fleet", { args: dispatch, read: readFleetReply }));
    expect(replay).toMatchObject(expected);
    const status = unwrap(await second.host.deliveryStatus(messageId));
    expect(status).toMatchObject({ text: dispatch.text, state: "confirmed" });
    const args = { ...dispatch, text: "another brief" };
    expect((await second.host.call("fleet", { args, read: readFleetReply })).ok).toBe(false);
  },
  DEADLINE,
);
