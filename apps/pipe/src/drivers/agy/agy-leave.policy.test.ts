import { expect, test } from "bun:test";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { conversationFilesOf } from "../../adapters/agy-state/agy-paths.policy.ts";
import { reachOf } from "./agy-leave.policy.ts";

/* Where each kind of `agy`'s tools may go with nobody asked: what it leaves out is asked of the person. */

const OWN = conversationFilesOf("c-1");

function reach(tool: string, mode: string, input: JsonRecord = {}): ReturnType<typeof reachOf> {
  return reachOf({ tool, input }, { mode, conversation: "c-1" });
}

test("a read stays in the session's folders and what agy keeps for itself, but in auto mode", () => {
  expect(reach("view_file", "default")).toEqual({ isSessionOpen: true, own: expect.arrayContaining([OWN]) });
  expect(reach("view_file", "auto")).toBe("anywhere");
});

test("an edit goes to the session's folders only in a mode that accepts edits, and to the plan in any", () => {
  expect(reach("write_to_file", "default")).toEqual({ isSessionOpen: false, own: [OWN] });
  expect(reach("write_to_file", "acceptEdits")).toEqual({ isSessionOpen: true, own: [OWN] });
  expect(reach("write_to_file", "auto")).toEqual({ isSessionOpen: true, own: [OWN] });
});

test("a command, and a tool agy adds later, may go nowhere", () => {
  expect(reach("run_command", "acceptEdits")).toEqual({ isSessionOpen: false, own: [] });
  expect(reach("a_tool_agy_adds_later", "auto")).toEqual({ isSessionOpen: false, own: [] });
});

test("agy looks at its background tasks and ends them unasked, and types into one only with leave", () => {
  const act = (action: string): unknown => reach("manage_task", "auto", wireObject([["Action", action]]));
  expect(["list", "status", "kill"].map(act)).toEqual(["anywhere", "anywhere", "anywhere"]);
  expect(act("send_input")).toEqual({ isSessionOpen: false, own: [] });
  expect(reach("manage_task", "auto")).toEqual({ isSessionOpen: false, own: [] });
});
