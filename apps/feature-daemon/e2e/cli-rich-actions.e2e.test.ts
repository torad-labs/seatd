import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import {
  envOf,
  hasEscape,
  hasSgr,
  linesOf,
  type RichRun,
  type RichWorld,
  richWorld,
  stripEscapes,
} from "./_rich-cli.ts";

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
const CHANNEL_WAIT_MS = 700;
const SUBSCRIBE_SETTLE_MS = 900;
const SUBSCRIBE_SPAN_MS = 2500;
const FIRST_NON_ASCII = 0x80;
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
  return linesOf(stripEscapes(text)).map((line) => line.trimEnd());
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
  test("declare and undeclare each end with a check line naming the seat", async () => {
    const args = ["declare", "life", "--provider", "sh", "--work-dir", world.work, "--", "-c", "exec cat"];
    expect(headOf(await world.pipe(args))).toBe("✓ declared life (new)");
    expect(headOf(await world.pipe(["undeclare", "life"]))).toBe("✓ undeclared life");
  });

  test("start names the seat with its pid and wake as aligned fields, and stop says it stopped it", async () => {
    await declare("life");
    const started = await world.pipe(["start", "life"]);
    expect(started.code).toBe(EXIT.ok);
    expect(headOf(started)).toBe("✓ started life");
    const fields = fieldsOf(started);
    expect(fields.get("pid")?.value).toBe(await pidOf("life"));
    expect(fields.get("wake")?.value).toBe("not sent");
    expect(fields.get("pid")?.at).toBe(fields.get("wake")?.at);
    expect(headOf(await world.pipe(["stop", "life"]))).toBe("✓ stopped life");
    await world.json(["undeclare", "life"]);
  });

  test("a refused resume is a cross on standard error naming the seat, with the exit code it always had", async () => {
    await declare("busy");
    await world.json(["start", "busy"]);
    const run = await world.pipe(["resume", "busy"]);
    expect(run.code).toBe(EXIT.refused);
    expect(run.out).toBe("");
    expect(plainLines(run.err)[0]).toStartWith("✗ seatd resume busy: ");
    await world.json(["stop", "busy"]);
    await world.json(["undeclare", "busy"]);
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
    expect(fine).toStartWith("  ✓  fine    recovered  pid ");
    expect(broken).toStartWith("  ✗  broken  failed     ");
    expect(hasEscape(run.out + run.err)).toBe(false);
    const wire = await world.pipe(["recover", "--json"]);
    expect(wire.code).toBe(EXIT.refused);
    expect(Object.keys(JSON.parse(wire.out).result)).toEqual(["recovered", "failed"]);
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

  test("waitFor says whether its channel was signaled, and signalChannel how many waits it woke", async () => {
    const waiting = world.pipe(["waitFor"], { input: JSON.stringify({ channel: "go", timeoutMs: 8000 }) });
    await Bun.sleep(CHANNEL_WAIT_MS);
    const signaled = await world.pipe(["signalChannel"], { input: JSON.stringify({ channel: "go" }) });
    expect(headOf(signaled)).toBe("✓ signaled go");
    expect(fieldsOf(signaled).get("woken")?.value).toBe("1");
    const waited = await waiting;
    expect(headOf(waited)).toBe("✓ waited on go");
    expect(fieldsOf(waited).get("signaled")?.value).toBe("yes");
  });
});

describe("keys and messages say what they did", () => {
  test("sendMessage says the message is accepted and not delivered yet, then its id and state as aligned fields", async () => {
    const run = await world.pipe(["sendMessage", "keys", "hello there"]);
    expect(run.code).toBe(EXIT.ok);
    expect(headOf(run)).toBe("✓ accepted a message for keys; not delivered yet");
    const fields = fieldsOf(run);
    expect(fields.get("message")?.value).toMatch(UUID);
    expect(fields.get("state")?.value).toBe("queued");
    expect(fields.get("message")?.at).toBe(fields.get("state")?.at);
  });

  test("sendKey, sendKeys, type and interrupt each say what they typed into the seat", async () => {
    expect(headOf(await world.pipe(["sendKey", "keys", "Enter"]))).toBe("✓ sent Enter to keys");
    expect(headOf(await world.pipe(["sendKeys", "keys", "a", "b"]))).toBe("✓ sent a b to keys");
    expect(headOf(await world.pipe(["type", "keys", "--", "four"]))).toBe("✓ typed 4 characters into keys");
    expect(headOf(await world.pipe(["interrupt", "keys"]))).toBe("✓ interrupted keys with C-c");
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
    const after = stripEscapes(frames.at(-1) ?? "");
    expect(after).not.toMatch(SPINNER_FRAME);
    expect(after.trimStart()).toStartWith("✗ seatd sendMessage keys: ");
  });

  test("in a pipe neither sendMessage --wait nor recover draws one", async () => {
    const sent = await world.pipe(["sendMessage", "keys", "--wait", "in a pipe"]);
    expect(sent.code).toBe(EXIT.undelivered);
    for (const run of [sent, await world.pipe(["recover"])]) {
      expect(run.out + run.err).not.toContain("\r");
      expect(hasEscape(run.out + run.err)).toBe(false);
    }
  });
});

describe("subscribe and screenState are colored on a terminal and as they were in a pipe", () => {
  test("subscribe colors each event by its kind on a terminal, and prints today's lines in a pipe", async () => {
    const termed = world.pty(["subscribe", "keys"], { timeoutMs: SUBSCRIBE_SPAN_MS });
    const piped = world.pipe(["subscribe", "keys", "--until-stdin-closes"], { input: "" });
    await Bun.sleep(SUBSCRIBE_SETTLE_MS);
    await world.pipe(["type", "keys", "--enter", "--", "ping"]);
    expect((await termed).raw).toContain(`${ESC}[36moutput${ESC}[0m keys`);
    expect(plainLines((await piped).out)[0]).toBe("subscribed to keys");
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

describe("--json and ASCII", () => {
  test("--json on a colored terminal is the wire's one line, unchanged", async () => {
    const sent = await world.pty(["sendMessage", "keys", "--json", "--color", "always", "json"]);
    expect(hasEscape(sent.out)).toBe(false);
    expect(Object.keys(JSON.parse(sent.out).result)).toEqual(["messageId", "state"]);
    const key = await world.pty(["sendKey", "keys", "Enter", "--json", "--color", "always"]);
    expect(JSON.parse(key.out)).toEqual({
      ok: true,
      command: "sendKey",
      result: { seat: "keys", key: "Enter" },
    });
  });

  test("an action line is drawn in ASCII when asked", async () => {
    const run = await world.pipe(["sendKey", "keys", "Enter"], { env: envOf("SEATD_ASCII=1") });
    expect(headOf(run)).toBe("+ sent Enter to keys");
    expect([...run.out].every((ch) => (ch.codePointAt(0) ?? 0) < FIRST_NON_ASCII)).toBe(true);
  });
});
