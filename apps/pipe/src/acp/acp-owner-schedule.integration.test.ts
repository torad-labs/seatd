import { afterAll, expect, test } from "bun:test";
import { fixture } from "../adapters/host-files/_native-fixture.ts";
import { listenForHooks } from "../adapters/host-files/agy-hook-socket.adapter.ts";
import { session } from "../translators/_desktop-samples.ts";
import { endOwned, own, ownChild } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import { endingOf, waitUntil } from "./_acp-wait.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

afterAll(endOwned);
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const { join, temporary, rmSync, readdirSync, existsSync, readFileSync }: typeof fixture = fixture;

function hookCommand(dir: string): string {
  const hooks: JsonRecord = JSON.parse(readFileSync(join(dir, ".agents/hooks.json"), "utf8"));
  const group = arrayField(recordField(hooks, "seatd-pipe"), "PreToolUse").find(isJsonRecord);
  const action = arrayField(group, "hooks").find(isJsonRecord);
  const command = stringField(action, "command");
  if (command === undefined || command === "") {
    throw new Error("missing generated PreToolUse command");
  }
  return command;
}

async function preToolUse(home: string, command: string, name: string): Promise<JsonRecord> {
  const payload = {
    hookEventName: "PreToolUse",
    conversationId: session,
    toolCall: { id: `call-${name}`, name, args: { prompt: "fixture", delaySeconds: 1 } },
  };
  const hook = Bun.spawn({
    cmd: ["/bin/sh", "-c", command],
    cwd: home,
    env: runtimeEnvOf(home),
    stdin: new Blob([JSON.stringify(payload)]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const closeHook = ownChild(hook);
  try {
    const output = await new Response(hook.stdout).text();
    if ((await hook.exited) !== 0) {
      throw new Error(`Generated hook failed for ${name}`);
    }
    return JSON.parse(output);
  } finally {
    closeHook();
  }
}

async function exercise(home: string, dir: string): Promise<{ calls: string[]; reply: JsonRecord }> {
  const command = hookCommand(dir);
  const calls: string[] = [];
  const listener = listenForHooks(dir, (hook) => {
    const tool = stringField(recordField(hook.payload, "toolCall"), "name");
    if (tool === undefined) {
      throw new Error("Hook arrived without a tool name");
    }
    calls.push(tool);
    hook.answer({ decision: "allow" });
  });
  const close = own(() => listener.close());
  try {
    const probe = await preToolUse(home, command, "read_file");
    if (probe.decision !== "allow" || calls.length !== 1 || calls[0] !== "read_file") {
      throw new Error("The reference read_file call did not reach the permission responder");
    }
    const reply = await preToolUse(home, command, "schedule");
    return { calls, reply };
  } finally {
    close();
  }
}

// Leave Desktop stdin open without initialize. The real CLI creates its
// witness first. No model, program or schedule runs. Only the generated
// hook talks to a permission responder on the private witness socket.
for (const wire of ["interactive", "direct"]) {
  test(`[ELI-08] --agy-schedule-owner=agy reaches the ${wire} hook responder`, async () => {
    const home = temporary("agy-sch-");
    const remove = own(() => rmSync(home, { recursive: true, force: true }));
    const argv = ["--agy-bin=/bin/false", `--agy-wire=${wire}`, "--agy-schedule-owner=agy"];
    expect(parseAcpBridgeConfig(argv).isScheduleOwner).toBeUndefined();
    const child = Bun.spawn({
      cmd: [process.execPath, PIPE, "--agy", ...argv],
      cwd: home,
      env: runtimeEnvOf(home),
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
    const close = ownChild(child);
    const ending = endingOf(child);
    try {
      const dirs = (): string[] =>
        readdirSync(home)
          .filter((name) => name.startsWith("seatd-pipe-launches-"))
          .map((name) => join(home, name))
          .filter((dir) => existsSync(join(dir, ".agents/hooks.json")));
      await waitUntil(() => dirs().length > 0, "private hook installed by the translator", { ending });
      expect(dirs()).toHaveLength(1);
      expect(await exercise(home, String(dirs()[0]))).toMatchObject({
        calls: ["read_file", "schedule"],
        reply: { decision: "allow" },
      });
    } finally {
      try {
        await child.stdin.end();
        await child.exited;
      } finally {
        close();
        remove();
      }
    }
  });
}
