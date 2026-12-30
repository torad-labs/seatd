import { expect, test } from "bun:test";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import type { Command, Dispatch, Observation, PromptReview } from "../../stream/operation.types.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";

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
