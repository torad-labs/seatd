import { expect, test } from "bun:test";
import { permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { permissionModeSaidBy, withPermissionMode } from "./pipe-permission-mode.policy.ts";

test("a replacement's argv names the one mode it starts in, whatever the first launch said", () => {
  expect(withPermissionMode(["--model=m", "--permission-mode", "bypassPermissions"], "plan")).toEqual([
    "--model=m",
    "--permission-mode=plan",
  ]);
  // The one-time bypass of a first launch is appended after the launch's own flag: both go.
  expect(
    withPermissionMode(
      ["--permission-mode=acceptEdits", "--resume=s1", "--permission-mode", "bypassPermissions"],
      "default",
    ),
  ).toEqual(["--resume=s1", "--permission-mode=default"]);
  expect(withPermissionMode(["--model=m"], "plan")).toEqual(["--model=m", "--permission-mode=plan"]);
});

test("only a set_permission_mode request names a mode", () => {
  const request = (body: object): string =>
    `{"type":"control_request","request_id":"r","request":${JSON.stringify(body)}}`;
  expect(permissionModeOfControlLine(request({ subtype: "set_permission_mode", mode: "plan" }))).toBe("plan");
  expect(permissionModeOfControlLine(request({ subtype: "set_permission_mode", mode: "" }))).toBeUndefined();
  expect(permissionModeOfControlLine(request({ subtype: "set_model", model: "m" }))).toBeUndefined();
  expect(permissionModeOfControlLine('{"type":"user"}')).toBeUndefined();
});

test("only a program's own status line says the mode it is in", () => {
  const status = (body: object): string => JSON.stringify({ type: "system", subtype: "status", ...body });
  // The line Claude Code 2.1.332 writes when its mode changes.
  const written =
    '{"type":"system","subtype":"status","status":null,"permissionMode":"plan","uuid":"u","session_id":"s"}';
  expect(permissionModeSaidBy(written)).toBe("plan");
  expect(permissionModeSaidBy(status({ status: "compacting" }))).toBeUndefined();
  expect(permissionModeSaidBy(status({ permissionMode: "" }))).toBeUndefined();
  expect(permissionModeSaidBy('{"type":"system","subtype":"init","permissionMode":"plan"}')).toBeUndefined();
  // A model's text that quotes such a line is a string inside another line, never a line of its own.
  const quoted = JSON.stringify({
    type: "assistant",
    message: { content: status({ permissionMode: "plan" }) },
  });
  expect(permissionModeSaidBy(quoted)).toBeUndefined();
  expect(permissionModeSaidBy('{"type":"system","subtype":"status","permissionMode":"plan"')).toBeUndefined();
});
