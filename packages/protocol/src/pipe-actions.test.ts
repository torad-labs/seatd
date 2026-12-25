import { expect, test } from "bun:test";
import { readActionRequest, readPipeAction } from "./pipe-actions.ts";

const action = {
  sender: "desk",
  id: "message",
  source: "pipe",
  class: "ordinary" as const,
  kind: "input",
  payload: "  a   b\n ",
};
test("wire preserves the full literal and null", () => {
  for (const payload of [action.payload, null, { text: action.payload }]) {
    const request = { token: "claim", action: { ...action, payload } };
    expect(readActionRequest(request)).toEqual({ ok: true, value: request });
  }
});
test("SDK replies, status and an app's page can pass a held prompt, but an MCP change cannot", () => {
  for (const kind of ["reply_mcp", "mcp_status", "mcp_read_resource"]) {
    expect(readPipeAction({ ...action, kind, class: "control", payload: {} }).ok).toBe(true);
    expect(readPipeAction({ ...action, kind, payload: {} }).ok).toBe(false);
  }
  expect(readPipeAction({ ...action, kind: "mcp_set_servers", class: "control", payload: {} }).ok).toBe(
    false,
  );
});
test("refuse spoofed lanes, malformed fences, and ambiguous commands", () => {
  for (const patch of [
    { kind: "interrupt" },
    { class: "control" },
    { id: "" },
    { expectedGeneration: -1 },
    { expectedChild: 1.1 },
    { targetEntity: { kind: "card" } },
    { payload: Number.POSITIVE_INFINITY },
    { class: "control", kind: "cancel_work" },
    { other: "ignored" },
  ]) {
    expect(readPipeAction({ ...action, ...patch }).ok).toBe(false);
  }
  expect(readActionRequest({ token: "t", action, lookup: action }).ok).toBe(false);
});
