import { expect, test } from "bun:test";
import type { ProgramKeyedRequest } from "@seatd/client/program-types";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { type Entry, type History, replay } from "../src/run/reactions.policy.ts";
import { digest } from "../src/run/values.policy.ts";
import { agentCatalog } from "./_cluster-capabilities.ts";
import { PEER } from "./_interruptible-agent.ts";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const conflict = /dispatch|outcome/u;
const written = "Written";
const failed = "Failed";
const timeoutMs = 75_000;
const id = "drafts";

function source(home: string, kind: "pipe-tool" | "pipe-agent"): string {
  const { adapter, revision } = agentCatalog;
  const writer = {
    cwd: home,
    workspace: "shared",
    cmd: [process.execPath, PEER, "interruptible-agent", `${home}/turns`],
    ...(kind === "pipe-agent" && { io: "agent" }),
    adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "interruptible-adapter"] }),
    catalog: { adapter, revision },
    actions: {
      prompt: { input: { brief: "string" }, outcomes: { [written]: { turnId: "string" }, [failed]: {} } },
    },
  };
  return `
import { awakeable, cap, on, port, program, scope, stop } from "@seatd/program";
const start = cap.program("start", {
  cwd: ${JSON.stringify(home)}, cmd: ["cat"], actions: { open: { input: {}, outcomes: { Ready: {}, Failed: {} } } }
});
const writer = cap.program("writer", ${JSON.stringify(writer)});
const edit = port("edit", { draft: "string" });
export default program({
  name: "drafts", caps: [start, writer], timeoutMs: ${timeoutMs}, limit: 6,
  scopes: [scope.keyed("changes", { policy: "replace-by-key", keyField: "draft", events: ["edit"] })],
  rules: [
    on({ when: "program.started", requests: [start.actions.open] }, () => start.actions.open({})),
    on({ when: "Ready", wakes: [edit], stops: ["failure"] },
      () => awakeable(edit, { deadlineMs: 60000, onExpire: stop("failure") })),
    on({ when: edit, requests: [writer.actions.prompt] }, e => writer.actions.prompt({ brief: e.draft })),
    on({ when: "Written", stops: ["success"] }, () => stop("success")),
    on({ when: "Failed", stops: ["failure"] }, () => stop("failure"))
  ]
});`;
}

function edit(draft: string): ProgramKeyedRequest {
  return { id, eventId: draft, scope: "changes", event: "edit", key: draft, payload: { draft } };
}

async function active(home: string, ledger: string): Promise<void> {
  await changed(
    home,
    { deadline: Date.now() + timeoutMs, signal: new AbortController().signal },
    async () => {
      if (await Bun.file(ledger).exists()) {
        return true;
      }
    },
  );
}
function altered(history: History, change: (input: Entry["input"]) => Entry["input"]): History {
  return { ...history, entries: history.entries.map((entry) => ({ ...entry, input: change(entry.input) })) };
}
function conflicts(history: History): History[] {
  const changes: History[] = [
    altered(history, (input) => {
      if (input.kind === "dispatch" && typeof input.turn === "string") {
        return { kind: "dispatch", binding: input.binding };
      }
      return input;
    }),
  ];
  for (const turn of [null, "different binding"]) {
    changes.push(
      altered(history, (input) => {
        if (input.kind === "dispatch" && typeof input.turn === "string") {
          return { ...input, turn };
        }
        return input;
      }),
    );
  }
  const late = history.entries.find((entry) => entry.input.kind === "lateReceipt")?.input;
  if (late?.kind !== "lateReceipt") {
    throw new Error("Missing displaced application");
  }
  const { receipt } = late;
  const { fields, request } = receipt;
  for (const changedReceipt of [
    { ...receipt, application: "unrelated" },
    { ...receipt, outcome: "check.failed" },
    { ...receipt, fields: { ...fields, turnId: "other" } },
    { ...receipt, fields: { ...fields, turnOutcome: "completed" } },
    {
      ...receipt,
      request: { ...request, binding: { ...request.binding, generation: request.binding.generation + 1 } },
    },
  ]) {
    changes.push(
      altered(history, (input) => {
        if (input === late) {
          return { ...late, receipt: changedReceipt };
        }
        return input;
      }),
    );
  }
  changes.push(
    altered(history, (input) => {
      if (input === late) {
        return { ...late, dispatch: 1 };
      }
      return input;
    }),
  );
  return changes;
}
for (const kind of ["pipe-tool", "pipe-agent"] as const) {
  test(
    `${kind} with an executable agent-turn catalog cancels only the displaced prompt`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const session = await isolated(resources);
      const { daemon } = session;
      const { home } = daemon.place;
      const { programs } = daemon.host;
      const path = `${home}/drafts.ts`;
      const ledger = `${home}/turns`;
      await Bun.write(path, source(home, kind));
      const started = await cli(daemon.place, "run", path, id, "--id", id);
      expect(started).toMatchObject({ cut: { phase: "waiting" } });
      const pending = Promise.allSettled([programs.keyed(edit("old"), { timeoutMs: LIMIT_MS })]);
      await active(home, ledger);
      const before = await snapshot(daemon, id);
      const writer = before.history.admission.plan.caps?.find((cap) => cap.id === "writer");
      expect(writer?.kind).toBe(kind);
      expect(before.cut.phase).toBe("sent");
      const old = digest([id, before.cut.request?.operation]);
      await programs.keyed(edit("new"), { timeoutMs });
      await pending;
      const { cut, history } = await snapshot(daemon, id);
      const next = digest([id, cut.receipt?.request.operation]);
      expect(next).not.toBe(old);
      expect(cut).toMatchObject({
        disposition: "success",
        cleanup: "proven",
        receipt: { outcome: "Written", fields: { turnId: `turn-${next}` } },
      });
      expect(history.entries.filter(({ input }) => input.kind === "lateReceipt")).toMatchObject([
        {
          input: {
            dispatch: before.cut.cause,
            receipt: {
              request: before.cut.request,
              outcome: "check.unknown",
              fields: { turnOutcome: "cancelled", turnId: `turn-${old}` },
            },
          },
        },
      ]);
      expect(await programs.show({ id })).not.toHaveProperty("unresolvedDispatches");
      await programs.keyed(edit("new"));
      expect((await snapshot(daemon, id)).history).toEqual(history);
      const reopened = await session.restart();
      expect(await reopened.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(cut)));
      for (const invalid of conflicts(history)) {
        expect(() => replay(invalid)).toThrow(conflict);
      }
      expect(await Bun.file(ledger).text()).toBe(`old ${old}\ncancel ${old}\nnew ${next}\n`);
    },
    LIMIT_MS,
  );
}
