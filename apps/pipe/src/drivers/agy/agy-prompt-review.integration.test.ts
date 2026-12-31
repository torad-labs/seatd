import { afterAll, expect, jest, test } from "bun:test";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import type { Command, Dispatch, Observation, PromptReview } from "../../stream/operation.types.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { agyRosterOf } from "./agy-roster.policy.ts";

afterAll(endOwned);

type Outcome = PromptReview | "no_hook" | "io_error";
const outcomes: readonly Outcome[] = [
  "no_hook",
  "approved",
  "review_blocked",
  "review_cancelled",
  "review_error",
  "review_invalid",
  "review_async",
  "review_missing",
  "review_disconnected",
  "io_error",
];
const input = { kind: "submit", id: "input", parts: ["Sample"] } as const;
const dir = "/fixture";

function reply(outcome: Outcome, id: string): Command {
  switch (outcome) {
    case "review_cancelled":
    case "review_error":
      return { kind: "cancel", id, error: outcome === "review_error" };
    case "approved":
      return { kind: "hostReply", id, result: { decision: "approve" } };
    case "review_blocked":
      return { kind: "hostReply", id, result: { decision: "block" } };
    case "review_invalid":
      return { kind: "hostReply", id, result: { continue: "invalid" } };
    case "review_async":
      return { kind: "hostReply", id, result: { async: true } };
    default:
      throw new Error("No callback reply expected");
  }
}

function disconnect(adapter: InteractiveAgy): void {
  Object.assign(adapter, { term: undefined });
  adapter.close();
}

function checkNext(adapter: InteractiveAgy, outcome: Outcome): Promise<void> | undefined {
  if (outcome !== "review_disconnected" && outcome !== "approved" && outcome !== "no_hook") {
    return adapter.writable({ ...input, id: "next" });
  }
  return undefined;
}

function resolveCallback(
  adapter: InteractiveAgy,
  outcome: Outcome,
  events: Observation[],
): Dispatch | "disconnected" {
  const review = events.find((event) => event.kind === "promptReview");
  if (!review) {
    throw new Error("Expected a Desktop callback");
  }
  if (outcome === "review_disconnected") {
    disconnect(adapter);
    return "disconnected";
  }
  return adapter.dispatch(reply(outcome, review.id));
}

function expectedWrites(isActive: boolean, outcome: Outcome): string[] {
  if (outcome !== "approved" && outcome !== "no_hook") {
    return [];
  }
  const paste = `\x1b[200~${input.parts[0]}\x1b[201~`;
  if (isActive) {
    return [paste];
  }
  return [`${paste}\r`];
}

function expectedResults(outcome: Outcome): Observation[] {
  if (outcome === "approved" || outcome === "no_hook") {
    return [];
  }
  return [{ kind: "unavailable", id: input.id, isInput: true, reason: outcome }];
}

function hookPort(endpoint: object): DirectHooks {
  if ("routes" in endpoint && endpoint.routes instanceof DirectHooks) {
    return endpoint.routes;
  }
  throw new Error("Missing review endpoint");
}

function openFixture(outcome: Outcome, events: Observation[], isActive: boolean): InteractiveAgy {
  const adapter = new InteractiveAgy({
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    binary: "",
    model: "gemini-helium",
    effort: "low",
    prefix: "claude-antigravity--",
    log: (): undefined => undefined,
    witness: {
      dir,
      binDir: dir,
      generation: "1",
      origin: { bootId: undefined, pidDomain: undefined },
      close: (): undefined => undefined,
    },
  });
  adapter.bind((event) => {
    if (outcome === "io_error" && event.kind === "promptReview") {
      throw new Error("local failure");
    }
    events.push(event);
  });
  const columns = 112;
  const border = "─".repeat(columns);
  let hint = "? for shortcuts";
  if (isActive) {
    hint = "esc to cancel";
    Object.assign(adapter, { turn: { id: "parent", step: 1, fingerprint: "" } });
  }
  const frame = ["live task status", border, ">", border, `${hint}   Gemini Helium · low`].join("\n");
  const routes = hookPort(adapter);
  if (outcome !== "no_hook") {
    routes.configure({ prompts: ["check"], reviews: [], instructions: "", omitted: [] });
  }
  if (outcome !== "review_missing") {
    routes.cwd = dir;
  }
  Object.assign(adapter, {
    eligible: true,
    expectedModel: "Gemini Helium",
    screen: { frame: () => frame, [Symbol.dispose]: () => undefined },
  });
  return adapter;
}

for (const path of ["initial", "active"]) {
  for (const outcome of outcomes) {
    test(`interactive prompt review ${path} ${outcome}`, async () => {
      const events: Observation[] = [];
      const writes: string[] = [];
      const isActive = path === "active";
      const adapter = openFixture(outcome, events, isActive);
      // Only a local byte echo. No AGY process, credentials or model request.
      const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {} });
      const bytes = new Response(child.stdout).text();
      const write = (keys: string): void => {
        writes.push(keys);
        child.stdin.write(keys);
      };
      Object.assign(adapter, {
        term: { write, close: (): undefined => undefined },
      });
      try {
        expect(adapter.writable(input)).toBeUndefined();
        expect(adapter.dispatch(input)).toBe("transferring");
        const hasCallback = outcome !== "no_hook" && outcome !== "review_missing" && outcome !== "io_error";
        const pendingWrites: string[] = [];
        const pendingResults: Observation[] = [];
        let answer = "absent";
        let expected = "absent";
        if (hasCallback) {
          await Promise.resolve();
          pendingWrites.push(...writes);
          pendingResults.push(...events.filter((event) => event.id === input.id));
          answer = resolveCallback(adapter, outcome, events);
          expected = "answered";
          if (outcome === "review_disconnected") {
            expected = "disconnected";
          }
        }
        expect(pendingWrites).toEqual([]);
        expect(pendingResults).toEqual([]);
        expect(answer).toBe(expected);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(writes).toEqual(expectedWrites(isActive, outcome));
        expect(events.filter((event) => event.id === input.id)).toEqual(expectedResults(outcome));
        expect(checkNext(adapter, outcome)).toBeUndefined();
      } finally {
        disconnect(adapter);
        await child.stdin.end();
        await child.exited;
      }
      expect(await bytes).toBe(expectedWrites(isActive, outcome).join(""));
      expect(child.exitCode).toBe(0);
    });
  }
}

function redrawPicker(endpoint: object, frame: string): void {
  Object.assign(endpoint, { screen: { frame: () => frame, [Symbol.dispose]: () => undefined } });
  if ("redraw" in endpoint && typeof endpoint.redraw === "function") {
    endpoint.redraw();
    return;
  }
  throw new Error("Missing terminal redraw");
}

const switchModel = { kind: "selectModel", id: "pick", model: "gemini-4-neon" } as const;
const roster = agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)");
const pickerColumns = 112;
const pickerBorder = "─".repeat(pickerColumns);
const completion = [
  pickerBorder,
  "> /model",
  pickerBorder,
  "> /model  Set a model, or run a single prompt on another model",
].join("\n");
const menu = [
  "",
  "Switch Model",
  "> Gemini Neon",
  "  Gemini Helium (current)",
  "",
  "  Effort  ◂        ◉──────────────○",
  "                  low          medium",
  "Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back",
].join("\n");
const selected = [pickerBorder, ">", pickerBorder, "? for shortcuts   Gemini Neon · low"].join("\n");

for (const verdict of ["approved", "review_blocked"] as const) {
  test(`initial review ${verdict} while the picker still owns the terminal`, async () => {
    const events: Observation[] = [];
    const adapter = openFixture(verdict, events, false);
    const profile = `/tmp/seatd-picker-${crypto.randomUUID()}`;
    const clean = ownFolder(profile);
    const sink = owning(Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", env: {} }));
    const bytes = new Response(sink.stdout).text();
    const writes: string[] = [];
    const write = (keys: string): void => {
      writes.push(keys);
      sink.stdin.write(keys);
    };
    Object.assign(adapter, { profile, roster, term: { write } });
    const expected = ["/model", "\r", "\r", ...expectedWrites(false, verdict)];
    try {
      expect(adapter.dispatch(input)).toBe("transferring");
      await Promise.resolve();
      expect(adapter.writable(switchModel)).toBeUndefined();
      expect(adapter.dispatch(switchModel)).toBe("requested");
      expect(resolveCallback(adapter, verdict, events)).toBe("answered");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(writes).toEqual(["/model"]);
      expect(events.filter((event) => event.id === input.id)).toEqual(expectedResults(verdict));
      redrawPicker(adapter, completion);
      redrawPicker(adapter, menu);
      await Bun.write(`${profile}/settings.json`, JSON.stringify({ model: "Gemini Neon (Low)" }));
      expect(writes).toEqual(["/model", "\r", "\r"]);
      redrawPicker(adapter, selected);
      expect(events.at(-1)).toMatchObject({ kind: "ack", id: switchModel.id });
      await new Promise<void>((resolve) => setImmediate(resolve));
      redrawPicker(adapter, selected);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(writes).toEqual(expected);
    } finally {
      disconnect(adapter);
      await sink.stdin.end();
      await sink.exited;
      clean();
    }
    expect(await bytes).toBe(expected.join(""));
    expect(sink.exitCode).toBe(0);
  });
}

const pickerDeadline = 10_000;
test.each([0, pickerDeadline])("picker timeout rejects stale idle at approval %i ms", async (delay) => {
  const events: Observation[] = [];
  const adapter = openFixture("approved", events, false);
  const sink = owning(Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", env: {} }));
  const bytes = new Response(sink.stdout).text();
  Object.assign(adapter, { roster, term: { write: (key: string) => sink.stdin.write(key) } });
  jest.useFakeTimers();
  try {
    expect(adapter.dispatch(input)).toBe("transferring");
    await Promise.resolve();
    expect(adapter.dispatch(switchModel)).toBe("requested");
    jest.advanceTimersByTime(delay);
    expect(resolveCallback(adapter, "approved", events)).toBe("answered");
    await new Promise<void>((resolve) => process.nextTick(resolve));
    jest.advanceTimersByTime(pickerDeadline - delay);
    await new Promise<void>((resolve) => process.nextTick(resolve));
  } finally {
    jest.useRealTimers();
    disconnect(adapter);
    await adapter.ended;
    await sink.stdin.end();
    await sink.exited;
  }
  expect(await bytes).toBe("/model");
  const expired: Observation = { kind: "unavailable", id: switchModel.id, reason: "uncertain" };
  expect(events.filter((event) => event.id === switchModel.id)).toEqual([expired]);
  expect(events.filter((event) => event.id === input.id)).toEqual(expectedResults("io_error"));
});
