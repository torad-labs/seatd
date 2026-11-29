import { expect, test } from "bun:test";
import { permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { withPermissionMode } from "./pipe-permission-mode.policy.ts";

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
