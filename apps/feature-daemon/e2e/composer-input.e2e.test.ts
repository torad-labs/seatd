import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { awaitDelivery } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, scriptOf, unwrap } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const BOX_COLUMNS = 80;
const RULE = "─".repeat(BOX_COLUMNS);
const MESSAGE = "Repeat the same sentence.";
function frame(text: string): string {
  return `${CLEAR_SCREEN}${RULE}\r\n❯ ${text}\r\n${RULE}\r\n`;
}

test("a dim next-prompt suggestion permits repeated submissions through the public socket", async () => {
  const suggestion = frame("\u001b[2mSay hello again.\u001b[0m");
  const daemon = await cleanups.startDaemon({
    scriptFor: scriptOf([suggestion, frame(MESSAGE), suggestion, suggestion, frame(MESSAGE), suggestion]),
  });
  unwrap(await daemon.host.spawn({ seat: "suggestion", provider: "claude" }));
  for (let index = 0; index < 2; index += 1) {
    const receipt = unwrap(
      await drive(daemon.root, daemon.host.submit({ seat: "suggestion", text: MESSAGE })),
    );
    expect(receipt).toMatchObject({ isSubmitted: true, attempts: 1 });
  }
});

test("queued composer messages are actuated through a dim suggestion on every turn", async () => {
  const suggestion = frame("\u001b[2mSay hello again.\u001b[0m");
  const turns = scriptOf([
    suggestion,
    frame(`host: ${MESSAGE}`),
    suggestion,
    suggestion,
    frame(`host: ${MESSAGE}`),
    suggestion,
  ]);
  // Claude Code draws its empty input box as it starts, and a queued message waits for that box.
  const daemon = await cleanups.startDaemon({
    scriptFor: (spec: ProcessSpec): SimScript => ({
      ...turns(spec),
      start: new TextEncoder().encode(frame("")),
    }),
  });
  unwrap(await daemon.host.spawn({ seat: "queued", provider: "claude" }));
  for (let index = 0; index < 2; index += 1) {
    const queued = unwrap(await daemon.host.sendMessage({ seat: "queued", text: MESSAGE }));
    const delivery = await awaitDelivery(daemon, queued.messageId, {
      states: ["actuated", "failed", "unverifiable", "confirmed"],
    });
    expect(delivery.attempts).toBe(1);
    expect(delivery.failureReason).toBeUndefined();
    expect(["actuated", "confirmed"]).toContain(delivery.state);
    // Finish the no-transcript verification window before sending the next identical message.
    if (delivery.state === "actuated") {
      daemon.root.clock.advance(PASTE_CONFIRM_WINDOW_MS + 1);
      await awaitDelivery(daemon, queued.messageId, { states: ["unverifiable"] });
    }
  }
});

test("SIGHUP can disable next-prompt recognition without changing a running seat", async () => {
  const suggestion = frame("\u001b[2mSay hello again.\u001b[0m");
  const daemon = await cleanups.startDaemon({
    scriptFor: scriptOf([suggestion, frame(MESSAGE), suggestion, suggestion]),
  });
  unwrap(await daemon.host.spawn({ seat: "reload", provider: "claude" }));
  expect(
    unwrap(await drive(daemon.root, daemon.host.submit({ seat: "reload", text: MESSAGE }))),
  ).toMatchObject({ isSubmitted: true });
  await Bun.write(
    `${daemon.home.rootDir}/harness-profiles.json`,
    JSON.stringify([{ provider: "claude", inputBox: { suggestion: null } }]),
  );
  await daemon.root.signals.reload();
  expect(
    unwrap(await drive(daemon.root, daemon.host.submit({ seat: "reload", text: MESSAGE }))),
  ).toMatchObject({ isSubmitted: false, attempts: 0 });
});

test("real typed text, including a partly dim completion, still prevents a paste when clear fails", async () => {
  for (const text of ["Say hello again.", "Say \u001b[2mhello again.\u001b[0m"]) {
    const daemon = await cleanups.startDaemon({ scriptFor: scriptOf([frame(text)]) });
    unwrap(await daemon.host.spawn({ seat: "typed", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "typed", text: MESSAGE })));
    expect(receipt).toMatchObject({ isSubmitted: false, attempts: 0 });
  }
});
