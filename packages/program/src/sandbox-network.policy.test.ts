import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { endpoint, parentOf, REQUESTS } from "./_topology-grant.ts";
import type { Capability, Source } from "./reactions.policy.ts";

function sandboxedChildSource(options: {
  readonly network?: "inherit" | "none";
  readonly deniedPaths?: readonly string[];
}): Source {
  const base = endpoint("worker", ["finish"]);
  const worker: Capability = {
    id: "worker",
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      ...base,
      confinement: {
        provider: "isolate",
        profile: "sealed-paths",
        ...(options.deniedPaths !== undefined && { deniedPaths: options.deniedPaths }),
        ...(options.network !== undefined && { network: options.network }),
      },
    },
  };
  return {
    name: "sandboxed-child",
    timeoutMs: 100,
    limit: REQUESTS,
    initial: {},
    reducers: [],
    caps: [worker],
    effects: { "worker.finish": { cap: "worker", input: {}, outcomes: { finished: {} } } },
    rules: [
      {
        id: "start",
        when: "program.started",
        intent: { kind: "request", action: "worker.finish", reads: {} },
      },
      { id: "done", when: "finished", intent: { kind: "stop", disposition: "success" } },
    ],
  };
}

test("a child cannot escalate sandbox network from none to inherit or drop deniedPaths", () => {
  const offlineGranted = compile("program", sandboxedChildSource({ deniedPaths: ["/lab/sealed"] }));
  const offlinePort = parentOf(offlineGranted.objective, ["worker.finish"]);
  const escalated = compile(
    "child",
    sandboxedChildSource({ deniedPaths: ["/lab/sealed"], network: "inherit" }),
    offlinePort.grant,
  );
  expect(() => compile("link", offlinePort.parent, "branch", escalated)).toThrow(
    "cannot escalate sandbox network from none to inherit",
  );

  const onlineGranted = compile(
    "program",
    sandboxedChildSource({ deniedPaths: ["/lab/sealed"], network: "inherit" }),
  );
  const onlinePort = parentOf(onlineGranted.objective, ["worker.finish"]);
  const keptOnline = compile(
    "child",
    sandboxedChildSource({ deniedPaths: ["/lab/sealed", "/lab/extra"], network: "inherit" }),
    onlinePort.grant,
  );
  expect(compile("link", onlinePort.parent, "branch", keptOnline)).toEqual(keptOnline);
  const narrowedOffline = compile(
    "child",
    sandboxedChildSource({ deniedPaths: ["/lab/sealed"], network: "none" }),
    onlinePort.grant,
  );
  expect(compile("link", onlinePort.parent, "branch", narrowedOffline)).toEqual(narrowedOffline);
  const droppedDenied = compile("child", sandboxedChildSource({ network: "inherit" }), onlinePort.grant);
  expect(() => compile("link", onlinePort.parent, "branch", droppedDenied)).toThrow(
    "differs from port confinement or launch envelope",
  );
});
