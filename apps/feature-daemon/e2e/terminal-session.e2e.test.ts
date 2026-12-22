import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, launchKey, type Ready, ready, settle } from "./_managed-pipe.ts";
import { bootPlainDaemon, type PlainPlace, plainPlace, removePlace } from "./_plain-daemon.ts";

// A managed session whose program runs in a terminal: a real daemon, launcher and bridge, and a program that draws an
// input box and keeps a transcript as a coding program does.

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PROGRAM = Bun.fileURLToPath(new URL("_terminal-program.ts", import.meta.url));
const SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
const TERMINAL = "writer-tty";
const POLL_MS = 50;
const THIRD = 3;
const FOURTH = 4;
/** Three facts for the first input, and the third for the next. */
const SHORT_FATE = 6;
/** The test waits for several turns, each read from a transcript that is looked at twice a second. */
const TEST_MS = 60_000;

const PROFILE = {
  pipeAdapter: "terminal",
  provider: "scribe",
  executable: "scribe",
  inputBox: { rule: "─", prompt: "❯", indent: 2, placeholder: { source: "^$", flags: "u" } },
  terminalTurn: { ended: [{ match: { type: "system", subtype: "turn_duration" } }] },
};

interface Fact {
  readonly kind: string;
  readonly fact?: string;
  readonly event?: string;
  readonly pid?: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Puts the program on the place as `scribe`, and the profile that describes it in the daemon's root. */
async function install(place: PlainPlace): Promise<string> {
  const path = `${place.home}/scribe`;
  const sessions = `${place.home}/sessions`;
  await Bun.$`mkdir -p ${sessions}`.quiet();
  await Bun.write(path, `#!/bin/sh\nexec '${process.execPath}' '${PROGRAM}' '${sessions}'\n`);
  await Bun.$`chmod 755 ${path}`.quiet();
  const transcripts = { format: "sessionFiles", path: `${sessions}/{session}.jsonl` };
  await Bun.write(`${place.root}/harness-profiles.json`, JSON.stringify([{ ...PROFILE, transcripts }]));
  return path;
}

class TerminalSession {
  readonly #host: SeatdClient;
  readonly #row: Ready;

  constructor(host: SeatdClient, row: Ready) {
    this.#host = host;
    this.#row = row;
  }

  async say(id: string, text: string): Promise<void> {
    const { episode, source, child, generation, seat } = this.#row;
    const fence = { source, expectedChild: child, expectedGeneration: generation };
    const action = {
      ...fence,
      id,
      sender: seat,
      class: "ordinary",
      kind: "input",
      payload: { text },
    } as const;
    unwrap(await managed(this.#host, { op: "action", launchKey, episode, action }));
  }

  async type(bytes: string): Promise<void> {
    unwrap(await this.#host.write({ seat: TERMINAL, bytes }));
  }

  async frames(): Promise<readonly Fact[]> {
    const text = await Bun.file(`${this.#row.directory}/journal.ndjson`).text();
    return text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line): Fact => JSON.parse(line));
  }

  async facts(name: string): Promise<readonly Fact["payload"][]> {
    return (await this.frames())
      .filter(({ kind, fact }) => kind === "fact" && fact === name)
      .map(({ payload }) => payload);
  }

  /** Waits for the `count`th fact of a kind, and gives it. */
  async fact(name: string, count: number): Promise<Fact["payload"] | undefined> {
    const until = Date.now() + DEADLINE;
    let seen = await this.facts(name);
    while (seen.length < count && Date.now() < until) {
      await Bun.sleep(POLL_MS);
      seen = await this.facts(name);
    }
    return seen[count - 1];
  }

  async screenShows(text: string): Promise<boolean> {
    const until = Date.now() + DEADLINE;
    while (Date.now() < until) {
      const screen = unwrap(await this.#host.readScreen(TERMINAL));
      if ("frame" in screen && screen.frame.includes(text)) {
        return true;
      }
      await Bun.sleep(POLL_MS);
    }
    return false;
  }
}

async function launched(adapter = "terminal"): Promise<{ readonly host: SeatdClient; readonly row: Ready }> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  const program = await install(place);
  const daemon = await bootPlainDaemon(place, SETTINGS);
  cleanups.add(() => daemon.close());
  const { host } = daemon;
  const template = {
    id: "scribe",
    workspace: "shared",
    cwd: place.home,
    argv: [program],
    adapter,
  } as const;
  unwrap(await managed(host, { op: "launch", launchKey, session: "run-a:writer", seat: "writer", template }));
  return { host, row: await ready(host) };
}

test(
  "a session ends by itself once a person quits the program in its terminal",
  async () => {
    const { host, row } = await launched();
    const session = new TerminalSession(host, row);
    await session.say("first", "hello there");
    expect(await session.fact("turnEnded", 1)).toMatchObject({ opener: "first", reply: "echo: hello there" });
    // Too short for a transcript to tell it from others, so nothing is claimed of it, nor is it waited for.
    await session.say("short", "yes");
    expect(await session.fact("input", SHORT_FATE)).toEqual({ input: "short", status: "uncertain" });
    await session.type("\u0004");
    const until = Date.now() + DEADLINE;
    let isRunning = true;
    while (isRunning && Date.now() < until) {
      await Bun.sleep(POLL_MS);
      isRunning = unwrap(await host.list()).seats.some(({ hasExited }) => hasExited !== true);
    }
    expect(isRunning).toBe(false);
  },
  TEST_MS,
);

test(
  "a session in a terminal reports its turns, a person can take it over, and its terminal ends with it",
  async () => {
    const { host, row } = await launched();
    const session = new TerminalSession(host, row);

    // Said before the program has drawn anything to type into.
    await session.say("first", "hello there");
    expect(await session.fact("turnEnded", 1)).toMatchObject({
      opener: "first",
      contributors: [],
      status: "succeeded",
      reply: "echo: hello there",
    });

    await session.say("second", "hold this turn");
    expect(await session.fact("turnOpened", 2)).toMatchObject({ opener: "second" });
    await session.type("and end with plum");
    await session.type("\r");
    expect(await session.fact("turnEnded", 2)).toMatchObject({
      opener: "second",
      contributors: ["person:1:1"],
      reply: "held for: and end with plum",
    });

    // While a question covers the box, an input waits for the person to answer it.
    await session.say("third", "ask me something");
    expect(await session.fact("turnEnded", THIRD)).toMatchObject({ opener: "third" });
    await session.say("fourth", "carry on");
    expect(await session.screenShows("Pick one")).toBe(true);
    expect(await session.facts("turnOpened")).toHaveLength(THIRD);
    await session.type("1");
    expect(await session.fact("turnEnded", FOURTH)).toMatchObject({
      opener: "fourth",
      reply: "echo: carry on",
    });

    await settle(host, row.episode);
    expect(unwrap(await host.list()).seats.map(({ seat }) => seat)).toEqual([]);
  },
  TEST_MS,
);

test(
  "a terminal its program's profile chose ends with its session, though the bridge between them died",
  async () => {
    const { host, row } = await launched("profile");
    const session = new TerminalSession(host, row);
    await session.say("first", "hello there");
    expect(await session.fact("turnEnded", 1)).toMatchObject({ opener: "first", status: "succeeded" });
    const bridge = (await session.frames()).find(
      ({ kind, event }) => kind === "process" && event === "started",
    );
    process.kill(bridge?.pid ?? 0, "SIGKILL");
    // Nobody has asked for the session to end yet.
    const until = Date.now() + DEADLINE;
    let isRunning = true;
    while (isRunning && Date.now() < until) {
      await Bun.sleep(POLL_MS);
      isRunning = unwrap(await host.list()).seats.some(({ hasExited }) => hasExited !== true);
    }
    expect(isRunning).toBe(false);
    await settle(host, row.episode);
    expect(unwrap(await host.list()).seats.map(({ seat }) => seat)).toEqual([]);
  },
  TEST_MS,
);
