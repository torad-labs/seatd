import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { foldersAppliedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, OLD_INIT, TRANSLATOR_MODEL } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The permission scope Claude starts with after Codex. Codex enforces no rule, and says so of a write it takes the
 * folders of; the scope is still what Desktop wrote last, so Claude is given that write whole. Only the program's
 * answer says whether it took a write.
 */

const ARGS = [`--stands-in-for=${PROGRAM}`, "--input-format", "stream-json", `--model=${TRANSLATOR_MODEL}`];
const TO_CLAUDE =
  '{"type":"control_request","request_id":"back","request":{"subtype":"set_model","model":"claude-sonnet-4-6"}}';
const NOT_ENFORCED = "Codex does not enforce permission rules: the write's deny rules are not in force.";

interface Write {
  readonly permissions: JsonRecord;
  answer(requestId: string): JsonRecord;
}

function writeLineOf(requestId: string, permissions: JsonRecord): string {
  return JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", { subtype: "apply_flag_settings", settings: { permissions } }],
    ]),
  );
}

/** What Claude is sent as it takes over from a translator that was given `writes` and answered each. */
async function givenToClaude(writes: readonly Write[]): Promise<string> {
  let given = "";
  await inScene({ pipeSpawn: switchPlan(TRANSLATOR, ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const bound = { ...desktop.deps, realPlaceOf: (path: string): string => path };
    const running = runPipe(cliArgv(daemon.root, TRANSLATOR, ARGS), bound);
    await until(() => daemon.reports().length === 1, "translator started");
    const [first] = host.started;
    first?.say(OLD_INIT);
    for (const [at, { permissions, answer }] of writes.entries()) {
      const id = `write-${at}`;
      host.send(`${writeLineOf(id, permissions)}\n`);
      first?.say(JSON.stringify(answer(id)));
    }
    await until(
      () => writes.every((_write, at) => desktop.seen().some((line) => line.includes(`"write-${at}"`))),
      "every write answered",
    );
    host.send(`${TO_CLAUDE}\n`);
    await answerDrain(first);
    await until(() => host.started[1]?.read?.join("").includes(TO_CLAUDE) === true, "Claude given the model");
    const [, claude] = host.started;
    given = claude?.read?.join("") ?? "";
    await acceptSwitch(claude, "back");
    claude?.end({ code: 0, signal: undefined });
    await running;
  });
  return given;
}

const foldersApplied = (id: string): JsonRecord => foldersAppliedReplyOf(id, NOT_ENFORCED);
const success = (id: string): JsonRecord => controlOk(id);

test("a deny rule removed and added again on Codex is in the scope Claude starts with", async () => {
  const last = { allow: ["Read"], deny: ["WebFetch"] };
  const given = await givenToClaude([
    { permissions: { allow: ["Read"] }, answer: success },
    { permissions: last, answer: foldersApplied },
  ]);
  expect(given).toContain(JSON.stringify({ permissions: last }));
});

test("the folders and every rule of the last write Codex took reach Claude, those only Claude can read included", async () => {
  const last = {
    additionalDirectories: ["/work/shared"],
    allow: ["Bash(git * main)"],
    deny: ["Read(src/**)"],
    ask: ["WebFetch"],
  };
  const given = await givenToClaude([
    { permissions: { deny: ["Bash"] }, answer: foldersApplied },
    { permissions: last, answer: foldersApplied },
  ]);
  expect(given).toContain(JSON.stringify({ permissions: last }));
  expect(given).not.toContain('"deny":["Bash"]');

  const allowed = { allow: ["Bash(git * main)"] };
  expect(await givenToClaude([{ permissions: allowed, answer: success }])).toContain(
    JSON.stringify({ permissions: allowed }),
  );
});

test("a write the program took nothing of leaves the scope before it for Claude", async () => {
  const given = await givenToClaude([
    { permissions: { deny: ["Bash"] }, answer: foldersApplied },
    { permissions: { allow: ["Bash"] }, answer: (id: string) => controlError(id, "nothing applied") },
  ]);
  expect(given).toContain('"deny":["Bash"]');
  expect(given).not.toContain('"allow":["Bash"]');
});
