import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import {
  launcherAsks,
  launcherWrote,
  MESSAGE_UUID,
  pipeInboxOf,
  sessionWrites,
  WORDS,
  withRig,
} from "./_pipe-inbox-rig.ts";
import { SEAT } from "./_pipe-seat-world.ts";

test("one send before the first launcher poll survives startup, and only the agent's receipt settles it", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const id = "early";
    inbox.queue.receive(message(id, WORDS), caller);
    await inbox.tick();
    expect(caller.receiptsOf(id)).toEqual(["accepted"]);

    const target = { childId: "program-one", cancelScope: "session-one" };
    const first = launcherAsks(rig, target);
    const sending = inbox.tick();
    const { line, next } = await launcherWrote(rig, first, target);
    await sending;
    expect(JSON.parse(line)).toMatchObject({ type: "user", uuid: MESSAGE_UUID, message: { content: WORDS } });
    expect(caller.receiptsOf(id)).toEqual(["accepted", "entering"]);

    sessionWrites(rig, { type: "user", uuid: MESSAGE_UUID, message: { role: "user", content: WORDS } });
    await inbox.tick();
    expect(caller.receiptsOf(id)).toEqual(["accepted", "entering", "entered", "settled"]);
    const reconnect = listenerOf();
    inbox.queue.receive(message(id, WORDS), reconnect);
    await inbox.tick();
    expect(reconnect.receiptsOf(id)).toEqual(caller.receiptsOf(id));
    rig.again.next.seats.pipes.inputs.onSeatEnded(SEAT, rig.token);
    expect(await next).toEqual({ ok: true, value: undefined });
  });
});

test("a send to a launcher that is silent, or has yet to open its input, says it waits and goes once the launcher asks", async () => {
  for (const moment of ["stopped polling", "never polled"]) {
    await withRig(async (rig) => {
      const inbox = pipeInboxOf(rig);
      const target = { childId: "former" };
      const longMs = 3_600_000;
      if (moment === "stopped polling") {
        const poll = launcherAsks(rig, target);
        rig.again.next.clock.advance(longMs);
        await poll;
      }
      const caller = listenerOf();
      inbox.queue.receive(message("m1", WORDS), caller);
      await inbox.tick();
      rig.again.next.clock.advance(longMs);
      await inbox.tick();
      await inbox.tick();
      // Said once, however long the launcher stays silent.
      expect(caller.receiptsOf("m1"), moment).toEqual(["accepted", "held"]);
      expect(caller.heldOf("m1"), moment).toEqual([
        expect.objectContaining({ reason: "launcher-not-asking" }),
      ]);

      const asking = launcherAsks(rig, target);
      const sending = inbox.tick();
      const { line, next } = await launcherWrote(rig, asking, target);
      await sending;
      expect(JSON.parse(line), moment).toMatchObject({ uuid: MESSAGE_UUID, message: { content: WORDS } });
      rig.again.next.seats.pipes.inputs.onSeatEnded(SEAT, rig.token);
      expect(await next, moment).toEqual({ ok: true, value: undefined });
    });
  }
});
