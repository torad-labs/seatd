import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { jsonLine, sizeOf, withClaudeSeat } from "./_transcript-reads-fixtures.ts";

const MESSAGE_ID = "native-note-one";
const MESSAGE_ID_KEY = "msg_id";
const DELIVERY_ID_KEY = "delivery_id";
const ORIGIN: Readonly<Record<string, unknown>> = {
  kind: "peer",
  [MESSAGE_ID_KEY]: MESSAGE_ID,
  from: "unknown",
  verifiedPeerPid: 1234,
  verifiedPeerProcStart: "5678",
};
const PROMPT = '<\\cross-session-message from-name="seatd">\nhost: ok\n<\\/cross-session-message>';
function receipt(kind: "busy" | "idle", origin: unknown = ORIGIN): Record<string, unknown> {
  if (kind === "busy") {
    return {
      type: "attachment",
      uuid: "receiver-attachment",
      renderedRole: "system",
      attachment: { type: "queued_command", prompt: PROMPT, origin, [DELIVERY_ID_KEY]: "receiver-local-id" },
    };
  }
  return {
    type: "user",
    uuid: "receiver-user",
    origin,
    turnOrigin: "peer",
    promptSource: "system",
    message: { role: "user", content: `Another Claude session sent a message:\n${PROMPT}` },
  };
}

test("a peer id counts once across queued and idle records, not by rendered text or receiver ids", () => {
  withClaudeSeat((rig) => {
    const secondId = "native-note-two";
    const second = { ...ORIGIN, [MESSAGE_ID_KEY]: secondId };
    const count = (id: string): number =>
      rig.adapter.countMatches(rig.path, {
        fromByte: 0,
        toByte: sizeOf(rig),
        normalized: "not present in the prompt",
        nativeMessageId: id,
      });
    writeFileSync(rig.path, jsonLine(receipt("busy")));
    expect(count(MESSAGE_ID)).toBe(1);
    expect(count(secondId)).toBe(0);
    expect(count("receiver-local-id")).toBe(0);

    // A different frame arrives idle with exactly the same text.
    appendFileSync(rig.path, jsonLine(receipt("idle", second)));
    expect(count(secondId)).toBe(1);
    expect(count(MESSAGE_ID)).toBe(1);
    expect(count("different-message")).toBe(0);

    appendFileSync(rig.path, jsonLine({ ...receipt("busy"), uuid: "copied-attachment" }));
    appendFileSync(rig.path, jsonLine({ ...receipt("idle", second), uuid: "copied-user" }));
    expect(count(MESSAGE_ID)).toBe(1);
    expect(count(secondId)).toBe(1);

    appendFileSync(rig.path, jsonLine(receipt("idle")));
    appendFileSync(rig.path, jsonLine(receipt("busy", second)));
    expect(count(MESSAGE_ID)).toBe(1);
    expect(count(secondId)).toBe(1);
    expect(count("receiver-local-id")).toBe(0);
  });
});

test("a peer frame the receiver queues mid-turn is confirmed at its enqueue, and once as it is dequeued and begun", () => {
  withClaudeSeat((rig) => {
    const count = (): number =>
      rig.adapter.countMatches(rig.path, {
        fromByte: 0,
        toByte: sizeOf(rig),
        normalized: "not present in the prompt",
        nativeMessageId: MESSAGE_ID,
      });
    writeFileSync(
      rig.path,
      jsonLine({ type: "queue-operation", operation: "enqueue", origin: ORIGIN, content: PROMPT }),
    );
    expect(count()).toBe(1);
    appendFileSync(rig.path, jsonLine({ type: "queue-operation", operation: "dequeue" }));
    appendFileSync(rig.path, jsonLine(receipt("idle")));
    expect(count()).toBe(1);
  });
});
test("other queue operations, quoted ids, foreign origins and unverified peers are not native receipts", () => {
  withClaudeSeat((rig) => {
    writeFileSync(
      rig.path,
      [
        { type: "queue-operation", operation: "remove", origin: ORIGIN, content: PROMPT },
        { type: "queue-operation", operation: "enqueue", origin: { ...ORIGIN, verifiedPeerPid: 0 } },
        { type: "user", message: { role: "user", content: JSON.stringify(ORIGIN) } },
        receipt("busy", { ...ORIGIN, kind: "user" }),
        receipt("idle", { ...ORIGIN, verifiedPeerPid: 0 }),
        receipt("busy", { ...ORIGIN, verifiedPeerProcStart: "" }),
        { type: "attachment", attachment: { type: "tool_result", origin: ORIGIN, prompt: PROMPT } },
      ]
        .map(jsonLine)
        .join(""),
    );
    expect(
      rig.adapter.countMatches(rig.path, {
        fromByte: 0,
        toByte: sizeOf(rig),
        normalized: MESSAGE_ID,
        nativeMessageId: MESSAGE_ID,
      }),
    ).toBe(0);
  });
});
