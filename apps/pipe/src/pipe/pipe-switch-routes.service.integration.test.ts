import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { hostDeps } from "./_pipe-host.ts";
import { CALLER_ENV, inScene, PROGRAM, PROGRAM_ARGS, SCOPE, until, WRAPPER } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { EXIT_REPORT_MS } from "./pipe-exit-report.service.ts";
import { CONTROL_PREFIXES } from "./pipe-model-switch.policy.ts";
import { type ControlDecision, createRelay } from "./pipe-relay.service.ts";
import { runPipe } from "./pipe-run.service.ts";
import { ROUTE_WAIT_MS } from "./pipe-switch-routes.service.ts";
import { type PipeTimer, SYSTEM_TIMER } from "./pipe-timer.service.ts";
import { PEER_SOCKET_ON } from "./pipe-translator-args.policy.ts";

const SESSION_ID = "cfb182dd-0000-4000-8000-000000000001";
const TRANSLATOR_MODEL = "claude-antigravity--gem-4-neon";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const AFTER = '{"type":"user","message":{"role":"user","content":"still here"}}';
const THIRD_LAUNCH = 3;
const REQUEST_ID = "request_id";
const SECOND_LAUNCH = 2;
const BRISK_WAIT_MS = 50;

test("an open AGY seat follows a changed GPT route and can opt back in without a relaunch", async () => {
  const args = [...PROGRAM_ARGS, "--model", TRANSLATOR_MODEL, `--resume=${SESSION_ID}`];
  const agy = {
    prefix: "claude-antigravity--",
    translator: TRANSLATOR,
    translatorArgs: ["--agy"],
    standInFlag: "--stands-in-for",
  };
  const codex = { ...agy, prefix: "claude-oai--", translatorArgs: ["--codex"] };
  const routes = { current: [agy, codex] };
  const model = "claude-oai--6.3-astra";
  const select = JSON.stringify({
    type: "control_request",
    [REQUEST_ID]: "r2",
    request: { subtype: "set_model", model },
  });
  const pipeSpawn = switchPlan(PROGRAM, args, { modelSwitches: routes.current });
  await inScene({ pipeSpawn, routes }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), deps);
    await until(() => daemon.reports().length === 1, "started on AGY");
    expect(host.started[0]?.argv).toContain("--agy");
    routes.current = [];
    host.send(`${select}\n${AFTER}\n`);
    await until(() => host.started[1]?.read?.join("").includes(AFTER) === true, "message on Claude");
    expect(host.started[1]?.argv).toEqual([
      ...WRAPPER,
      PROGRAM,
      ...PROGRAM_ARGS,
      "--model",
      model,
      `--resume=${SESSION_ID}`,
    ]);
    routes.current = [agy, codex];
    host.send(`${select.replace("r2", () => "r4")}\n`);
    await until(() => host.started.length === THIRD_LAUNCH, "explicit Codex selection");
    expect(host.started[2]?.argv).toContain("--codex");
    expect(host.started[2]?.argv).toContain(PEER_SOCKET_ON);
    host.started[2]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a standalone pipe with no routes at launch reads a newly enabled translator", async () => {
  const map = Bun.file(`/tmp/seatd-switch-${crypto.randomUUID()}.json`);
  const row = { family: "antigravity", harness: "antigravity", enabled: false };
  const { host, deps } = hostDeps(CALLER_ENV);
  wireHost(host);
  await Bun.write(map, JSON.stringify({ version: 1, families: [row] }));
  try {
    const running = runPipe(
      ["--harness-map", map.name ?? "", "--", PROGRAM, ...PROGRAM_ARGS, `--resume=${SESSION_ID}`],
      deps,
    );
    await until(() => host.started.length === 1, "plain launch");
    await Bun.write(map, JSON.stringify({ version: 1, families: [{ ...row, enabled: true }] }));
    const select = JSON.stringify({
      type: "control_request",
      [REQUEST_ID]: "enable",
      request: { subtype: "set_model", model: TRANSLATOR_MODEL },
    });
    host.send(`${INITIALIZE}\n${select}\n${AFTER}\n`);
    await until(() => host.started[1]?.read?.join("").includes(AFTER) === true, "AGY received message");
    expect(host.started[1]?.argv).toContain("--agy");
    host.started[1]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  } finally {
    host.close();
    await map.delete();
  }
});

/** The host's clock, on which waiting for seatd's routes takes a moment. */
const BRISK_TIMER: PipeTimer = {
  ...SYSTEM_TIMER,
  after: (milliseconds: number, fire: () => void): (() => void) => {
    if (milliseconds === ROUTE_WAIT_MS) {
      return SYSTEM_TIMER.after(BRISK_WAIT_MS, fire);
    }
    return SYSTEM_TIMER.after(milliseconds, fire);
  },
};

test("a model is changed on the last plan when seatd is gone, silent or unreadable", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS);
  for (const [seatd, current] of [
    ["gone", []],
    ["silent", "never"],
    ["unreadable", [{}]],
  ] as const) {
    const routes: { current: JsonObject[] | "never" } = { current: "never" };
    if (current !== "never") {
      routes.current = [...current];
    }
    await inScene({ pipeSpawn, routes }, async ({ daemon, host, deps, lines }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
      const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), {
        ...desktop.deps,
        timer: BRISK_TIMER,
        // The exit of a seat whose seatd is gone is reported for as long as this lasts.
        sleep: (milliseconds: number): Promise<void> => {
          if (milliseconds === EXIT_REPORT_MS) {
            return Bun.sleep(BRISK_WAIT_MS);
          }
          return desktop.deps.sleep(milliseconds);
        },
      });
      await until(() => daemon.reports().length === 1, `started on Claude, seatd ${seatd}`);
      if (seatd === "gone") {
        daemon.end();
      }
      host.send(`${INITIALIZE}\n${SET_TRANSLATOR}\n${AFTER}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, `the switch, seatd ${seatd}`);
      await acceptSwitch(host.started[1], "r1");
      await until(
        () => host.started[1]?.read?.join("").includes(AFTER) === true,
        `message on the translator, seatd ${seatd}`,
      );
      expect(host.started[1]?.argv, seatd).toContain("--agy");
      expect(desktop.seen().join("\n"), seatd).not.toContain("not changed");
      expect(lines.join("\n"), seatd).toContain("keeping the last plan");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running, seatd).toBe(0);
    });
  }
});

test("a model selected while seatd restarts is routed by the seatd that comes back", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS);
  const moved = {
    prefix: "claude-antigravity--",
    translator: TRANSLATOR,
    translatorArgs: ["--moved"],
    standInFlag: "--stands-in-for",
  };
  await inScene({ pipeSpawn, routes: { current: [] } }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    host.send(`${INITIALIZE}\n`);
    await until(() => daemon.reports().length === 1, "started on Claude");
    daemon.restart({ pipeSpawn, routes: { current: [moved] } });
    host.send(`${SET_TRANSLATOR}\n${AFTER}\n`);
    await until(() => host.started[1]?.read?.join("").includes(AFTER) === true, "message on the translator");
    expect(host.started[1]?.argv).toContain("--moved");
    host.started[1]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("an ordinary seat with a capable daemon still forwards incomplete lines immediately", async () => {
  await inScene({ routes: { current: [] } }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PROGRAM_ARGS), deps);
    const bytes = '{"hello":1}';
    host.send(bytes);
    await until(() => host.started[0]?.read?.join("") === bytes, "bytes delivered before newline");
    expect(daemon.sent("pipeModelSwitches")).toEqual([]);
    host.started[0]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a route result arriving after relay closure cannot answer an unwritten switch again", async () => {
  const queried = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<() => ControlDecision>();
  const answers: string[] = [];
  const relay = createRelay(
    { write: () => undefined, end: () => undefined },
    {
      controlPrefixes: CONTROL_PREFIXES,
      onControlLine: () => {
        queried.resolve();
        return pending.promise;
      },
      onHeldUnwritten: () => {
        answers.push("unwritten");
      },
    },
  );
  const pumping = relay.pump(
    new ReadableStream<Uint8Array>({
      start(controller: ReadableStreamDefaultController<Uint8Array>): void {
        controller.enqueue(new TextEncoder().encode(`${INITIALIZE}\n${SET_TRANSLATOR}\n`));
        controller.close();
      },
    }),
  );
  await queried.promise;
  relay.stop();
  pending.resolve(() => {
    answers.push("refused");
    return "consume";
  });
  await pumping;
  expect(answers).toEqual(["unwritten"]);
});

test("rollback to a removed custom `agy` translator still advertises a new cancellation scope", async () => {
  const args = [...PROGRAM_ARGS, "--model", TRANSLATOR_MODEL, `--resume=${SESSION_ID}`];
  const custom = {
    prefix: "claude-antigravity--",
    translator: "/custom/translator",
    translatorArgs: ["--agy"],
    standInFlag: "--stands-in-for",
  };
  const pipeSpawn = switchPlan(PROGRAM, args, { modelSwitches: [custom] });
  await inScene({ pipeSpawn, routes: { current: [] }, pipeInput: [] }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.onStart((child, index) => {
      if (index === 1) {
        child.end({ code: 1, signal: undefined });
        return;
      }
      child.moveTo(SCOPE);
    });
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), deps);
    host.send(`${INITIALIZE}\n`);
    await until(() => daemon.sent("pipeInput").length === 1, "initial scope");
    const before = daemon.sent("pipeInput")[0]?.cancelScope;
    expect(typeof before).toBe("string");
    host.send(`${SET_TRANSLATOR}\n${AFTER}\n`);
    await until(() => host.started[2]?.read?.join("").includes(AFTER) === true, "rollback");
    expect(host.started[2]?.argv).toContain(custom.translator);
    daemon.offer({ ok: true, result: {} });
    await until(() => daemon.sent("pipeInput").length === 2, "rollback scope");
    const after = daemon.sent("pipeInput")[1]?.cancelScope;
    expect(typeof after).toBe("string");
    expect(after).not.toBe(before);
    host.started[2]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
