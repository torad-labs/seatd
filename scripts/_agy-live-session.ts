// One session of Claude Desktop's on the real `agy`, for the check that tries a change on it (`agy-live-check.ts`).

import { setInterval } from "node:timers/promises";
import { describeError } from "../apps/pipe/src/acp/acp-error.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "../apps/pipe/src/acp/acp-json.policy.ts";
import type { JsonRecord } from "../apps/pipe/src/acp/acp-json.types.ts";

const WAIT_MS = 90_000;
const CLOSE_MS = 5000;
const LOOK_EVERY_MS = 50;
const SECOND_MS = 1000;
/** What tells a session it runs inside another, which a session of Desktop's does not. */
const OUTER = ["CLAUDECODE", "SEATD_SEAT", "SEATD_SEAT_TOKEN", "TORAD_SEAT", "TORAD_SEAT_TOKEN"];

interface Piece {
  readonly at: number;
  readonly text: string;
}

interface Turn {
  readonly pieces: readonly Piece[];
  readonly result: JsonRecord;
  readonly endedAt: number;
}

async function* looks<T>(found: () => Promise<T> | T): AsyncGenerator<T> {
  for await (const _ of setInterval(LOOK_EVERY_MS)) {
    yield found();
  }
}

/** Looks again and again until there is something to see. */
async function looksUntil<T>(what: string, found: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for await (const value of looks(found)) {
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      break;
    }
  }
  throw new Error(`${what} did not come within ${WAIT_MS / SECOND_MS} s`);
}

/** One Desktop session on the real `agy`. */
class LiveSession {
  readonly folder: string;
  readonly frames: { readonly at: number; readonly frame: JsonRecord }[] = [];
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  /** What the program wrote on its error stream. */
  words = "";
  isOver = false;

  constructor(options: {
    readonly command: readonly string[];
    readonly folder: string;
    readonly args: readonly string[];
  }) {
    this.folder = options.folder;
    const env = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !OUTER.includes(name)));
    this.proc = Bun.spawn([...options.command, ...options.args], {
      cwd: options.folder,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    // A frame that cannot be read ends the session for the check, which then says why.
    const over = (error?: unknown): void => {
      if (error !== undefined) {
        this.words += describeError(error);
      }
      this.isOver = true;
    };
    void this.read().then(() => over(), over);
    void this.readWords().catch(over);
  }

  async readWords(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const bytes of this.proc.stderr) {
      this.words += decoder.decode(bytes, { stream: true });
    }
  }

  async read(): Promise<void> {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const bytes of this.proc.stdout) {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines.filter((text) => text !== "")) {
        const frame: unknown = JSON.parse(line);
        if (isJsonRecord(frame)) {
          this.frames.push({ at: Date.now(), frame });
        }
      }
    }
  }

  say(content: string): void {
    const line = { type: "user", uuid: crypto.randomUUID(), message: { role: "user", content } };
    this.proc.stdin.write(`${JSON.stringify(line)}\n`);
    this.proc.stdin.flush();
  }

  interrupt(): void {
    const line = wireObject([
      ["type", "control_request"],
      ["request_id", crypto.randomUUID()],
      ["request", { subtype: "interrupt" }],
    ]);
    this.proc.stdin.write(`${JSON.stringify(line)}\n`);
    this.proc.stdin.flush();
  }

  async until<T>(what: string, found: () => T | undefined): Promise<T> {
    return await looksUntil(what, () => {
      const value = found();
      if (value === undefined && this.isOver) {
        throw new Error(`the session ended while waiting for ${what}: ${this.words}`);
      }
      return value;
    });
  }

  piecesFrom(from: number): Piece[] {
    return this.frames.slice(from).flatMap(({ at, frame }) => {
      const text = stringField(recordField(recordField(frame, "event"), "delta"), "text");
      if (text === undefined || text === "") {
        return [];
      }
      return [{ at, text }];
    });
  }

  /** The turn that ends next after the frame `from`. */
  async turn(from: number): Promise<Turn> {
    const { at, frame } = await this.until("the turn's end", () =>
      this.frames.slice(from).find((one) => one.frame.type === "result"),
    );
    return { result: frame, endedAt: at, pieces: this.piecesFrom(from).filter((piece) => piece.at <= at) };
  }

  async ask(text: string): Promise<Turn> {
    const from = this.frames.length;
    this.say(text);
    return await this.turn(from);
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await Promise.race([this.proc.exited, Bun.sleep(CLOSE_MS)]);
    this.proc.kill();
    await this.proc.exited;
  }
}

export type { Turn };
export { LiveSession, looksUntil };
