import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { startOf } from "./_process-reads.ts";
import { envOf, hasEscape, hasSgr, linesOf, type RichWorld, richWorld, stripEscapes } from "./_rich-cli.ts";

/*
 * seatInfo, seatProcessCheck, doctor, version, whoami and deliveryStatus as a person reads them, colored on a
 * terminal, the same content plain in a pipe, and --json as it was, against a private daemon (`_rich-cli.ts`).
 * status's panel is in cli-rich-inspect-status.e2e.test.ts.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0, refused: 4 } as const;
const ESC = "\u001b";
const SGR = { green: `${ESC}[32m`, bold: `${ESC}[1m` } as const;
const SETTLE_MS = 800;
const FIRST_NON_ASCII = 0x80;
/** A panel row, or a row under a heading: its label, two spaces or more, and where its value begins. */
const ROW = /^(?<lead>│ | {2})(?<label>[a-z][a-z ]*?) {2,}(?=\S)/u;
const SEAT_INFO_ROWS = ["state", "pid", "foreground", "viewers", "kept on exit", "output log"];
const LAUNCH_ROWS = ["runs", "in", "started by", "started"];
/**
 * The socket's next step: the start command where the service is installed, or that it is not, which is what a test's
 * private HOME holds on a Mac and depends on the host's user manager on Linux.
 */
const NEXT_STEP = /^ +→ (?:start the daemon|the seatd service is not installed)/u;
/** The test daemon runs with SEATD_TERMINAL_HOLDER=off, so the holder check warns and the rest pass. */
const PASSED_VERDICT = /^✓ all 8 checks passed, 1 with a warning$/u;
const RUNG = /^ {2}(?<mark>[●○▶]) (?<step>[a-z]+)/u;
const AGO = /\d+[smhd] ago/u;
const LADDER = ["queued", "actuating", "actuated", "confirmed"];

let world: RichWorld;
let messageId: string;

beforeAll(async () => {
  world = await richWorld();
  await world.spawnSh("busy", "while :; do echo tick; sleep 0.3; done");
  await world.spawnSh("inbox", "exec cat");
  await Bun.sleep(SETTLE_MS);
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
  test("seatInfo names the seat, then its state, pid, foreground, viewers, output log and launch, aligned", async () => {
    const run = await world.pipe(["seatInfo", "busy"]);
    expect(linesOf(run.out)[0]).toBe("busy");
    const labels = rowsOf(run.out).map((row) => row.label);
    expect(labels).toEqual([...SEAT_INFO_ROWS, ...LAUNCH_ROWS]);
    expect(isAligned(run.out)).toBe(true);
    expect(lineWith(run.out, "state")).toContain("live");
    expect((await world.pty(["seatInfo", "busy"])).raw).toContain(`${SGR.green}live`);
  });

  test("seatProcessCheck shows its verdict, pid and foreground as rows, and keeps its --json", async () => {
    const pid = String((await world.json(["seatInfo", "busy"])).pid);
    const args = ["seatProcessCheck", "busy", pid, startOf(Number(pid))];
    const run = await world.pipe(args);
    expect(run.code).toBe(EXIT.ok);
    expect(rowsOf(run.out).map((row) => row.label)).toEqual(["verdict", "pid", "start", "foreground"]);
    expect(isAligned(run.out)).toBe(true);
    expect(lineWith(run.out, "  pid")).toContain(pid);
    expect(Object.keys(await world.json(args))).toEqual([
      "seat",
      "pid",
      "procStart",
      "state",
      "isForeground",
    ]);
  });
});

describe("doctor is a checklist with a verdict", () => {
  test("every check passes on a running daemon, each with a check mark, and the verdict says so", async () => {
    const run = await world.pipe(["doctor"]);
    expect(run.code).toBe(EXIT.ok);
    const lines = linesOf(run.out);
    for (const check of ["socket", "token", "hello", "capabilities", "profiles", "build"]) {
      expect(lines.find((line) => line.includes(check))).toStartWith("✓ ");
    }
    expect(lines.at(-1)).toMatch(PASSED_VERDICT);
  });

  test("each failing check is a cross that says what to do next, and one verdict line counts them", async () => {
    const run = await world.pipe(["doctor", "--root", `${world.dir}/nowhere`]);
    expect(run.code).toBe(EXIT.refused);
    const lines = linesOf(run.out);
    const crossed = lines.flatMap((line, index) => {
      if (line.startsWith("✗ ")) {
        return [index];
      }
      return [];
    });
    expect(lines[crossed[0] ?? 0]).toStartWith("✗ socket");
    expect(lines[(crossed[0] ?? 0) + 1]).toMatch(NEXT_STEP);
    expect(lines.at(-1)).toBe(`✗ ${crossed.length - 1} of 8 checks failed`);
    expect(lines.filter((line) => line.includes("checks failed"))).toHaveLength(1);
  });
});

describe("version and whoami", () => {
  test("version shows this build, the daemon's protocol and how many capabilities its hello lists", async () => {
    const version = await world.json(["version"]);
    const daemon = JSON.parse(JSON.stringify(version.daemon));
    const run = await world.pipe(["version"]);
    expect(linesOf(run.out)[0]).toBe(`seatd ${String(version.version)}`);
    expect(run.out).toContain(`protocol ${daemon.protocolVersion}`);
    expect(run.out).toContain(`${daemon.capabilities.length} capabilities`);
  });

  test("version still shows the build when the daemon does not answer", async () => {
    const version = await world.json(["version"]);
    const run = await world.pipe(["version", "--root", `${world.dir}/nowhere`]);
    expect(run.code).toBe(EXIT.ok);
    expect(linesOf(run.out)[0]).toBe(`seatd ${String(version.version)}`);
    expect(run.out).toContain("unreachable");
  });

  test("whoami shows who the token names, emphasized on a terminal", async () => {
    const who = String((await world.json(["whoami"])).seat);
    expect(linesOf((await world.pipe(["whoami"])).out)[0]).toStartWith(who);
    expect((await world.pty(["whoami"])).raw).toContain(`${SGR.bold}${who}`);
  });
});

describe("deliveryStatus is a timeline", () => {
  test("the ladder in order, the state it is in marked, how long ago, and its attempts", async () => {
    const row = await world.json(["deliveryStatus", messageId]);
    const run = await world.pipe(["deliveryStatus", messageId]);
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
  });

  test("it is colored on a terminal and plain in a pipe, and its --json is the outbox row", async () => {
    expect(hasSgr((await world.pty(["deliveryStatus", messageId])).raw)).toBe(true);
    expect(hasEscape((await world.pipe(["deliveryStatus", messageId])).out)).toBe(false);
    const wire = await world.json(["deliveryStatus", messageId]);
    expect(wire.messageId).toBe(messageId);
    expect(Object.keys(wire)).toContain("enqueuedAt");
  });

  test("ASCII is drawn when asked, for the timeline, the status panel and the checklist", async () => {
    for (const args of [["deliveryStatus", messageId], ["status", "busy"], ["doctor"]]) {
      const run = await world.pipe(args, { env: envOf("SEATD_ASCII=1") });
      expect([...run.out].every((ch) => (ch.codePointAt(0) ?? 0) < FIRST_NON_ASCII)).toBe(true);
    }
  });
});
