import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder } from "../acp/_acp-owned-processes.ts";
import { claudeProjectFolderOf } from "../acp/acp-args.policy.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

const PEER = Bun.fileURLToPath(new URL("./_direct-history-peer.adapter.ts", import.meta.url));
const TURNS = 3;

afterAll(endOwned);

const START = Date.parse("2026-01-01T00:00:00Z");
const SECOND_MS = 1000;
const at = (second: number): string => new Date(START + second * SECOND_MS).toISOString();
const row = (step: number, fields: JsonRecord): JsonRecord => ({
  status: "DONE",
  ...Object.fromEntries([
    ["step_index", step],
    ["created_at", at(step)],
  ]),
  ...fields,
});
const asked = (step: number, text: string): JsonRecord =>
  row(step, {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  });
const said = (step: number, content: string): JsonRecord =>
  row(step, { type: "PLANNER_RESPONSE", source: "MODEL", content });
const opening = [asked(0, "one"), said(1, "first")];
const chat: readonly JsonRecord[] = [...opening, asked(2, "two"), said(TURNS, "second")];

interface Opened {
  readonly from?: string;
  readonly turns?: number;
}
interface Rig {
  /** AGY's record of a chat, as AGY has it by now. */
  record(name: string, rows: readonly JsonRecord[]): Promise<void>;
  /** A pipe is started on the chat, hears of some turns' ends, and is closed. */
  pipe(name: string, options?: Opened): Promise<void>;
  /** What Desktop opens the chat from. */
  shown(name: string): Promise<readonly JsonRecord[]>;
  put(name: string, line: JsonRecord): Promise<void>;
}
async function rig(): Promise<Rig> {
  const folder = `/tmp/sd-history-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/work/a.txt`, "");
  const root = (await realPathOf(folder)) ?? folder;
  const cwd = `${root}/work`;
  const pathOf = (name: string): string =>
    `${root}/claude/projects/${claudeProjectFolderOf(cwd)}/${name}.jsonl`;
  return {
    record: async (name: string, rows: readonly JsonRecord[]): Promise<void> => {
      const path = `${root}/agy/brain/${name}/.system_generated/logs/transcript_full.jsonl`;
      await Bun.write(path, rows.map((one) => `${JSON.stringify(one)}\n`).join(""));
    },
    pipe: async (name: string, { from = "", turns = 1 }: Opened = {}): Promise<void> => {
      const child = Bun.spawn([process.execPath, PEER, `${root}/agy`, from, name, String(turns)], {
        cwd,
        env: Object.fromEntries([
          ["HOME", root],
          ["CLAUDE_CONFIG_DIR", `${root}/claude`],
        ]),
        stderr: "pipe",
      });
      const [code, words] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0 || words !== "") {
        throw new Error(`the pipe ended ${code}: ${words}`);
      }
    },
    shown: async (name: string): Promise<readonly JsonRecord[]> => {
      const lines = (await Bun.file(pathOf(name)).text()).trimEnd().split("\n");
      return lines.map((line) => parseJsonRecordLine(line) ?? {});
    },
    put: async (name: string, line: JsonRecord): Promise<void> => {
      await Bun.write(pathOf(name), `${JSON.stringify(line)}\n`);
    },
  };
}
/** Each line goes on from the one before it. */
function isLinked(lines: readonly JsonRecord[]): boolean {
  return lines.every((line, index) => index === 0 || line.parentUuid === lines[index - 1]?.uuid);
}

test("a chat's history is written once, however many turns end and however often the chat is opened again", async () => {
  const { record, pipe, shown } = await rig();
  const name = crypto.randomUUID();
  await record(name, opening);
  await pipe(name, { turns: TURNS });
  const begun = await shown(name);
  expect(begun.map((line) => line.type)).toEqual(["user", "assistant"]);
  await record(name, chat);
  await pipe(name);
  await pipe(name, { from: name, turns: TURNS });
  const whole = await shown(name);
  expect(whole).toHaveLength(chat.length);
  expect(whole.slice(0, begun.length)).toEqual([...begun]);
  expect(isLinked(whole)).toBe(true);
});

test("steps another writer of the file has already told are not told again", async () => {
  const { record, pipe, shown, put } = await rig();
  const name = crypto.randomUUID();
  await put(name, { uuid: crypto.randomUUID(), type: "assistant", timestamp: at(1) });
  await record(name, chat);
  await pipe(name);
  const whole = await shown(name);
  expect(whole.map((line) => line.type)).toEqual(["assistant", "user", "assistant"]);
  expect(isLinked(whole)).toBe(true);
});

test("a fork opens with the history of the chat it was made from, and that chat keeps its own", async () => {
  const { record, pipe, shown } = await rig();
  const [parent, fork] = [crypto.randomUUID(), crypto.randomUUID()];
  await record(parent, opening);
  await pipe(parent);
  await record(fork, chat.slice(opening.length));
  await pipe(fork, { from: parent });
  const whole = await shown(fork);
  expect(whole).toHaveLength(chat.length);
  expect(isLinked(whole)).toBe(true);
  expect(whole.every((line) => line.sessionId === fork)).toBe(true);
  expect(await shown(parent)).toHaveLength(opening.length);
});
