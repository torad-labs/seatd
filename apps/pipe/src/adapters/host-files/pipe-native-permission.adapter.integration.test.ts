import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { submitSocketAction } from "../../stream/_stream-input.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

/*
 * A Desktop session's launcher, run whole with no daemon, whose program asks leave for a tool: the prompt its journal
 * shows is answered on the launcher's own action socket with the existing `answer_prompt` action. Before January 2027
 * an ordinary native seat refused every such answer as `stale_target`, since nothing told its action driver of the
 * prompt the seat had open. The program is a stand-in that asks once and says what it was answered.
 */

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const HOST = "CLAUDE_CODE_HOST_SESSION_ID";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const POLL_MS = 20;
/** Opens a turn and asks leave for one call once it is spoken to, and repeats each answer it is given. */
const PROGRAM = `
const ask = {type:"control_request",request_id:"req-1",request:{subtype:"can_use_tool",tool_name:"FixtureOnly",tool_use_id:"toolu_1",input:{marker:"synthetic"}}};
for await (const line of console) {
  if (line.trim() === "") continue;
  const read = JSON.parse(line);
  if (read.type === "control_request") {
    console.log(JSON.stringify({type:"assistant",message:{role:"assistant",content:[]}}));
    console.log(JSON.stringify(ask));
  }
  if (read.type === "control_response") console.log(JSON.stringify({type:"answered",read}));
}
`;
/** What names another seat, program, call or input, and the reason each is refused with before anything is written. */
const MISNAMED = [
  ["sibling", { action: { source: "another-source" } }, "forbidden"],
  ["later-program", { action: { expectedGeneration: 2 } }, "stale_generation"],
  ["other-child", { action: { expectedChild: 8 } }, "stale_child"],
  ["edited-input", { payload: { callFingerprint: "another-input" } }, "stale_target"],
] as const;

/** What the journal says of an action that is not over yet. */
const WAITING: readonly string[] = ["accepted", "uncertain"];

interface Session {
  readonly dir: string;
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  /** The lines that reached Desktop's side so far. */
  readonly seen: string[];
  readonly reading: Promise<void>;
}

async function until<T>(read: () => T | undefined): Promise<T> {
  for (;;) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await Bun.sleep(POLL_MS);
  }
}

/** The launcher as Desktop starts one, with its journal in a folder of the test's own, spoken to once. */
async function started(root: string): Promise<Session> {
  const dir = `${root}/wire`;
  const env: Record<string, string> = { [HOST]: `local_${crypto.randomUUID()}` };
  env.HOME = root;
  env.PATH = "/usr/bin:/bin";
  const argv = [process.execPath, ENTRY, "--stream-v2", dir, "--root", root, "--"];
  const proc = Bun.spawn([...argv, process.execPath, "-e", PROGRAM], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const seen: string[] = [];
  const reading = (async (): Promise<void> => {
    const decoder = new TextDecoder();
    let held = "";
    for await (const chunk of proc.stdout) {
      const parts = `${held}${decoder.decode(chunk, { stream: true })}`.split("\n");
      held = parts.pop() ?? "";
      seen.push(...parts.filter((part) => part.length > 0));
    }
  })();
  proc.stdin.write(`${INITIALIZE}\n`);
  await proc.stdin.flush();
  // The launcher's folder holds its token once its program is registered, and its journal is read from then on.
  await until(() => existsSync(`${dir}/owner.token`) || undefined);
  return { dir, proc, seen, reading };
}

/** Runs `body` against a launcher of its own, which is ended with it however the body ends. */
async function withSession(body: (session: Session) => Promise<void>): Promise<void> {
  const root = mkdtempSync(`${realpathSync("/tmp")}/pv2-np-`);
  let session: Session | undefined;
  try {
    session = await started(root);
    await body(session);
  } finally {
    session?.proc.kill();
    rmSync(root, { recursive: true, force: true });
  }
}

/** The facts of one name the session's journal holds so far. */
function factsOf({ dir }: Session, name: string): readonly JsonObject[] {
  const facts = openPipeJournalReader(dir)
    .reader.after(0)
    .filter((frame) => frame.kind === "fact");
  return facts.filter((frame) => frame.fact === name).map((frame) => frame.payload);
}

/** How the journal says the action `id` ended, once it says. */
function outcomeOf({ dir }: Session, id: string): string | undefined {
  const outcomes = openPipeJournalReader(dir)
    .reader.after(0)
    .filter((frame) => frame.kind === "outcome");
  return outcomes.findLast((frame) => frame.actionId === id && !WAITING.includes(frame.status))?.status;
}

/** One `answer_prompt` on the session's action socket, naming what its open prompt shows, changed by `over`. */
async function answerPrompt(
  session: Session,
  id: string,
  over: { readonly action?: JsonObject; readonly payload?: JsonObject } = {},
): Promise<JsonValue> {
  const [shown] = await until(() => {
    const open = factsOf(session, "promptOpened");
    if (open.length > 0) {
      return open;
    }
  });
  const { native = null, prompt = null, call = null, callFingerprint = null } = shown ?? {};
  const identity: { readonly source: string } = await Bun.file(`${session.dir}/identity.json`).json();
  return await submitSocketAction(`${session.dir}/actions.sock`, {
    token: (await Bun.file(`${session.dir}/owner.token`).text()).trim(),
    action: {
      source: identity.source,
      sender: "host",
      id,
      kind: "answer_prompt",
      class: "control",
      expectedGeneration: 1,
      expectedChild: 1,
      targetEntity: { kind: "prompt", id: String(prompt), expectedState: "open" },
      payload: { native, prompt, call, callFingerprint, decision: "allow", ...over.payload },
      ...over.action,
    },
  });
}

/** What the program said it was answered: each answer as it read it. */
function answeredOf({ seen }: Session): readonly JsonObject[] {
  return seen.map((line): JsonObject => JSON.parse(line)).filter((line) => line.type === "answered");
}

async function ended(session: Session): Promise<number> {
  await session.proc.stdin.end();
  const code = await session.proc.exited;
  await session.reading;
  return code;
}

test("a native Desktop seat shows the prompt it has open and refuses every answer that is not for it", async () => {
  await withSession(async (session) => {
    for (const [id, over, reason] of MISNAMED) {
      expect(await answerPrompt(session, id, over), id).toMatchObject({ outcome: "refused", reason });
    }
    expect(factsOf(session, "promptOpened")).toMatchObject([
      { native: "req-1", call: "toolu_1", kind: "permission" },
    ]);
    // The right prompt with another request or call is taken in, and refused by what follows the seat's prompts.
    for (const [id, payload] of [
      ["other-request", { native: "req-2" }],
      ["other-call", { call: "toolu_2" }],
    ] as const) {
      expect(await answerPrompt(session, id, { payload }), id).toMatchObject({ outcome: "accepted" });
      expect(await until(() => outcomeOf(session, id)), id).toBe("refused");
    }
    expect(await ended(session)).toBe(0);
    expect(answeredOf(session)).toEqual([]);
    // The prompt ended with its program, unanswered.
    const ends = factsOf(session, "promptSettled").map((fact) => fact.outcome);
    expect(ends).toHaveLength(1);
    expect(ends).not.toContain("allowed");
    expect(ends).not.toContain("denied");
  });
});

test.each([
  ["allow", "allowed"],
  ["deny", "denied"],
] as const)(
  "a native Desktop seat takes %s for its open prompt once, and closes Desktop's prompt",
  async (decision, settled) => {
    await withSession(async (session) => {
      expect(await answerPrompt(session, "answer", { payload: { decision } })).toMatchObject({
        outcome: "accepted",
      });
      expect(await until(() => outcomeOf(session, "answer"))).toBe("applied");
      await until(() => factsOf(session, "promptSettled")[0]);
      // A second answer finds no open prompt, and the first one sent again is told its own receipt.
      expect(await answerPrompt(session, "again", { payload: { decision } })).toMatchObject({
        outcome: "refused",
        reason: "stale_target",
      });
      expect(await answerPrompt(session, "answer", { payload: { decision } })).toMatchObject({
        id: "answer",
        outcome: "applied",
      });
      expect(await ended(session)).toBe(0);
      expect(answeredOf(session).map((said) => said.read)).toMatchObject([
        {
          type: "control_response",
          response: {
            subtype: "success",
            ...Object.fromEntries([["request_id", "req-1"]]),
            response: { behavior: decision, ...Object.fromEntries([["toolUseID", "toolu_1"]]) },
          },
        },
      ]);
      expect(factsOf(session, "promptSettled")).toMatchObject([{ native: "req-1", outcome: settled }]);
      expect(session.seen.filter((line) => line.includes('"control_cancel_request"'))).toEqual([
        '{"type":"control_cancel_request","request_id":"req-1"}',
      ]);
    });
  },
);
