import { expect, test } from "bun:test";
import { parseAcpBridgeConfig, parseCodexBridgeConfig } from "../acp/acp-bridge-config.policy.ts";
import { bridgedCommand } from "./bridged-program.policy.ts";
import { observe } from "./pipe-adapter.contract.ts";
import { openAdapter } from "./pipe-profile.adapter.ts";

const OWNER = { owner: "owner" };

test("profiles open known or declared adapters, leave raw pipes alone and explain invalid selections", async () => {
  const names = ["claude-stream", "acp", "agy", "codex"];
  const adapters = await Promise.all(names.map((name) => openAdapter(name, OWNER)));
  expect(adapters.map((adapter) => adapter?.catalog.adapter)).toEqual(names);
  expect(await openAdapter("raw", OWNER)).toBeUndefined();
  expect(await openAdapter(undefined, OWNER)).toBeUndefined();
  const defined = await openAdapter(
    {
      kind: "declarative",
      framing: "line",
      catalog: {
        adapter: "runner",
        revision: "7",
        interfaces: ["progress@1"],
        facts: { progress: { type: "object" } },
        actions: {},
        evidenceKinds: ["process"],
      },
      rules: [{ name: "progress", payload: { metric: "pass", value: 1 }, regex: "ok", evidence: "process" }],
      templates: {},
    },
    OWNER,
  );
  if (defined === undefined) {
    throw new Error("no adapter");
  }
  await defined.driver.initialize(1);
  expect((await observe(defined, "ok\n"))[0]).toMatchObject({ revision: "7", payload: { metric: "pass" } });
  for (const [spec, reason] of [
    ["claude", "no adapter is named claude"],
    [{ kind: "executable" }, "needs its argv"],
    [{ kind: "executable", argv: ["true"], timeoutMs: -1 }, "timeoutMs"],
  ] as const) {
    await expect(openAdapter(spec, OWNER), JSON.stringify(spec)).rejects.toThrow(reason);
  }
});

test("an agent with a bridge runs behind it, with its own program and its own arguments", () => {
  const self = { path: "/bin/seatd-pipe", leadingArgs: ["--x"] };
  const command = bridgedCommand("codex", self, {
    path: "/bin/codex",
    args: ["--model=m", "--codex-bin=/bin/another"],
    flags: ["--codex-prefix=bridge-"],
  });
  const [path, ...args] = command;
  expect(path).toBe("/bin/seatd-pipe");
  expect(args.join(" ")).toStartWith("--x --codex --codex-bin=/bin/codex ");
  expect(command).toContain("--output-format=stream-json");
  // What the program is given decides nothing about the bridge.
  expect(parseCodexBridgeConfig(command.slice(self.leadingArgs.length + 2))).toMatchObject({
    binary: "/bin/codex",
    prefix: "bridge-",
    restArgv: expect.arrayContaining(["--model=m", "--codex-bin=/bin/another"]),
  });
  const agy = bridgedCommand("agy", self, { path: "/bin/agy", args: ["--agy-wire=desktop"] });
  // Only its adapter reads this bridge, so it tells its record whatever the program is given.
  expect(parseAcpBridgeConfig(agy.slice(self.leadingArgs.length + 2))).toMatchObject({
    binary: "/bin/agy",
    isRecorded: true,
    restArgv: expect.arrayContaining(["--agy-wire=desktop"]),
  });
});
