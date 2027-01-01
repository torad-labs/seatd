// One chat's use cases, in the order a person would meet them, and what came of each (`_agy-use-cases.ts`).

import { messageOf } from "../packages/protocol/src/thrown-error.ts";
import { Desk } from "./_agy-use-case-desk.ts";

const SECOND_MS = 1000;
const SHOWN_CHARS = 400;
const LOGGED_CHARS = 4000;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/gu;

interface Outcome {
  readonly flow: string;
  readonly name: string;
  readonly hasWorked: boolean;
  /** Nothing went wrong: AGY has no such thing, and Desktop was told so. */
  readonly isLacking?: boolean;
  readonly detail: string;
  readonly seconds: number;
  /** What went over the wire during the case, for one that failed. */
  readonly log?: string;
}
interface Run {
  /** The program under test and its arguments for the real AGY. */
  readonly command: readonly string[];
  readonly folder: string;
  readonly reports: string;
  readonly model: string;
  /** The model the switch goes to. */
  readonly other: string;
  /** Words of the one case to try. Without them every case is tried. */
  readonly wanted?: string;
  readonly outcomes: Outcome[];
}

function hidden(text: string): string {
  return text.replace(EMAIL, "<email hidden>");
}

/** What a case expects, and what it says when it is not so. */
function needs(isTrue: boolean, why: string): void {
  if (!isTrue) {
    throw new Error(why);
  }
}

class Flow {
  readonly name: string;
  readonly run: Run;
  readonly folder: string;
  current: Desk | undefined;
  constructor(name: string, run: Run) {
    this.name = name;
    this.run = run;
    this.folder = `${run.folder}/${name}`;
  }

  /** The chat as Desktop has it open now. */
  get desk(): Desk {
    if (this.current === undefined) {
      throw new Error("no chat is open");
    }
    return this.current;
  }

  start(args: readonly string[] = []): Desk {
    const { command, model } = this.run;
    this.current = new Desk({
      command,
      folder: this.folder,
      args: ["--model", model, "--effort", "low", ...args],
    });
    return this.current;
  }

  /** What Desktop can ask and AGY has no place for, with the words Desktop was given. */
  lacks(name: string, detail: string): void {
    this.run.outcomes.push({ flow: this.name, name, hasWorked: false, isLacking: true, detail, seconds: 0 });
  }

  /** One use case. It is left out when another one was asked for. */
  async step(name: string, tried: () => Promise<string>): Promise<void> {
    const { wanted } = this.run;
    if (wanted === undefined || name.includes(wanted)) {
      await this.opening(name, tried);
    }
  }

  /**
   * The case every other one of its flow stands on, which is never left out. A case works when `tried` returns, and
   * what it throws says why it does not.
   */
  async opening(name: string, tried: () => Promise<string>): Promise<void> {
    const began = Date.now();
    const desk = this.current;
    const from = desk?.frames.length ?? 0;
    const words = desk?.words.length ?? 0;
    let outcome = { hasWorked: true, detail: "" };
    let log: string | undefined;
    try {
      outcome = { hasWorked: true, detail: await tried() };
    } catch (error: unknown) {
      outcome = { hasWorked: false, detail: messageOf(error) };
      log = await this.keep(name, { desk, from, words });
    }
    const seconds = Math.round((Date.now() - began) / SECOND_MS);
    const detail = hidden(outcome.detail).replaceAll("\n", " ").slice(0, SHOWN_CHARS);
    const { hasWorked } = outcome;
    this.run.outcomes.push({
      flow: this.name,
      name,
      hasWorked,
      detail,
      seconds,
      ...(log !== undefined && { log }),
    });
    let mark = "works";
    if (!hasWorked) {
      mark = "FAILS";
    }
    console.log(`${mark}  ${this.name}: ${name} (${seconds} s)  ${detail}`);
  }

  private async keep(
    name: string,
    was: { readonly desk: Desk | undefined; readonly from: number; readonly words: number },
  ): Promise<string> {
    const path = `${this.run.reports}/${this.name}-${name.replaceAll(/[^a-zA-Z0-9]+/gu, "-")}.log`;
    const desk = this.current;
    let { from, words } = was;
    if (desk !== was.desk) {
      // The case opened a chat of its own.
      from = 0;
      words = 0;
    }
    const frames = (desk?.frames ?? []).slice(from);
    const lines = frames.map(({ at, frame }) => `${at} ${JSON.stringify(frame).slice(0, LOGGED_CHARS)}`);
    await Bun.write(
      path,
      hidden([...lines, "-- the program said:", desk?.words.slice(words) ?? ""].join("\n")),
    );
    return path;
  }
}

export type { Outcome, Run };
export { Flow, needs };
