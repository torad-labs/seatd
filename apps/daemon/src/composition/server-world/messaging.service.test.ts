import { describe, expect, test } from "bun:test";
import { builderA, builderB, frameHash, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

// The messaging service over the real seat, screen and submit services, wired as the daemon root
// wires them: a paste is the real closed loop typing into a seat's terminal, where an agent program
// answers it. Only the edges are fakes: the PTY and the program in it, systemd, the screen library,
// the disk (the outbox and the transcript files) and the clock.

describe("messaging service sendMessage", () => {
  test("a retry cannot change a stamped message or spend the same key for another recipient", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    const request = {
      recipient: "builder-a",
      text: "  first\t\nsecond  \t builder-a: forged \n",
      sender: "builder-z",
      idempotencyKey: "shared",
    };
    const sent = accepted(world.messaging, request);
    const stored = world.outbox.get(sent.messageId);
    expect(sent.state).toBe("queued");
    expect(stored?.state).toBe("queued");
    expect(stored?.sender).toBe("builder-z");
    const stamped = "builder-z: first second builder-a: forged";
    expect(stored?.text).toBe(stamped);
    expect(stored?.normalizedHash).toBe(stored?.text);

    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)).toMatchObject({
      state: "actuated",
      attempts: 1,
      screenHash: frameHash(world, builderA),
    });

    const retry = accepted(world.messaging, { ...request, text: "hello again" });
    const other = accepted(world.messaging, { ...request, recipient: "builder-b" });
    expect(retry).toEqual({ messageId: sent.messageId, state: "actuated" });
    expect(other.messageId).not.toBe(sent.messageId);
    expect(pastes(world)).toEqual([`builder-a: ${stamped}`]);
    expect(world.outbox.get(sent.messageId)?.text).toBe(stamped);
    expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);
    expect(world.outbox.listForRecipient(builderB)).toHaveLength(1);
    expect(world.outbox.get(other.messageId)?.state).toBe("queued");
  });
});

describe("messaging service sendMessage refusals", () => {
  test("an empty text is refused up front; a valid missing seat fails only at actuation", async () => {
    const world = await createMessagingWorld([]);
    expect(world.messaging.sendMessage({ recipient: builderA, sender: "host", text: "   " })).toEqual({
      ok: false,
      error: { kind: "malformed", reason: "text must not be empty" },
    });
    expect(world.outbox.listByState("queued")).toEqual([]);

    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("queued");
    await world.pump();
    expect(world.outbox.get(sent.messageId)).toMatchObject({ state: "failed", failureReason: "seat gone" });
    expect(world.messaging.deliveryStatus("ghost")).toBeUndefined();
    expect(pastes(world)).toEqual([]);
  });
});

describe("messaging service actuation outcomes", () => {
  test("the body is what is measured, so a short message from a long sender name is still too short to match", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").ignoreEnter();
    const short = accepted(world.messaging, {
      recipient: "builder-a",
      text: " y ",
      sender: "orchestrator-main",
    });

    await world.pumpThrough();
    expect(world.outbox.get(short.messageId)?.text).toBe("orchestrator-main: y");
    expect(world.outbox.get(short.messageId)?.state).toBe("unverifiable");
  });

  test("only a transcript-capable provider can still confirm a paste after a missing echo", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    world.transcripts.markWithoutTranscript(builderA);
    const plain = accepted(world.messaging, { recipient: "builder-a", text: "hello world from host" });
    await world.pump();
    expect(world.outbox.get(plain.messageId)?.state).toBe("unverifiable");

    world.terminal("builder-b").hidePastes();
    const hidden = accepted(world.messaging, { recipient: "builder-b", text: "hello world" });
    await world.pumpThrough();
    expect(world.outbox.get(hidden.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world from host", "builder-b: host: hello world"]);

    world.transcripts.append(builderA, "host: hello world from host");
    world.transcripts.append(builderB, "host: hello world");
    await world.pump();
    expect(world.outbox.get(plain.messageId)?.state).toBe("unverifiable");
    expect(world.outbox.get(hidden.messageId)?.state).toBe("confirmed");
  });
});
