import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { startOf } from "./_process-reads.ts";
import { envOf, hasEscape, hasSgr, linesOf, type RichWorld, richWorld, stripEscapes } from "./_rich-cli.ts";
import { untilScreenShows } from "./_rich-screen.ts";

/*
 * seatInfo, seatProcessCheck, doctor, version, whoami and deliveryStatus as a person reads them, colored on a
 * terminal, the same content plain in a pipe, and --json as it was, against a private daemon (`_rich-cli.ts`).
 * status's panel is in cli-rich-inspect-status.e2e.test.ts.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0 } as const;
const ESC = "\u001b";
const SGR = { green: `${ESC}[32m`, bold: `${ESC}[1m` } as const;
const JSON_COLUMNS = 40;
const FIRST_NON_ASCII = 0x80;
/** A panel row, or a row under a heading: its label, two spaces or more, and where its value begins. */
const ROW = /^(?<lead>│ | {2})(?<label>[a-z][a-z ]*?) {2,}(?=\S)/u;
const SEAT_INFO_ROWS = ["state", "pid", "foreground", "viewers", "kept on exit", "output log"];
const LAUNCH_ROWS = ["runs", "in", "started by", "started"];
const VERSION_REACHABLE =
  /^seatd \d+\.\d+\.\d+\n {2}build {9}from source \(Bun [^)]+\)\n {2}daemon {8}reachable · protocol 1 · \d+ capabilities\n {2}daemon build {2}from source \(Bun [^)]+\)\n$/u;
const RUNG = /^ {2}(?<mark>[●○▶]) (?<step>[a-z]+)/u;
const AGO = /\d+[smhd] ago/u;
const LADDER = ["queued", "actuating", "actuated", "confirmed"];

let world: RichWorld;
let messageId: string;

beforeAll(async () => {
  world = await richWorld();
  await world.spawnSh("busy", "while :; do echo tick; sleep 0.3; done");
  await world.spawnSh("inbox", "exec cat");
  await untilScreenShows(world, { seat: "busy", text: "tick" });
  // --wait answers once the message has settled, so every read of it below sees one row: read while it still
  // moves, its --json and its timeline can each show a different state.
  const sent = await world.pipe(["sendMessage", "inbox", "--json", "--wait", "hello there"]);
  messageId = String(JSON.parse(sent.out).result.messageId);
});

afterAll(async () => {
  await world.close();
});

/** The rows of the text as labels and the column each value begins at. */
function rowsOf(text: string): { readonly label: string; readonly valueAt: number }[] {
  return linesOf(stripEscapes(text)).flatMap((line) => {
    const match = ROW.exec(line);
    if (match?.groups?.label === undefined) {
      return [];
    }
    return [{ label: match.groups.label, valueAt: match[0].length }];
  });
}

/** The first line that holds the word, in the plain text. */
function lineWith(text: string, word: string): string {
  return linesOf(stripEscapes(text)).find((line) => line.includes(word)) ?? "";
}

/** Whether every row's value begins at one column. */
function isAligned(text: string): boolean {
  return new Set(rowsOf(text).map((row) => row.valueAt)).size === 1;
}

describe("seatInfo and seatProcessCheck show aligned labelled rows", () => {
  test("the live pid in seatInfo selects the same process in text and JSON checks", async () => {
    const seatFacts = await world.pipe(["seatInfo", "busy"]);
    expect(seatFacts.code).toBe(EXIT.ok);
    expect(linesOf(seatFacts.out)[0]).toBe("busy");
    expect(rowsOf(seatFacts.out).map((row) => row.label)).toEqual([...SEAT_INFO_ROWS, ...LAUNCH_ROWS]);
    expect(isAligned(seatFacts.out)).toBe(true);
    expect(lineWith(seatFacts.out, "state")).toContain("live");
    expect((await world.pty(["seatInfo", "busy"])).raw).toContain(`${SGR.green}live`);
    const pid = String((await world.json(["seatInfo", "busy"])).pid);
    expect(lineWith(seatFacts.out, "  pid")).toEndWith(pid);
    const procStart = startOf(Number(pid));
    const args = ["seatProcessCheck", "busy", pid, procStart];
    const run = await world.pipe(args);
    expect(run.code).toBe(EXIT.ok);
    expect(rowsOf(run.out).map((row) => row.label)).toEqual(["verdict", "pid", "start", "foreground"]);
    expect(isAligned(run.out)).toBe(true);
    expect(lineWith(run.out, "  pid")).toContain(pid);
    expect(lineWith(run.out, "  start")).toContain(procStart);
    const checked = await world.json(args);
    expect(Object.keys(checked)).toEqual(["seat", "pid", "procStart", "state", "isForeground"]);
    expect(checked).toMatchObject({ seat: "busy", pid: Number(pid), procStart });
    expect(lineWith(run.out, "verdict")).toContain(String(checked.state));
  });
});

async function stableJson(command: "version" | "whoami"): Promise<Record<string, unknown>> {
  const args = [command, "--json"];
  const pipe = await world.pipe(args);
  const terminal = await world.pty([...args, "--color", "always"], { cols: JSON_COLUMNS });
  expect(pipe.code).toBe(EXIT.ok);
  expect(terminal.code).toBe(EXIT.ok);
  expect(hasEscape(terminal.raw)).toBe(false);
  expect(terminal.out).toBe(pipe.out);
  const reply = JSON.parse(pipe.out);
  expect(reply).toMatchObject({ ok: true, command });
  return reply.result;
}

describe("version and whoami", () => {
  test("version keeps the build line when unreachable and describes the hello when connected", async () => {
    const version = await stableJson("version");
    const daemon = JSON.parse(JSON.stringify(version.daemon));
    const run = await world.pipe(["version"]);
    expect(run.code).toBe(EXIT.ok);
    expect(run.out).toMatch(VERSION_REACHABLE);
    const build = `seatd ${String(version.version)}`;
    expect(linesOf(run.out)[0]).toBe(build);
    expect(run.out).toContain(`protocol ${daemon.protocolVersion}`);
    expect(run.out).toContain(`${daemon.capabilities.length} capabilities`);
    expect(daemon).toMatchObject({ reachable: true, protocolVersion: 1 });
    // The build advertises exactly the capabilities in its daemon's hello.
    expect(version.capabilities).toEqual(daemon.capabilities);
    expect(daemon.capabilities).toEqual(
      expect.arrayContaining([
        "attach-event-diverged",
        "fleet-lifecycle",
        "fleet-messaging",
        "fleet-status",
        "exit-detail",
        "seat-lifecycle",
        "seat-messaging",
        "seat-status",
      ]),
    );
    const offline = await world.pipe(["version", "--root", `${world.dir}/nowhere`]);
    expect(offline.code).toBe(EXIT.ok);
    expect(linesOf(offline.out)[0]).toBe(build);
    expect(offline.out).toContain("unreachable");
  });

  test("whoami shows who the token names, emphasized on a terminal", async () => {
    const who = String((await stableJson("whoami")).seat);
    expect(linesOf((await world.pipe(["whoami"])).out)[0]).toStartWith(who);
    expect((await world.pty(["whoami"])).raw).toContain(`${SGR.bold}${who}`);
  });
});

describe("deliveryStatus is a timeline", () => {
  test("the ladder in order, the state it is in marked, how long ago, and its attempts", async () => {
    const args = ["deliveryStatus", messageId];
    const row = await world.json(args);
    expect(row.messageId).toBe(messageId);
    expect(Object.keys(row)).toContain("enqueuedAt");
    const run = await world.pipe(args);
    expect(run.code).toBe(EXIT.ok);
    expect(hasEscape(run.out)).toBe(false);
    const lines = linesOf(run.out);
    expect(lines[0]).toBe(`message ${messageId}`);
    const rungs = lines.flatMap((line) => {
      const groups = RUNG.exec(line)?.groups;
      if (groups === undefined) {
        return [];
      }
      return [{ line, mark: groups.mark, step: groups.step }];
    });
    expect(rungs.slice(0, LADDER.length).map((rung) => rung.step)).toEqual(LADDER);
    const marked = rungs.filter((rung) => rung.mark === "▶");
    expect(marked.map((rung) => rung.step)).toEqual([String(row.state)]);
    expect(marked[0]?.line).toContain("changed ");
    expect(rungs[0]?.line).toMatch(AGO);
    expect(lineWith(run.out, "attempts")).toContain(String(row.attempts));
    const termed = await world.pty(args);
    expect(hasSgr(termed.raw)).toBe(true);
    expect(lineWith(termed.out, "▶")).toContain(String(row.state));
  });

  test("ASCII is drawn when asked, for the timeline, the status panel and the checklist", async () => {
    for (const args of [["deliveryStatus", messageId], ["status", "busy"], ["doctor"]]) {
      const run = await world.pipe(args, { env: envOf("SEATD_ASCII=1") });
      expect([...run.out].every((ch) => (ch.codePointAt(0) ?? 0) < FIRST_NON_ASCII)).toBe(true);
    }
  });
});
