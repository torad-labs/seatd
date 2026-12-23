import { expect, test } from "bun:test";
import { permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { permissionModeSaidBy, withPermissionMode } from "./pipe-permission-mode.policy.ts";

test("an explicit mode request replaces all launch flags; unrelated or empty requests cannot override it", () => {
  const request = (body: object): string =>
    `{"type":"control_request","request_id":"r","request":${JSON.stringify(body)}}`;
  const plan = permissionModeOfControlLine(request({ subtype: "set_permission_mode", mode: "plan" }));
  expect(plan).toBe("plan");
  const launch = ["--permission-mode=acceptEdits", "--resume=s1", "--permission-mode", "bypassPermissions"];
  const updated = withPermissionMode(launch, plan ?? "");
  expect(updated).toEqual(["--resume=s1", "--permission-mode=plan"]);
  expect(withPermissionMode(launch, "default")).toEqual(["--resume=s1", "--permission-mode=default"]);
  expect(permissionModeOfControlLine("{}")).toBeUndefined();
  expect(permissionModeOfControlLine(request({ subtype: "set_model", mode: "plan" }))).toBeUndefined();
  expect(permissionModeOfControlLine(request({ subtype: "set_permission_mode", mode: "" }))).toBeUndefined();
});

test("only a program's own status line says the mode it is in", () => {
  const status = (body: object): string => JSON.stringify({ type: "system", subtype: "status", ...body });
  expect(permissionModeSaidBy(status({ permissionMode: "plan" }))).toBe("plan");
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
