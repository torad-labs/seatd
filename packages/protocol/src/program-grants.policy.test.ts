import { expect, test } from "bun:test";
import { parseManagedRequest } from "./managed-pipes.ts";

test("a managed launch can delegate only explicit scoped grants", () => {
  const launch = {
    op: "launch", launchKey: "build", session: "build", seat: "worker", scoped: true,
    template: { id: "tool", cwd: "/tmp", workspace: "isolated", argv: ["cat"], adapter: "stdio" },
  };
  const grant = { target: "reports", mode: "observe" };
  const realmPolicy = { grants: [grant] };
  expect(parseManagedRequest({ ...launch, realmPolicy }).ok).toBe(true);
  const { scoped: _scoped, ...unscoped } = launch;
  expect(parseManagedRequest({ ...unscoped, realmPolicy }).ok).toBe(false);
  for (const invalid of [{ mode: "host" }, { target: "*" }, { target: "host" }, { relation: "owned-child" },
    { mode: "partitioned" }, { admin: true }]) {
    expect(parseManagedRequest({
      ...launch, realmPolicy: { grants: [{ ...grant, ...invalid }] },
    }).ok).toBe(false);
  }
});
