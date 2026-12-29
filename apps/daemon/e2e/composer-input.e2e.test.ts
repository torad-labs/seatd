import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { awaitDelivery } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const BOX_COLUMNS = 80;
const RULE = "─".repeat(BOX_COLUMNS);
const MESSAGE = "Repeat the same sentence.";
function frame(text: string): string {
  return `${CLEAR_SCREEN}${RULE}\r\n❯ ${text}\r\n${RULE}\r\n`;
}

test("only fully dim suggestions allow repeated submits, and only while the profile recognizes them", async () => {
  const suggestion = frame("\u001b[2mSay hello again.\u001b[0m");
  const nextSuggestion = frame("\u001b[2mSay goodbye.\u001b[0m");
  const drafts = new Map([
    ["typed", frame("Say hello again.")],
    ["partial", frame("Say \u001b[2mhello again.\u001b[0m")],
  ]);
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, {
      scriptFor: (spec: ProcessSpec) =>
        scriptOf(
          [frame(MESSAGE), nextSuggestion, frame(MESSAGE), nextSuggestion],
          drafts.get(spec.owner.seat) ?? suggestion,
        )(spec),
    }),
  });
  for (const seat of drafts.keys()) {
    unwrap(await daemon.host.spawn({ seat, provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat, text: MESSAGE })));
    expect(receipt, seat).toMatchObject({ isSubmitted: false, attempts: 0 });
    expect(recording.typedInto(seat), seat).toEqual([]);
  }

  unwrap(await daemon.host.spawn({ seat: "suggestion", provider: "claude" }));
  for (let index = 0; index < 2; index += 1) {
    const receipt = unwrap(
      await drive(daemon.root, daemon.host.submit({ seat: "suggestion", text: MESSAGE })),
    );
    expect(receipt).toMatchObject({ isSubmitted: true, attempts: 1 });
    // The hash is of the screen the submit ended on, not of the one it found or pasted into.
    expect(unwrap(await daemon.host.readScreen("suggestion"))).toMatchObject({ hash: receipt.screenHash });
  }
  const beforeReload = [...recording.typedInto("suggestion")];
  await Bun.write(
    `${daemon.home.rootDir}/harness-profiles.json`,
    JSON.stringify([{ provider: "claude", inputBox: { suggestion: null } }]),
  );
  await daemon.root.signals.reload();
  expect(
    unwrap(await drive(daemon.root, daemon.host.submit({ seat: "suggestion", text: MESSAGE }))),
  ).toMatchObject({ isSubmitted: false, attempts: 0 });
  expect(recording.typedInto("suggestion")).toEqual(beforeReload);
});

test("queued composer messages are actuated through a dim suggestion on every turn", async () => {
  const suggestion = frame("\u001b[2mSay hello again.\u001b[0m");
  // Claude Code draws its empty input box as it starts, and a queued message waits for that box.
  const daemon = await cleanups.startDaemon({
    scriptFor: scriptOf(
      [frame(`host: ${MESSAGE}`), suggestion, frame(`host: ${MESSAGE}`), suggestion],
      frame(""),
    ),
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
