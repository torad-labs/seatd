import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { arrayField, wireObject } from "../../acp/acp-json.policy.ts";
import { framesOf, registered, send, until } from "../../adapters/host-files/_managed-launch.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { bridgedCommand } from "../bridged-program.policy.ts";
import { OUT_OF_QUOTA, QUEUED, RULES } from "./_agy-stand-in.policy.ts";
import { desktopArgs, openChat } from "./_agy-stand-in-world.adapter.ts";

/*
 * The product check of AGY (`scripts/product-check-verdict.ts`): the `seatd-pipe` that ships, in each form it ships in,
 * with a stand-in for AGY on the terminal it holds. Each of its scenarios goes through the parts that only a built
 * program has: the screen library beside it, and itself started again as the bridge, as AGY's hook and as AGY's editor.
 */

const LIMIT_MS = 60_000;
setDefaultTimeout(LIMIT_MS);
afterAll(endOwned);

test("a chat of Desktop's is answered, and a Stop gives back together what waited", async () => {
  const chat = await openChat(desktopArgs);
  await chat.open();
  expect(await chat.reply("first")).toBe("Gemini Helium · low: first");

  const held = chat.type("hold on");
  await chat.state(held, "started");
  const waiting = [chat.type("one"), chat.type("two")];
  await chat.file(QUEUED, "one\ntwo");
  const from = chat.reading.frames.length;
  expect(await chat.request({ subtype: "interrupt" })).toMatchObject({ subtype: "success" });
  expect(await chat.end(held)).toMatchObject(wireObject([["terminal_reason", "aborted_streaming"]]));
  expect(await chat.asked("ui_prompt_fill", from)).toMatchObject({ text: " one\ntwo" });
  await Promise.all(waiting.map((uuid) => chat.state(uuid, "cancelled")));

  // What was given back is the person's again. AGY answers the next message and nothing else.
  expect(await chat.reply("again")).toBe("Gemini Helium · low: again");
  expect(await chat.close()).toBe(0);
});

test("a message sent before AGY is open is answered, also from a caller that opened nothing", async () => {
  const chat = await openChat((root) =>
    bridgedCommand("agy", { path: "", leadingArgs: [] }, { path: `${root}/bin/agy`, args: [] }).slice(1),
  );
  expect(await chat.reply("early")).toBe("Gemini Helium · low: early");
  await chat.close();
});

test("an answer AGY has no quota for says so in AGY's words, and the next message is not held by its panel", async () => {
  const chat = await openChat(desktopArgs);
  await chat.open();
  expect(await chat.end(chat.type("quota"))).toMatchObject(
    wireObject([
      ["is_error", true],
      ["result", "Quota reached. Resets in 2h."],
    ]),
  );
  await chat.file(OUT_OF_QUOTA, "");
  expect(await chat.reply("after")).toBe("Gemini Helium · low: after");
  await chat.close();
});

test("a model, and an effort by itself, are AGY's from the next message on", async () => {
  const chat = await openChat(desktopArgs);
  await chat.open();
  const model = "claude-antigravity--gem-neon";
  expect(await chat.request({ subtype: "set_model", model })).toMatchObject({ subtype: "success" });
  expect(await chat.reply("which")).toBe("Gemini Neon · low: which");
  const settings = { effortLevel: "high" };
  const changed = await chat.request({ subtype: "apply_flag_settings", settings });
  expect(changed).toMatchObject({ subtype: "success" });
  expect(await chat.reply("and now")).toBe("Gemini Neon · high: and now");
  await chat.close();
});

test("a command of AGY's runs only once Desktop has allowed it", async () => {
  const chat = await openChat(desktopArgs);
  await chat.open();
  const refused = chat.reply("run one");
  const no = { behavior: "deny", message: "not now" };
  expect(await chat.asked("can_use_tool", 0, no)).toMatchObject({
    input: { [wireNames.commandLine]: "one" },
  });
  expect(await refused).toBe("refused: one, not now");
  const from = chat.reading.frames.length;
  const allowed = chat.reply("run two");
  expect(await chat.asked("can_use_tool", from, { behavior: "allow" })).toMatchObject({
    input: { [wireNames.commandLine]: "two" },
  });
  expect(await allowed).toBe("ran: two");
  await chat.close();
});

test("what the launch allows and refuses are AGY's own rules, and one AGY has no form for is named", async () => {
  const allowed = ["Bash(git log:*)", "Bash(npm run *)", "Read", "Edit", "Write", "mcp__my.notes"];
  // AGY would read each of these as leave, or a ban, for more than it says.
  const unknown = ["Bash(rm x)", "Read(/work/**)", "WebFetch(domain:example.com)", "Task"];
  const refused = ["Bash(git push)", "Edit", "mcp__wiki__wipe"];
  const unknownRefused = ["Write", "Edit(/etc/**)"];
  const chat = await openChat((root) => [
    ...desktopArgs(root),
    `--allowedTools=${[...allowed, ...unknown].join(",")}`,
    `--disallowedTools=${[...refused, ...unknownRefused].join(",")}`,
  ]);
  const opened = await chat.open();
  const rules = {
    allow: ["command(git log)", "command(npm run)", "read_file(*)", "write_file(*)", "mcp(my_notes/*)"],
    deny: ["command(git push)", "write_file(*)", "mcp(wiki/wipe)"],
  };
  await chat.file(RULES, JSON.stringify(rules));
  expect(arrayField(opened, "seatd_unavailable").filter((name) => String(name).includes("Tools."))).toEqual([
    ...unknown.map((rule) => `allowedTools.${rule}`),
    ...unknownRefused.map((rule) => `disallowedTools.${rule}`),
  ]);
  // AGY keeps them: nobody is asked about a command that either names.
  expect(await chat.reply("run git log -1")).toBe("ran: git log -1");
  expect(await chat.reply("run git push")).toBe("ruled out: git push");
  await chat.close();
});

test("Desktop's own check of a call can have the person asked about one the launch allows", async () => {
  const chat = await openChat((root) => [...desktopArgs(root), "--allowedTools=Bash(git log:*)"]);
  await chat.open({
    hooks: wireObject([["PreToolUse", [{ matcher: "run_command|Bash", hookCallbackIds: ["check"] }]]]),
  });
  const reply = chat.reply("run git log");
  const verdict = { hookEventName: "PreToolUse", permissionDecision: "ask" };
  await chat.asked("hook_callback", 0, { hookSpecificOutput: verdict });
  expect(await chat.asked("can_use_tool", 0, { behavior: "allow" })).toMatchObject({
    input: { [wireNames.commandLine]: "git log" },
  });
  expect(await reply).toBe("ran: git log");
  await chat.close();
});

test("an AGY that a workflow starts by name is spoken to on the same terminal", async () => {
  const chat = await openChat((root) => {
    const run = `${root}/run`;
    return ["--managed-v2", run, "--name", "managed", "--root", run, "--", `${root}/bin/agy`];
  });
  const token = await registered(chat.root);
  const run = `${chat.root}/run`;
  const payload = { text: "hello" };
  expect(await send(run, token, { source: "test", payload })).toMatchObject({ outcome: "accepted" });
  const ended = await until(() =>
    framesOf(run).find((frame) => frame.kind === "fact" && frame.fact === "turnEnded"),
  );
  expect(ended).toMatchObject({ payload: { reply: "Gemini Helium · low: hello", status: "succeeded" } });
  chat.child.kill("SIGTERM");
  await chat.close();
});
