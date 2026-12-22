import { expect, test } from "bun:test";
import type { TerminalTurnReading } from "@seatd/protocol/managed-pipes";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { TableDaemon, WAITING } from "./_table-daemon.ts";
import { terminalAdapter } from "./terminal-adapter.service.ts";
import { TerminalBridge } from "./terminal-bridge.service.ts";
import type { TerminalEvent } from "./terminal-bridge.types.ts";

const OWNER = "workflow";
const SENT = /accepted|dispatched/u;
const RUNNING: TerminalTurnReading = { ...WAITING, state: "running", isOpener: true };

const AT_ONCE: PipeTimer = {
  now: () => 0,
  monotonicNow: () => 0,
  after: (_milliseconds: number, fire: () => void): (() => void) => {
    queueMicrotask(fire);
    return (): void => undefined;
  },
};

/** The bridge and the adapter that reads it, as the launcher joins them. */
class Session {
  readonly daemon = new TableDaemon();
  readonly facts: AdapterFact[] = [];
  readonly #events: TerminalEvent[] = [];
  readonly #driver = terminalAdapter(OWNER).driver;
  readonly #bridge = new TerminalBridge(this.daemon, {
    timer: AT_ONCE,
    say: (event: TerminalEvent): void => {
      this.#events.push(event);
    },
  });

  async #read(isFinal: boolean): Promise<void> {
    const chunk = this.#events
      .splice(0)
      .map((event) => `${JSON.stringify(event)}\n`)
      .join("");
    const { facts } = await this.#driver.receive({ generation: 1, chunk, isFinal });
    this.facts.push(...facts);
  }

  async start(): Promise<this> {
    await this.#driver.initialize(1);
    return this;
  }

  async input(id: string, text: string): Promise<void> {
    const action = { id, actor: OWNER, generation: 1, name: "input", payload: { text } };
    const { facts, input } = await this.#driver.act(action);
    this.facts.push(...facts);
    for (const line of input) {
      await this.#bridge.send(JSON.parse(line));
    }
    await this.#read(false);
  }

  async see(id: string, turn: Partial<TerminalTurnReading>): Promise<void> {
    this.daemon.turns.set(`m-${id}`, { ...RUNNING, ...turn });
    await this.#bridge.look();
    await this.#read(false);
  }

  async close(): Promise<void> {
    await this.#read(true);
  }

  told(): string[] {
    return this.facts.map(({ name, payload }) => {
      if (name === "input") {
        return `${String(payload.input)} ${String(payload.status)}`;
      }
      return `${name} ${String(payload.status ?? payload.opener)}`;
    });
  }

  end(): Readonly<Record<string, unknown>> | undefined {
    return this.facts.findLast(({ name }) => name === "turnEnded")?.payload;
  }

  verdict(): ReturnType<typeof verifyInterfaceConformance> {
    return verifyInterfaceConformance(this.facts, ["conversation@1"]);
  }
}

test("a turn is told when the transcript shows it, and its reply when the transcript ends it", async () => {
  const session = await new Session().start();
  await session.input("a", "go");
  await session.see("a", WAITING);
  expect(session.told()).toEqual(["a accepted", "a dispatched"]);
  await session.see("a", { reply: "partly" });
  await session.see("a", { state: "ended", reply: "done" });
  expect(session.told().slice(2)).toEqual(["turnOpened a", "a entered", "turnEnded succeeded"]);
  expect(session.end()).toMatchObject({ opener: "a", contributors: [], reply: "done" });
  expect(session.verdict()).toMatchObject({ ok: true });
});

test("what a person typed is a contributor nobody authorized, and a steer sent here is the steer", async () => {
  const session = await new Session().start();
  await session.input("a", "go");
  await session.input("b", "mind   the tests");
  await session.see("a", { others: ["my own idea"] });
  await session.see("a", { state: "ended", reply: "ok", others: ["my own idea", "mind the tests"] });
  expect(session.end()?.contributors).toEqual(["person:1:1", "b"]);
  expect(session.verdict()).toMatchObject({ ok: true });
});

test("an input that joined a person's turn is absorbed, and that turn has no opener of ours", async () => {
  const session = await new Session().start();
  await session.input("a", "go");
  await session.see("a", { state: "ended", isOpener: false, reply: "ok" });
  expect(session.told().slice(2)).toEqual(["turnOpened null", "a absorbed", "turnEnded succeeded"]);
  expect(session.verdict()).toMatchObject({ ok: true });
});

test("a refused input is dropped, and one nobody can follow is uncertain", async () => {
  const session = await new Session().start();
  session.daemon.refused.add("a");
  await session.input("a", "go");
  await session.input("b", "go");
  await session.see("b", { state: "unbound", reason: "never confirmed" });
  expect(session.told().filter((told) => !SENT.test(told))).toEqual(["a dropped", "b uncertain"]);
  expect(session.verdict()).toMatchObject({ ok: true });
});

test("an input a dialog or a draft kept out is offered until it goes in, and is dropped with its terminal", async () => {
  const session = await new Session().start();
  const unsent: Partial<TerminalTurnReading> = { state: "unbound", isUnsent: true };
  await session.input("a", "go");
  await session.see("a", unsent);
  await session.see("a#1", unsent);
  expect(session.daemon.sent).toEqual(["a", "a#1", "a#2"]);
  expect(session.told()).toEqual(["a accepted", "a dispatched"]);
  await session.see("a#2", { state: "ended", reply: "done" });
  expect(session.end()).toMatchObject({ opener: "a", reply: "done" });
  await session.input("b", "again");
  session.daemon.refused.add("b#1");
  await session.see("b", unsent);
  expect(session.told().at(-1)).toBe("b dropped");
  expect(session.verdict()).toMatchObject({ ok: true });
});

test("a terminal that ends in a turn leaves the turn incomplete, and one that closes replaces it", async () => {
  const session = await new Session().start();
  await session.input("a", "go");
  await session.see("a", { reply: "half" });
  await session.see("a", { state: "unbound" });
  expect(session.end()).toMatchObject({ status: "incomplete", reply: null });
  await session.input("b", "again");
  await session.see("b", {});
  await session.input("c", "more");
  await session.close();
  expect(session.told().slice(-2)).toEqual(["c uncertain", "turnEnded replaced"]);
  expect(session.verdict()).toMatchObject({ ok: true });
});

test("an answer lost with the daemon is asked for again", async () => {
  const session = await new Session().start();
  session.daemon.lost = 2;
  await session.input("a", "go");
  expect(session.daemon.sent).toEqual(["a", "a", "a"]);
  await session.see("a", { state: "ended", reply: "done" });
  expect(session.end()?.reply).toBe("done");
});
