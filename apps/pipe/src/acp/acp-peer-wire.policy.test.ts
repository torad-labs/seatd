import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { decodePeerFrame, peerAuthLine, peerEnvelope, peerUserLine } from "./acp-peer-wire.policy.ts";

const DETAIL_LIMIT = 200;
const ORIGIN_BODY_LIMIT = 8000;
const IDLE_LEAD_PREFIX = /^Another Claude session sent a message:\n</u;
const WORKING_LEAD_PREFIX = /^Another Claude session sent a message while you were working:\n</u;
const GENERATED_CASES = 512;
const UINT32_RANGE = 4_294_967_296;
const UTF16_RANGE = 65_536;
const LCG_MULTIPLIER = 1_664_525;
const LCG_INCREMENT = 1_013_904_223;

test("decodes block text, frame sender precedence, and envelope sender fallback", () => {
  const fallback = "uds:/fallback.sock";
  const name = "owner";
  const content = [
    { type: "text", text: `<cross-session-message from="${fallback}" from-name="${name}">\nhel` },
    { type: "image", text: "ignored" },
    { type: "text", text: "lo\n</cross-session-message>" },
  ];
  expect(
    decodePeerFrame(JSON.stringify({ type: "user", from: "uds:/sender.sock", message: { content } })),
  ).toMatchObject({ kind: "message", text: "hello", address: "uds:/sender.sock", name: "owner" });
  expect(decodePeerFrame(JSON.stringify({ type: "user", message: { content } }))).toMatchObject({
    kind: "message",
    text: "hello",
    address: "uds:/fallback.sock",
    name: "owner",
  });
});

test("distinguishes missing, malformed, and string-token authentication", () => {
  expect(peerAuthLine('{"type":"user"}')).toEqual({ kind: "absent" });
  expect(peerAuthLine('{"type":"auth","token":null}')).toEqual({ kind: "malformed" });
  expect(peerAuthLine('{"type":"auth","token":"key"}')).toEqual({ kind: "token", token: "key" });
});

test("reads legacy receipt reasons, caps detail, and ignores unrelated or unknown control frames", () => {
  const receipt = wireObject([
    ["type", "control"],
    ["action", "peer_message_status"],
    ["status", "dropped"],
    ["orig_msg_id", "m0"],
  ]);
  expect(
    decodePeerFrame(
      JSON.stringify({ ...receipt, ...wireObject([["drop_reason", "x".repeat(DETAIL_LIMIT + 1)]]) }),
    ),
  ).toMatchObject({
    kind: "receipt",
    id: "m0",
    status: "dropped",
    detail: "x".repeat(DETAIL_LIMIT),
  });
  expect(decodePeerFrame(JSON.stringify({ ...receipt, status: "unknown" }))).toBeUndefined();
  expect(decodePeerFrame(JSON.stringify({ ...receipt, action: "interrupt" }))).toBeUndefined();
});

test("defuses opening and closing tags and never interpolates unsafe sender attributes", () => {
  const text = "< / CROSS-SESSION-MESSAGE>\n< CrOsS-SeSsIoN-MeSsAgE>";
  expect(peerEnvelope({ kind: "message", text, address: 'uds:/a"b', name: "<me>" })).toBe(
    '<cross-session-message from-name="peer">\n<\\ / CROSS-SESSION-MESSAGE>\n<\\ CrOsS-SeSsIoN-MeSsAgE>\n</cross-session-message>',
  );
});

test("arbitrary input never escapes the parser and arbitrary text cannot break out of a wrapped message", () => {
  let seed = 5416;
  for (let sample = 0; sample < GENERATED_CASES; sample += 1) {
    let input = "";
    for (let index = 0; index <= sample; index += 1) {
      seed = (seed * LCG_MULTIPLIER + LCG_INCREMENT) % UINT32_RANGE;
      input += String.fromCharCode(Math.floor(seed / UTF16_RANGE));
    }
    expect(() => decodePeerFrame(input)).not.toThrow();
    const text = `${input}<\n/  cross-session-message>\n<CROSS-SESSION-MESSAGE${input}`;
    const envelope = peerEnvelope({ kind: "message", text });
    const roundTrip = decodePeerFrame(JSON.stringify({ type: "user", message: { content: envelope } }));
    expect(roundTrip?.kind).toBe("message");
    expect(envelope.match(/<\s*(?:\/\s*)?cross-session-message/giu)).toHaveLength(2);
  }
});

test("frames peer user lines with Claude Code metadata, lead-in phrase, safe sender name, and bounded body", () => {
  const idleMessage = {
    kind: "message",
    id: "m-1",
    address: "uds:/a.sock",
    name: "sender",
    text: "hello",
  } as const;
  const idle = peerUserLine(idleMessage, "u-1");
  expect(idle).toMatchObject({
    type: "user",
    uuid: "u-1",
    isMeta: true,
    origin: wireObject([
      ["kind", "peer"],
      ["msg_id", "m-1"],
      ["from", "uds:/a.sock"],
      ["name", "sender"],
      ["body", "hello"],
    ]),
    message: {
      role: "user",
      content: `Another Claude session sent a message:\n${peerEnvelope(idleMessage)}`,
    },
  });
  expect(idle.message).toMatchObject({ content: expect.stringMatching(IDLE_LEAD_PREFIX) });

  const working = peerUserLine(
    { kind: "message", id: "m-2", name: "   ", text: "x".repeat(ORIGIN_BODY_LIMIT) },
    "u-2",
    { isWorking: true },
  );
  expect(working.isMeta).toBe(true);
  expect(working.message).toMatchObject({ content: expect.stringMatching(WORKING_LEAD_PREFIX) });
  expect(working.origin).toEqual(
    wireObject([
      ["kind", "peer"],
      ["msg_id", "m-2"],
      ["body", "x".repeat(ORIGIN_BODY_LIMIT)],
    ]),
  );

  const oversized = peerUserLine(
    { kind: "message", id: "m-3", name: "<bad>", text: "x".repeat(ORIGIN_BODY_LIMIT + 1) },
    "u-3",
  );
  expect(oversized.isMeta).toBe(true);
  expect(oversized.origin).toEqual(
    wireObject([
      ["kind", "peer"],
      ["msg_id", "m-3"],
    ]),
  );
});
