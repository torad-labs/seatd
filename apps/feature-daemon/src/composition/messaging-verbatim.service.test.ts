import { expect, test } from "bun:test";
import type { SendFailure, SendReceipt } from "#features/messaging/delivery.types.ts";
import type { Result } from "#kernel/result.ts";
import { world } from "./_messaging-channel-world.ts";

/*
 * A verbatim message is a person's own turn (15-fleet-commands.md section 4.3): a person's words from the app reach a
 * session as they were written, pasted into its input whole and submitted, never stamped with a sender, never folded
 * onto one line, never sent over a channel that would make them another session's message. Asked for on November 19,
 * 2026, after a message typed key by key stopped halfway and left a lone "N" in a session's input.
 */

/** The queued message's id, where the service took it; a refusal fails the test with its reason. */
function messageIdOf(sent: Result<SendReceipt, SendFailure>): string {
  if (!sent.ok) {
    throw new Error(sent.error.reason);
  }
  return sent.value.messageId;
}

const HIS_WORDS = "Ship it tonight.\n\nThen:\n- merge the PR\n- tell me when it's live";

test("a verbatim turn is typed as written, newlines kept and no sender stamp, and confirmed", async () => {
  const rig = world({ hasChannel: false });
  const id = messageIdOf(rig.messaging.sendMessage({ recipient: rig.seat, text: HIS_WORDS, verbatim: true }));
  await rig.messaging.pump();
  expect(rig.terminal.turns).toEqual([HIS_WORDS]);
  expect(rig.messaging.deliveryStatus(id)?.state).toBe("confirmed");
});

test("a verbatim turn goes through the terminal even to a seat whose program has a message channel", async () => {
  const rig = world();
  const sent = rig.messaging.sendMessage({ recipient: rig.seat, text: HIS_WORDS, verbatim: true });
  expect(sent.ok).toBe(true);
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([]);
  expect(rig.terminal.turns).toEqual([HIS_WORDS]);
});

test("the outbox keeps a verbatim turn's text as written, where a message without it keeps the stamped line", () => {
  const rig = world({ hasChannel: false });
  const verbatim = messageIdOf(
    rig.messaging.sendMessage({ recipient: rig.seat, text: HIS_WORDS, verbatim: true }),
  );
  const stamped = messageIdOf(rig.messaging.sendMessage({ recipient: rig.seat, text: HIS_WORDS }));
  expect(rig.messaging.deliveryStatus(verbatim)?.text).toBe(HIS_WORDS);
  expect(rig.messaging.deliveryStatus(stamped)?.text).toBe(
    "host: Ship it tonight. Then: - merge the PR - tell me when it's live",
  );
});
