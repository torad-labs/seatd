import { expect, test } from "bun:test";
import { observe } from "./pipe-adapter.contract.ts";
import { watchAdapterProfile } from "./pipe-profile.adapter.ts";

function runner(revision: string, metric: string, regex: string): unknown {
  return {
    pipeAdapter: {
      kind: "declarative",
      framing: "line",
      catalog: {
        adapter: "runner",
        revision,
        interfaces: ["progress@1"],
        facts: { progress: { type: "object" } },
        actions: {},
        evidenceKinds: ["process"],
      },
      rules: [{ name: "progress", payload: { metric, value: 1 }, regex, evidence: "process" }],
      templates: {},
    },
  };
}
test("SIGHUP installs a new revision atomically, keeping old readers and rejecting malformed changes", async () => {
  let profile: unknown = {};
  const errors: unknown[] = [];
  const profiles = watchAdapterProfile({
    read: () => profile,
    rejected(error: unknown): void {
      errors.push(error);
    },
  });
  try {
    expect(await profiles.open("owner")).toBeUndefined();
    profile = runner("1", "pass", "ok");
    process.emit("SIGHUP", "SIGHUP");
    const old = await profiles.open("owner");
    profile = runner("1", "fail", "ok");
    process.emit("SIGHUP", "SIGHUP");
    profile = runner("2", "fail", "ok");
    process.emit("SIGHUP", "SIGHUP");
    profile = runner("3", "pass", "[");
    process.emit("SIGHUP", "SIGHUP");
    const latest = await profiles.open("owner");
    if (old === undefined || latest === undefined) {
      throw new Error("missing profile");
    }
    await old.driver.initialize(1);
    await latest.driver.initialize(2);
    expect(errors.map(String).join(" ")).toContain("new revision");
    expect(errors).toHaveLength(2);
    expect((await observe(old, "ok\n"))[0]).toMatchObject({ revision: "1", payload: { metric: "pass" } });
    expect((await latest.observers[0]?.observe({ generation: 2, chunk: "ok\n" }))?.[0]).toMatchObject({
      revision: "2",
      payload: { metric: "fail" },
    });
  } finally {
    profiles.close();
  }
});

test("watchAdapterProfile opens built-in claude-stream, acp, and codex adapters by profile name", async () => {
  let profile: unknown = { pipeAdapter: "claude-stream" };
  const profiles = watchAdapterProfile({
    read: () => profile,
    rejected(error: unknown): void {
      throw error;
    },
  });
  try {
    expect((await profiles.open("owner"))?.catalog.adapter).toBe("claude-stream");
    profile = { pipeAdapter: "acp" };
    process.emit("SIGHUP", "SIGHUP");
    expect((await profiles.open("owner"))?.catalog.adapter).toBe("acp");
    profile = { pipeAdapter: "codex" };
    process.emit("SIGHUP", "SIGHUP");
    expect((await profiles.open("owner"))?.catalog.adapter).toBe("codex");
  } finally {
    profiles.close();
  }
});
