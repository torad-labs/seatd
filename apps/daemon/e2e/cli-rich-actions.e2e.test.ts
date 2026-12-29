import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { envOf } from "../../cli/src/style/_env-of.ts";
import { hasEscape, hasSgr, linesOf, type RichRun, type RichWorld, richWorld } from "./_rich-cli.ts";

/*
 * The commands that act on seats, as a person reads them: one line with a check mark, or a cross for a refusal,
 * naming what was acted on, the reply's facts as aligned fields under it, a spinner while a wait runs on a
 * terminal, and --json and the exit codes as they were, against a private daemon (`_rich-cli.ts`).
 */

const TEST_TIMEOUT_MS = 90_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0, unknown: 3, refused: 4, undelivered: 5 } as const;
const ESC = "\u001b";
/** How the spinner draws each frame over its line, and clears it. */
const OVER_LINE = `\r${ESC}[2K`;
const SPINNER_FRAME = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \d+\.\d+s waiting for the verdict: (?:queued|actuating|actuated)/u;
/** A field under an action's line: its label, two spaces or more, and where its value begins. */
const FIELD = /^ {2}(?<label>[a-z][a-z ]*?) {2,}(?=\S)/u;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u;

let world: RichWorld;

beforeAll(async () => {
  world = await richWorld();
  await world.spawnSh("keys", "trap '' INT; exec cat");
});

afterAll(async () => {
  await world.close();
});

/** The lines of what the run printed, plain. */
function plainLines(text: string): string[] {
  return linesOf(Bun.stripANSI(text)).map((line) => line.trimEnd());
}

/** The fields under the first line, by label, with the column each value begins at. */
function fieldsOf(run: RichRun): Map<string, { readonly value: string; readonly at: number }> {
  const fields = new Map<string, { readonly value: string; readonly at: number }>();
  for (const line of plainLines(run.out).slice(1)) {
    const match = FIELD.exec(line);
    if (match?.groups?.label !== undefined) {
      fields.set(match.groups.label, { value: line.slice(match[0].length), at: match[0].length });
    }
  }
  return fields;
}

/** The first line the run printed on standard output, plain. */
function headOf(run: RichRun): string {
  return plainLines(run.out)[0] ?? "";
}

async function declare(seat: string, provider = "sh"): Promise<void> {
  const args = [
    "declare",
    seat,
    "--provider",
    provider,
    "--work-dir",
    world.work,
    "--json",
    "--",
    "-c",
    "exec cat",
  ];
  const run = await world.pipe(args);
  if (run.code !== EXIT.ok) {
    throw new Error(`declare ${seat} failed (${run.code}): ${run.err}`);
  }
}

async function pidOf(seat: string): Promise<string> {
  const status = await world.json(["status", seat]);
  return String(JSON.parse(JSON.stringify(status.process)).pid);
}

describe("lifecycle commands say what they did to which seat", () => {
  test("declare through undeclare names the seat, with the live pid and wake aligned under start", async () => {
    const args = ["declare", "life", "--provider", "sh", "--work-dir", world.work, "--", "-c", "exec cat"];
    const declared = await world.pipe(args);
    expect(declared.code).toBe(EXIT.ok);
    expect(headOf(declared)).toBe("✓ declared life (new)");
    const started = await world.pipe(["start", "life"]);
    expect(started.code).toBe(EXIT.ok);
    expect(headOf(started)).toBe("✓ started life");
    const fields = fieldsOf(started);
    const pid = await pidOf("life");
    expect(fields.get("pid")?.value).toBe(pid);
    expect(fields.get("wake")?.value).toBe("not sent");
    expect(fields.get("pid")?.at).toBe(fields.get("wake")?.at);

    const resumed = await world.pipe(["resume", "life"]);
    expect(resumed.code).toBe(EXIT.refused);
    expect(resumed.out).toBe("");
    expect(plainLines(resumed.err)[0]).toStartWith("✗ seatd resume life: ");
    expect(await pidOf("life")).toBe(pid);

    expect(headOf(await world.pipe(["stop", "life"]))).toBe("✓ stopped life");
    const undeclared = await world.pipe(["undeclare", "life"]);
    expect(undeclared.code).toBe(EXIT.ok);
    expect(headOf(undeclared)).toBe("✓ undeclared life");
  });

  test("recover prints one table of every seat it acted on, the failed one crossed, and still exits 4", async () => {
    await declare("fine");
    await declare("broken", "no-such-program-anywhere");
    const run = await world.pipe(["recover"]);
    expect(run.code).toBe(EXIT.refused);
    const lines = plainLines(run.out);
    expect(lines[0]).toStartWith("✗ recovered 1 of 2 declared seats, 1 failed");
    const fine = lines.find((line) => line.includes(" fine ")) ?? "";
    const broken = lines.find((line) => line.includes(" broken ")) ?? "";
    expect(fine).toBe(`  ✓  fine    recovered  pid ${await pidOf("fine")} · wake not sent`);
    expect(broken).toStartWith("  ✗  broken  failed     ");
    expect(hasEscape(run.out + run.err)).toBe(false);
    expect(run.out + run.err).not.toContain("\r");
    const wire = await world.pipe(["recover", "--json"]);
    expect(wire.code).toBe(EXIT.refused);
    const reply = JSON.parse(wire.out);
    expect(Object.keys(reply.result)).toEqual(["recovered", "failed"]);
    expect(reply).toEqual({
      ok: true,
      command: "recover",
      result: { recovered: [], failed: [{ seat: "broken", reason: expect.any(String) }] },
    });
    expect(broken).toContain(reply.result.failed[0].reason);
    await world.json(["stop", "fine"]);
    await world.json(["undeclare", "fine"]);
    await world.json(["undeclare", "broken"]);
  });
});

describe("terminal tools say what they did", () => {
  test("spawn and respawn name the seat with its pid, logOutput with the log's path", async () => {
    const spawn = JSON.stringify({
      seat: "tool",
      provider: "sh",
      workDir: world.work,
      extraArgs: ["-c", "exec cat"],
    });
    const spawned = await world.pipe(["spawn"], { input: spawn });
    expect(headOf(spawned)).toBe("✓ spawned tool");
    expect(fieldsOf(spawned).get("pid")?.value).toBe(await pidOf("tool"));
    const respawn = JSON.stringify({ seat: "tool", argv: ["sh", "-c", "exec cat"], workDir: world.work });
    const respawned = await world.pipe(["respawn"], { input: respawn });
    expect(headOf(respawned)).toBe("✓ respawned tool");
    expect(fieldsOf(respawned).get("pid")?.value).toBe(await pidOf("tool"));
    const path = `${world.dir}/tool.log`;
    const logged = await world.pipe(["logOutput"], { input: JSON.stringify({ seat: "tool", path }) });
    expect(headOf(logged)).toBe("✓ logging the output of tool");
    expect(fieldsOf(logged).get("path")?.value).toBe(path);
  });

  test("an early signal reports zero waiters and the next wait reports success", async () => {
    const signaled = await world.pipe(["signalChannel"], { input: JSON.stringify({ channel: "go" }) });
    expect(headOf(signaled)).toBe("✓ signaled go");
    expect(fieldsOf(signaled).get("woken")?.value).toBe("0");
    const waited = await world.pipe(["waitFor"], { input: JSON.stringify({ channel: "go", timeoutMs: 0 }) });
    expect(headOf(waited)).toBe("✓ waited on go");
    expect(fieldsOf(waited).get("signaled")?.value).toBe("yes");
  });
});

describe("keys and messages say what they did", () => {
  test("sendMessage aligns the id and state of the same receipt it returns under --json", async () => {
    const args = ["sendMessage", "keys", "--idempotency-key", "receipt", "hello there"];
    const run = await world.pipe(args);
    expect(run.code).toBe(EXIT.ok);
    expect(headOf(run)).toBe("✓ accepted a message for keys; not delivered yet");
    const fields = fieldsOf(run);
    expect(fields.get("message")?.value).toMatch(UUID);
    expect(fields.get("state")?.value).toBe("queued");
    expect(fields.get("message")?.at).toBe(fields.get("state")?.at);
    const sent = await world.pty(["--json", "--color", "always", ...args]);
    expect(sent.code).toBe(EXIT.ok);
    expect(hasEscape(sent.out)).toBe(false);
    const { result } = JSON.parse(sent.out);
    expect(Object.keys(result)).toEqual(["messageId", "state"]);
    expect(result.messageId).toBe(fields.get("message")?.value);
  });

  test("the same key is named on a Unicode or ASCII action line and in unstyled JSON", async () => {
    const args = ["sendKey", "keys", "Enter"];
    const human = await world.pipe(args);
    expect(human.out).toBe("✓ sent Enter to keys\n");
    const ascii = await world.pipe(args, { env: envOf("SEATD_ASCII=1") });
    expect(ascii.out).toBe("+ sent Enter to keys\n");
    const key = await world.pty([...args, "--json", "--color", "always"]);
    expect([human.code, ascii.code, key.code]).toEqual([EXIT.ok, EXIT.ok, EXIT.ok]);
    expect(key.out).toBe('{"ok":true,"command":"sendKey","result":{"seat":"keys","key":"Enter"}}\n');
  });

  test("a key for a seat that does not exist is a cross naming it, exit 3", async () => {
    const run = await world.pipe(["sendKey", "nobody", "Enter"]);
    expect(run.code).toBe(EXIT.unknown);
    expect(plainLines(run.err)[0]).toStartWith("✗ seatd sendKey nobody: unknown seat");
  });

  test("sessionInspect names the seat it inspected and where its session stands", async () => {
    const run = await world.pipe(["sessionInspect", "keys"]);
    expect(run.code).toBe(EXIT.ok);
    expect(headOf(run)).toBe("✓ inspected the session of keys");
    expect(fieldsOf(run).get("state")?.value).toBe(
      String((await world.json(["sessionInspect", "keys"])).state),
    );
  });
});

describe("a wait shows a spinner on a terminal, and nothing in a pipe", () => {
  test("sendMessage --wait turns a spinner with the elapsed time and the state, and clears it before the verdict", async () => {
    const run = await world.pty(["sendMessage", "keys", "--wait", "never confirmed"], {
      isErrOnTerminal: true,
    });
    expect(run.code).toBe(EXIT.undelivered);
    const frames = run.raw.split(OVER_LINE);
    expect(frames.some((frame) => SPINNER_FRAME.test(frame))).toBe(true);
    const after = Bun.stripANSI(frames.at(-1) ?? "");
    expect(after).not.toMatch(SPINNER_FRAME);
    expect(after.trimStart()).toStartWith("✗ seatd sendMessage keys: ");
  });
});

describe("subscribe and screenState are colored on a terminal and as they were in a pipe", () => {
  test("subscribe colors each event by its kind on a terminal, and prints today's lines in a pipe", async () => {
    const ready = Promise.withResolvers<void>();
    let sentEof = false;
    const event = `${ESC}[36moutput${ESC}[0m keys`;
    const args = ["subscribe", "keys", "--until-stdin-closes"];
    const termed = world.pty(args, {
      onData(output: string, terminal: Bun.Terminal): void {
        if (output.includes("subscribed to keys")) {
          ready.resolve();
        }
        if (!sentEof && output.includes(event)) {
          sentEof = true;
          // EOF releases the subscriber once the event has actually reached the terminal.
          terminal.write("\u0004");
        }
      },
    });
    const earlyExit = await Promise.race([ready.promise, termed]);
    expect(earlyExit).toBeUndefined();
    expect((await world.pipe(["type", "keys", "--enter", "--", "ping"])).code).toBe(EXIT.ok);
    const result = await termed;
    expect(result.raw).toContain(event);
    expect(result.code).toBe(EXIT.ok);
    const piped = await world.pipe(args, { input: "" });
    expect(plainLines(piped.out)[0]).toBe("subscribed to keys");
  });

  test("screenState is a colored word with its evidence on a terminal, the word alone in a pipe", async () => {
    const { state } = await world.json(["screenState", "--seat", "keys"]);
    const termed = await world.pty(["screenState", "--seat", "keys"]);
    expect(hasSgr(termed.raw)).toBe(true);
    expect(plainLines(termed.out)[0]).toBe(`${String(state)} · from the screen of keys`);
    expect((await world.pipe(["screenState", "--seat", "keys"])).out).toBe(`${String(state)}\n`);
    const wire = `{"ok":true,"command":"screenState","result":{"state":"${String(state)}"}}\n`;
    expect((await world.pty(["screenState", "--seat", "keys", "--json", "--color", "always"])).out).toBe(
      wire,
    );
  });
});
