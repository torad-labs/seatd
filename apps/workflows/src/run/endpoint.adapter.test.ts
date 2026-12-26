import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_LAUNCH_SCOPED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { openEndpoint, retireEndpoint, type Spec } from "./endpoint.adapter.ts";

const LIMIT_MS = 5000;

test("cleanup fences an interrupted reservation even when no launch was registered", async () => {
  using directory = replayDirectory();
  let released = false;
  const advertised = [...Object.values(MANAGED_CAPABILITY), MANAGED_LAUNCH_SCOPED_CAPABILITY];
  using _daemon = standIn(directory.path, advertised, {
    reserve: ({ bundle = "", ids = [] }: JsonObject) => ({
      ok: true,
      result: { bundle, ids, released },
    }),
    release: ({ bundle = "" }: JsonObject) => {
      released = true;
      return { ok: true, result: { bundle, ids: ["slot"], released } };
    },
    launch: () => undefined,
  });
  const spec: Spec = {
    run: "run",
    key: crypto.randomUUID(),
    deadline: Date.now() + LIMIT_MS,
    endpoint: {
      template: { id: "worker", argv: ["worker"], cwd: directory.path, workspace: "shared", adapter: "test" },
      actions: ["write"],
      catalog: { adapter: "test", revision: "1" },
      cleanupMs: LIMIT_MS,
    },
  };
  const { signal } = new AbortController();
  await expect(openEndpoint(directory.path, spec, signal)).rejects.toThrow("outcome unknown");
  await retireEndpoint(directory.path, spec, signal);
  await retireEndpoint(directory.path, spec, signal);
  await expect(openEndpoint(directory.path, spec, signal)).rejects.toThrow("already released");
});
