import { expect, test } from "bun:test";
import { becomes } from "../../daemon/e2e/_real-daemon.ts";
import { cli, isolated, LIMIT_MS } from "./_program-session.ts";
import { providerLossService } from "./_provider-loss-service.ts";

const POLL_PAUSE_MS = 50;

interface CallEntry {
  readonly id: string;
  readonly name: string;
  readonly pid: number;
}

interface ShownRun {
  readonly cut: {
    readonly phase: string;
    readonly disposition: string;
    readonly values: { readonly askPid: number; readonly mutatePid: number };
  };
}

function programSource(serviceDir: string, mode: string, runId: string): string {
  return `
import { cap, on, program, reduce, stop } from "@seatd/program";
const pool = cap.service("cap-svc", {
  access: "shared",
  lease: "request",
  revision: "1",
  capacity: 1,
  queue: 4,
  cwd: ${JSON.stringify(serviceDir)},
  io: "jsonl",
  cmd: ${JSON.stringify([process.execPath, providerLossService, mode, serviceDir])},
  actions: {
    ask: {
      input: {},
      outcomes: {
        Granted: { pid: "number", attempt: "number" },
        Lost: { providerLost: "boolean", reason: "string" },
      },
      onProviderLost: "Lost",
      retry: { maxAttempts: 4, backoffMs: 50, retryOutcomes: ["Lost"] },
    },
    mutate: {
      input: {},
      outcomes: { Mutated: { pid: "number" } },
    },
  },
});
const svc = pool.client("svc", { use: ["ask", "mutate"], namespace: ${JSON.stringify(runId)}, snapshot: "1" });
export default program({
  name: "provider-loss-e2e",
  caps: [svc],
  limit: 12,
  timeoutMs: 60_000,
  initial: { askPid: 0, mutatePid: 0 },
  rules: [
    on({ when: "program.started", requests: [svc.actions.ask] }, () => svc.actions.ask({})),
    reduce("Granted", (_, g: { pid: number }) => ({ askPid: g.pid })),
    on({ when: "Granted", requests: [svc.actions.mutate] }, () => svc.actions.mutate({})),
    reduce("Mutated", (_, m: { pid: number }) => ({ mutatePid: m.pid })),
    on({ when: "Mutated", stops: ["success"] }, () => stop("success")),
    on({ when: "Lost", stops: ["failure"] }, () => stop("failure")),
  ],
});`;
}

async function readCalls(serviceDir: string): Promise<CallEntry[]> {
  const file = Bun.file(`${serviceDir}/calls.jsonl`);
  if (!(await file.exists())) {
    return [];
  }
  return (await file.text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line): CallEntry => JSON.parse(line));
}

function waitForPidMarker(markerPath: string, label: string): Promise<number> {
  return becomes(label, async () => {
    const file = Bun.file(markerPath);
    if (!(await file.exists())) {
      return;
    }
    const parsed = Number((await file.text()).trim());
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  });
}

test(
  "onProviderLost recovers and retries when a shared service is SIGSTOPped and SIGKILLed mid-request",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { place } = session.daemon;
    const serviceDir = `${place.home}/svc-stop-kill`;
    const runId = "provider-loss-middle";
    await Bun.write(`${serviceDir}/.keep`, "");
    await Bun.write(`${place.home}/${runId}.ts`, programSource(serviceDir, "stop-and-kill", runId));

    const running = cli(place, "run", `${runId}.ts`, "--id", runId);
    const pid1 = await waitForPidMarker(`${serviceDir}/ask-1.started`, "first ask in flight");
    process.kill(pid1, "SIGSTOP");
    await Bun.sleep(POLL_PAUSE_MS);
    process.kill(pid1, "SIGKILL");

    await running;
    const shown: ShownRun = JSON.parse(JSON.stringify(await cli(place, "show", runId)));
    expect(shown.cut.phase).toBe("closed");
    expect(shown.cut.disposition).toBe("success");
    expect(shown.cut.values.askPid).toBeGreaterThan(0);
    expect(shown.cut.values.askPid).not.toBe(pid1);
    expect(shown.cut.values.mutatePid).toBe(shown.cut.values.askPid);

    const calls = await readCalls(serviceDir);
    expect(calls.filter((entry) => entry.name === "ask").map((entry) => entry.pid)).toEqual([
      pid1,
      shown.cut.values.askPid,
    ]);
    expect(calls.filter((entry) => entry.name === "mutate")).toHaveLength(1);
    expect(await cli(place, "replay", runId)).toEqual(shown.cut);
  },
  LIMIT_MS,
);

test(
  "a committed service reply written right before process exit is preserved without retrying",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { place } = session.daemon;
    const serviceDir = `${place.home}/svc-reply-die`;
    const runId = "provider-loss-committed";
    await Bun.write(`${serviceDir}/.keep`, "");
    await Bun.write(`${place.home}/${runId}.ts`, programSource(serviceDir, "reply-then-die", runId));

    await cli(place, "run", `${runId}.ts`, "--id", runId);
    const shown: ShownRun = JSON.parse(JSON.stringify(await cli(place, "show", runId)));
    expect(shown.cut.phase).toBe("closed");
    expect(shown.cut.disposition).toBe("success");
    expect(shown.cut.values.askPid).toBeGreaterThan(0);
    expect(shown.cut.values.mutatePid).toBeGreaterThan(0);
    expect(shown.cut.values.mutatePid).not.toBe(shown.cut.values.askPid);

    const calls = await readCalls(serviceDir);
    expect(calls.filter((entry) => entry.name === "ask")).toHaveLength(1);
    expect(calls.filter((entry) => entry.name === "mutate")).toHaveLength(1);
    expect(await cli(place, "replay", runId)).toEqual(shown.cut);
  },
  LIMIT_MS,
);

test(
  "an unmarked service action fails closed when its provider is SIGKILLed mid-request",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { place } = session.daemon;
    const serviceDir = `${place.home}/svc-unmarked`;
    const runId = "provider-loss-unmarked";
    await Bun.write(`${serviceDir}/.keep`, "");
    await Bun.write(`${place.home}/${runId}.ts`, programSource(serviceDir, "kill-unmarked", runId));

    const running = Promise.allSettled([cli(place, "run", `${runId}.ts`, "--id", runId)]);
    const pid1 = await waitForPidMarker(`${serviceDir}/mutate.started`, "unmarked mutate in flight");
    process.kill(pid1, "SIGKILL");
    await running;

    const shown: ShownRun = JSON.parse(JSON.stringify(await cli(place, "show", runId)));
    expect(shown.cut.phase).toBe("closed");
    expect(shown.cut.disposition).toBe("invalidated");
    const calls = await readCalls(serviceDir);
    expect(calls.filter((entry) => entry.name === "ask")).toHaveLength(1);
    expect(calls.filter((entry) => entry.name === "mutate")).toHaveLength(1);
  },
  LIMIT_MS,
);
