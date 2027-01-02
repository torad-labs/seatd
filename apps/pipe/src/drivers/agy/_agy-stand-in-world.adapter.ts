import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type End, endEach, own, ownChild } from "../../acp/_acp-owned-processes.ts";
import { packagedPipe, REPOSITORY } from "../../acp/_acp-product-build.adapter.ts";
import {
  endReading,
  frameOf,
  newReading,
  type Reading,
  readLines,
  takeLine,
  until,
} from "../../acp/_acp-product-reading.ts";
import { recordField, stringField, wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { parent } from "../../adapters/host-files/_managed-launch.ts";
import { fixture, homeEnv } from "../../adapters/host-files/_native-fixture.ts";

/*
 * A chat on the built `seatd-pipe`, whose AGY is the stand-in of `_agy-stand-in.adapter.ts`. Everything between the lines
 * a caller writes and the keys AGY is typed is the product, started as it ships: the screen library is the one beside
 * the program, and the home, the runtime folder and the PATH are the test's own.
 */

const HARNESS_MAP = `${REPOSITORY}fixtures/splice-harness-map/desktop-harnesses.v1.json`;
const STAND_IN = Bun.fileURLToPath(new URL("./_agy-stand-in.adapter.ts", import.meta.url));
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const WINDOW = "desktop-1";
const RUNNABLE = 0o700;
const TICK_MS = 25;
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync }: typeof fixture = fixture;

/** A home with a profile of AGY's in it, and the two programs the pipe may find there. */
function layHome(root: string): void {
  mkdirSync(`${root}/${AGY_PROFILE}/brain`, { recursive: true });
  mkdirSync(`${root}/bin`);
  mkdirSync(`${root}/tmp`);
  writeFileSync(`${root}/bin/agy`, `#!/bin/sh\nexec "${process.execPath}" "${STAND_IN}" "$@"\n`, {
    mode: RUNNABLE,
  });
  // The pipe stands in for it, so it never runs.
  writeFileSync(`${root}/bin/claude`, "#!/bin/sh\nexit 97\n", { mode: RUNNABLE });
}

/** One process of the pipe's, read a frame at a time. */
class Chat {
  readonly root: string;
  readonly ends: End[];
  readonly reading: Reading = newReading();
  readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;

  constructor(given: {
    readonly root: string;
    readonly argv: readonly string[];
    readonly ends: End[];
    readonly env: Readonly<Record<string, string>>;
  }) {
    const { root, argv, ends, env } = given;
    this.root = root;
    this.ends = ends;
    this.child = Bun.spawn({
      cmd: [...argv],
      cwd: root,
      env: {
        ...homeEnv(root),
        ...Object.fromEntries([
          ["PATH", `${root}/bin:${SYSTEM_PATH}`],
          ["TMPDIR", `${root}/tmp`],
          [SEATD_VARIABLE.root.current, `${root}/no-daemon`],
          [SEATD_VARIABLE.managedSource.current, "test"],
          [SEATD_VARIABLE.managedAdapter.current, "agy"],
        ]),
        ...env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    ends.push(ownChild(this.child));
    const over = (): void => endReading(this.reading);
    Promise.all([
      readLines(this.child.stdout, (line: string): void => takeLine(this.reading, line)),
      readLines(this.child.stderr, (line: string): void => {
        this.reading.stderr.push(line);
      }),
    ]).then(over, over);
  }

  send(entries: Parameters<typeof wireObject>[0]): void {
    this.child.stdin.write(`${JSON.stringify(wireObject(entries))}\n`);
    this.child.stdin.flush();
  }

  /** Sends a control request, and answers what the pipe replies to it. */
  async request(request: JsonRecord): Promise<JsonRecord> {
    const id = crypto.randomUUID();
    this.send([
      ["type", "control_request"],
      ["request_id", id],
      ["request", request],
    ]);
    const frame = await frameOf(this.reading, {
      what: `an answer to ${stringField(request, "subtype")}`,
      wanted: (one: JsonRecord): boolean => recordField(one, "response")?.request_id === id,
    });
    return recordField(frame, "response") ?? {};
  }

  /** Opens the chat as Desktop does, its window attached, and answers what the pipe says of the chat. */
  async open(fields: JsonRecord = {}): Promise<JsonRecord> {
    const opened = await this.request({ subtype: "initialize", ...fields });
    await this.request(
      wireObject([
        ["subtype", "ui_attach"],
        ["client_id", WINDOW],
        ["surface", "desktop"],
        ["answers", ["ui_prompt_fill"]],
      ]),
    );
    return recordField(opened, "response") ?? {};
  }

  /** Types a message, and answers its name. */
  type(content: string): string {
    const uuid = crypto.randomUUID();
    this.send([
      ["type", "user"],
      ["uuid", uuid],
      ["message", { role: "user", content }],
    ]);
    return uuid;
  }

  async state(uuid: string, state: string): Promise<void> {
    await frameOf(this.reading, {
      what: `a message ${state}`,
      wanted: (one: JsonRecord): boolean => one.command_uuid === uuid && one.state === state,
    });
  }

  /** How the answer to a message ended. */
  async end(uuid: string): Promise<JsonRecord> {
    return await frameOf(this.reading, {
      what: "the end of an answer",
      wanted: (one: JsonRecord): boolean => one.type === "result" && one.user_message_uuid === uuid,
    });
  }

  async reply(content: string): Promise<string | undefined> {
    return stringField(await this.end(this.type(content)), "result");
  }

  /** What the pipe asks next of one kind, from frame `from` on, answered with `answer`. */
  async asked(subtype: string, from: number, answer: JsonRecord = {}): Promise<JsonRecord> {
    const frame = await frameOf(this.reading, {
      what: `a request ${subtype}`,
      from,
      wanted: (one: JsonRecord): boolean => recordField(one, "request")?.subtype === subtype,
    });
    const response = wireObject([
      ["subtype", "success"],
      ["request_id", frame.request_id],
      ["response", answer],
    ]);
    this.send([
      ["type", "control_response"],
      ["response", response],
    ]);
    return recordField(frame, "request") ?? {};
  }

  /** Waits until a file of the home holds `text`. */
  async file(name: string, text: string): Promise<void> {
    const path = `${this.root}/${name}`;
    const tick = setInterval(() => {
      for (const waiter of this.reading.waiters) {
        waiter.check();
      }
    }, TICK_MS);
    try {
      await until(this.reading, {
        what: `${name} to hold ${text}`,
        settled: (): boolean => existsSync(path) && readFileSync(path, "utf8") === text,
      });
    } finally {
      clearInterval(tick);
    }
  }

  /** Hangs up, and answers what the pipe ended with. */
  async close(): Promise<number> {
    await this.child.stdin.end();
    const code = await this.child.exited;
    endEach(this.ends);
    return code;
  }
}

/** Starts the built pipe in a home of its own, with the arguments `argvOf` gives for that home, and `env` besides. */
async function openChat(
  argvOf: (root: string) => readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<Chat> {
  const pipe = await packagedPipe();
  const root = parent();
  const ends = [own(() => rmSync(root, { recursive: true, force: true }))];
  layHome(root);
  return new Chat({ root, argv: [pipe, ...argvOf(root)], ends, env });
}

/** The arguments of a chat opened by Desktop on one of AGY's models. */
function desktopArgs(root: string): string[] {
  return [
    "--harness-map",
    HARNESS_MAP,
    "--",
    `${root}/bin/claude`,
    "--output-format=stream-json",
    "--verbose",
    "--input-format=stream-json",
    "--permission-prompt-tool=stdio",
    "--permission-mode=default",
    "--model=claude-antigravity--gem-helium",
    "--effort=low",
  ];
}

export { type Chat, desktopArgs, openChat };
