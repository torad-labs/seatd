import { expect, test } from "bun:test";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { liveEditor, paste, queue, row, scene } from "./_ownership-scene.adapter.ts";

const { writeFileSync }: typeof fixture = fixture;

test("cancel of a queued message is answered not cancelled, Stop is not typed over AGY's queue, and the message still runs", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const message = user(crypto.randomUUID(), "A", "next");
    expect(queue(s, live, [message])).toEqual(["transferring"]);
    const cancel = {
      type: "control_request",
      name: "cancel_async_message",
      id: "cancel",
      payload: { [desktopKeys.messageUuid]: message.id },
    } as const;
    expect(await s.control(cancel)).toBe("local");
    expect(s.frames.at(-1)).toMatchObject({
      response: { [wireNames.requestId]: "cancel", response: { cancelled: false } },
    });
    // AGY's footer offers its queue, so its cancel key would put the message back in the editor.
    expect(await s.control({ type: "control_request", name: "interrupt", id: "held", payload: {} })).toBe(
      "no_transport",
    );
    expect(s.writes).toEqual([`${paste("A")}\r`]);
    writeFileSync(file, row("A", 2));
    live([]);
    expect(s.frames.filter((f) => f.state === "started").map((f) => f.command_uuid)).toEqual([message.id]);
    // With nothing queued the footer offers the cancel key, and Stop is that key.
    expect(await s.control({ type: "control_request", name: "interrupt", id: "stop", payload: {} })).toBe(
      "transferring",
    );
    expect(s.writes.at(-1)).toBe("\x1b");
    expect(s.db.query("select operation from exchange where operation='withdrawal'").values()).toHaveLength(
      1,
    );
  } finally {
    await s.close();
  }
});
