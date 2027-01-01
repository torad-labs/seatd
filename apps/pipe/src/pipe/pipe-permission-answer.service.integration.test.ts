import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isJsonRecord, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { claudeStreamAdapter } from "../drivers/claude-stream-adapter.service.ts";
import { observe } from "../drivers/pipe-adapter.contract.ts";
import { launch, RESULT } from "./_pipe-meter-scene.ts";
import { askUserQuestionLine, desktopReplyLine, TURN_LINE } from "./_pipe-question-scene.ts";
import { inScene, type Scene, PLAN as SEAT_PLAN, until } from "./_pipe-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";

/*
 * A request to use a tool on a Desktop session's seat, allowed or denied by a command the daemon hands the launcher,
 * as `seatd answer --allow` or `--deny` does. Until January 2027 the launcher only counted such a request, and
 * nothing but Desktop's own window could answer it. The answer names the request, its tool call and that call's
 * fingerprint, which is the one the program's adapter puts on the open prompt, and reaches that request alone.
 *
 * Each case runs the real launcher against a stand-in daemon and is read at three edges, none of them the launcher's
 * own account: what the daemon was told became of the answer, what was written on the program's input, and what
 * Desktop was told.
 */

const INPUT = { command: "synthetic", path: "/nowhere" };
const ASKED = toolAsk("req-1", "toolu_1");
const SIBLING = toolAsk("req-2", "toolu_2", { command: "another call" });
const BEFORE = '{"type":"system","subtype":"before-the-answer"}';
const AFTER = '{"type":"system","subtype":"after-the-answer"}';

function toolAsk(requestId: string, toolUseId: string, input: JsonRecord = INPUT): string {
  const request = wireObject([
    ["subtype", "can_use_tool"],
    ["tool_name", "FixtureOnly"],
    ["tool_use_id", toolUseId],
    ["input", input],
  ]);
  return JSON.stringify({ type: "control_request", ...wireObject([["request_id", requestId]]), request });
}

/** The fingerprint the program's adapter puts on the prompt `line` opens, which is what a caller is shown. */
async function shownFingerprint(line: string): Promise<string> {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const opened = (await observe(adapter, `${line}\n`)).find((fact) => fact.name === "promptOpened");
  return String(opened?.payload.callFingerprint);
}

function fieldOf(value: unknown, key: string): unknown {
  if (isJsonRecord(value)) {
    return value[key];
  }
  return undefined;
}

/** What the daemon was told became of each command: its receipt, or why it was not answered. */
function decisionsOf({ daemon }: Scene): readonly unknown[] {
  return daemon.sent("pipeInput").flatMap((row) => {
    const outcome = row.controlResult;
    if (outcome === undefined) {
      return [];
    }
    if (fieldOf(outcome, "ok") === true) {
      return [["id", "requestId", "toolUseId", "behavior"].map((key) => fieldOf(outcome, key))];
    }
    return [[fieldOf(outcome, "id"), fieldOf(outcome, "ok"), fieldOf(outcome, "errorKind")]];
  });
}

type Program = Scene["host"]["started"][number] | undefined;

/** The answers on a program's input, each whole, and anything that reached it as a message. */
function inputOf(program: Program): {
  readonly answers: readonly unknown[];
  readonly words: readonly string[];
} {
  const lines = (program?.read?.join("") ?? "").split("\n").filter((line) => line.length > 0);
  return {
    answers: lines
      .filter((line) => line.includes('"control_response"'))
      .map((line): unknown => fieldOf(JSON.parse(line), "response")),
    words: lines.filter((line) => line.includes('"type":"user"')),
  };
}

function closedOf(seen: readonly string[]): readonly unknown[] {
  return seen
    .filter((line) => line.includes('"control_cancel_request"'))
    .map((line): unknown => fieldOf(JSON.parse(line), "request_id"));
}

/** Hands the launcher one command, once Desktop has all the program wrote, and waits for what the daemon is told. */
async function command(
  scene: Scene,
  running: { seen(): readonly string[] },
  sent: { readonly program: Program; readonly control: JsonObject },
): Promise<readonly unknown[]> {
  const { program, control } = sent;
  const told = decisionsOf(scene).length;
  const seenBefore = running.seen().length;
  program?.say(BEFORE);
  await until(() => running.seen().slice(seenBefore).includes(BEFORE), "Desktop has what came before");
  scene.daemon.offer({ ok: true, result: { control } }, "pipeInput");
  await until(() => decisionsOf(scene).length > told, "the daemon told what became of the answer");
  program?.say(AFTER);
  await until(() => running.seen().slice(seenBefore).includes(AFTER), "the program still ran after");
  return decisionsOf(scene).slice(told);
}

/** A launcher whose program is in a turn and has asked `asked`, with the first ask's names for an answer. */
async function asking(
  scene: Scene,
  asked: readonly string[],
): Promise<{
  readonly running: ReturnType<typeof launch>;
  readonly program: Program;
  readonly named: JsonObject;
}> {
  const { host, daemon } = scene;
  host.send(`${INITIALIZE}\n`);
  const running = launch(scene);
  await until(() => daemon.sent("pipeInput").length > 0, "the launcher asked for lines");
  const [program] = host.started;
  for (const line of [TURN_LINE, ...asked]) {
    program?.say(line);
  }
  // Desktop answers only what it was shown, and the launcher follows a request as it shows it.
  await until(() => asked.every((line) => running.seen().includes(line)), "Desktop has the requests");
  const fingerprint = await shownFingerprint(asked[0] ?? "");
  return {
    running,
    program,
    named: { kind: "answerPermission", requestId: "req-1", toolUseId: "toolu_1", fingerprint },
  };
}

function endOf(scene: Scene, running: { finish(): Promise<number> }): Promise<number> {
  scene.daemon.restart({ pipeSpawn: SEAT_PLAN });
  return running.finish();
}

test.each([
  ["allow", { behavior: "allow", updatedInput: INPUT }, {}],
  ["deny", { behavior: "deny", message: "not on this machine" }, { message: "not on this machine" }],
] as const)(
  "a request to use a tool takes %s once, as Desktop would give it, and Desktop's prompt is closed",
  async (decision, given, more) => {
    await inScene({ pipeInput: [] }, async (scene) => {
      const { running, program, named } = await asking(scene, [ASKED, SIBLING]);
      // The launcher says on its asks that it takes such an answer, which is what the daemon sends it by.
      expect(scene.daemon.sent("pipeInput")[0]?.capabilities).toContain("answer-permission");
      const control = { ...named, decision, ...more };
      expect(await command(scene, running, { program, control: { id: "a1", ...control } })).toEqual([
        ["a1", "req-1", "toolu_1", decision],
      ]);
      // The same answer again, and the other decision, find nothing to answer and write nothing.
      for (const [id, again] of [
        ["a2", control],
        ["a3", { ...named, decision: "deny" }],
        ["a4", { ...named, decision: "allow" }],
      ] as const) {
        expect(await command(scene, running, { program, control: { id, ...again } }), id).toEqual([
          [id, false, "not-pending"],
        ]);
      }
      expect(inputOf(program)).toEqual({
        answers: [
          {
            subtype: "success",
            ...wireObject([["request_id", "req-1"]]),
            response: { ...given, ...wireObject([["toolUseID", "toolu_1"]]) },
          },
        ],
        words: [],
      });
      // Desktop is told to close the prompt that was answered, and not the one the program still asks.
      expect(closedOf(running.seen())).toEqual(["req-1"]);
      expect(await endOf(scene, running)).toBe(0);
    });
  },
);

test("an answer that names another request, tool call or input reaches no request, and each keeps its own answer", async () => {
  await inScene({ pipeInput: [] }, async (scene) => {
    const { running, program, named } = await asking(scene, [ASKED, SIBLING]);
    const edited = await shownFingerprint(toolAsk("req-1", "toolu_1", { command: "edited" }));
    const siblings = await shownFingerprint(SIBLING);
    const wrong: readonly (readonly [string, JsonObject])[] = [
      ["w1", { requestId: "req-unknown" }],
      ["w2", { requestId: "req-2" }],
      ["w3", { toolUseId: "toolu_2" }],
      ["w4", { fingerprint: siblings }],
      ["w5", { fingerprint: edited }],
    ];
    for (const [id, over] of wrong) {
      const control = { id, ...named, decision: "allow", ...over };
      expect(await command(scene, running, { program, control }), id).toEqual([[id, false, "not-pending"]]);
    }
    expect(inputOf(program)).toEqual({ answers: [], words: [] });
    expect(closedOf(running.seen())).toEqual([]);
    // The one named whole is answered, and the other still takes its own.
    const second = {
      kind: "answerPermission",
      requestId: "req-2",
      toolUseId: "toolu_2",
      fingerprint: siblings,
    };
    expect(
      await command(scene, running, { program, control: { id: "r1", ...named, decision: "allow" } }),
    ).toEqual([["r1", "req-1", "toolu_1", "allow"]]);
    expect(
      await command(scene, running, { program, control: { id: "r2", ...second, decision: "deny" } }),
    ).toEqual([["r2", "req-2", "toolu_2", "deny"]]);
    expect(closedOf(running.seen())).toEqual(["req-1", "req-2"]);
    expect(await endOf(scene, running)).toBe(0);
  });
});

const WITHDRAWN: string = JSON.stringify({
  type: "control_cancel_request",
  ...wireObject([["request_id", "req-1"]]),
});
const DESKTOPS: unknown = {
  subtype: "success",
  ...wireObject([["request_id", "req-1"]]),
  response: { behavior: "deny" },
};

function tookItBack(program: Program): Promise<void> {
  program?.say(WITHDRAWN);
  return Promise.resolve();
}

function endedItsTurn(program: Program): Promise<void> {
  program?.say(RESULT);
  return Promise.resolve();
}

async function answeredInDesktop(program: Program, scene: Scene): Promise<void> {
  scene.host.send(`${desktopReplyLine("req-1", "deny")}\n`);
  await until(() => inputOf(program).answers.length > 0, "Desktop's own answer reached the program");
}

type Ending = readonly [string, (program: Program, scene: Scene) => Promise<void>, readonly unknown[]];

/** Each way a request ends before an answer comes, and what is then on the program's input. */
const ENDINGS: readonly Ending[] = [
  ["the program took it back", tookItBack, []],
  ["its turn ended", endedItsTurn, []],
  ["Desktop answered it", answeredInDesktop, [DESKTOPS]],
];

test.each(ENDINGS)("an answer that comes after %s is for nothing", async (_ending, end, desktops) => {
  await inScene({ pipeInput: [] }, async (scene) => {
    const { running, program, named } = await asking(scene, [ASKED]);
    await end(program, scene);
    const control = { id: "late", ...named, decision: "allow" };
    expect(await command(scene, running, { program, control })).toEqual([["late", false, "not-pending"]]);
    // Only what Desktop itself answered is on the program's input.
    expect(inputOf(program)).toEqual({ answers: desktops, words: [] });
    expect(await endOf(scene, running)).toBe(0);
  });
});

test("neither kind of prompt is answered as the other, and nothing reaches the program as words", async () => {
  await inScene({ pipeInput: [] }, async (scene) => {
    const question = askUserQuestionLine({
      requestId: "req-q",
      toolUseId: "toolu_q",
      questions: [{ question: "Allow it?" }],
    });
    const { running, program, named } = await asking(scene, [ASKED, question]);
    // A question's answer that names the tool request, by its call or its request, is not for it.
    for (const toolUseId of ["toolu_1", "req-1"]) {
      const control = { id: toolUseId, kind: "answerQuestion", toolUseId, answers: { "Allow it?": "Yes" } };
      expect(await command(scene, running, { program, control }), toolUseId).toEqual([
        [toolUseId, false, "not-pending"],
      ]);
    }
    // An allow that names the question is not for it either.
    const asQuestion = {
      requestId: "req-q",
      toolUseId: "toolu_q",
      fingerprint: await shownFingerprint(question),
    };
    const control = { id: "p", ...named, ...asQuestion, decision: "allow" };
    expect(await command(scene, running, { program, control })).toEqual([["p", false, "not-pending"]]);
    expect(inputOf(program)).toEqual({ answers: [], words: [] });
    expect(await endOf(scene, running)).toBe(0);
  });
});
