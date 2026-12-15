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

test("a launcher that stopped polling is not mistaken for one still starting", async () => {
  await withRig(async (rig) => {
    const poll = launcherAsks(rig, { childId: "former" });
    const staleMs = 30_000;
    rig.again.next.clock.advance(staleMs);
    expect(await poll).toEqual({ ok: true, value: undefined });
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    inbox.queue.receive(message("stale", WORDS), caller);
    await inbox.tick();
    expect(caller.receiptsOf("stale").at(-1)).toBe("refused");
  });
});

test("a live process whose launcher never opens input cannot keep a send accepted forever", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    inbox.queue.receive(message("closed", WORDS), caller);
    await inbox.tick();
    expect(caller.receiptsOf("closed")).toEqual(["accepted"]);
    const pastStartupMs = 30_000;
    rig.again.next.clock.advance(pastStartupMs);
    await inbox.tick();
    expect(caller.receiptsOf("closed").at(-1)).toBe("refused");
  });
});
