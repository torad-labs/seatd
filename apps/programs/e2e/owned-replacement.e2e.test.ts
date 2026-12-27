import { expect, test } from "bun:test";
import { cap, scope } from "@seatd/program/capabilities";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { buildPeer } from "./_owned-build.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { launch } from "./_settlement.ts";

const timeoutMs = 75_000;
const cleanupMs = 2_000;
const replacementMs = 25_000;

function buildPlan(home: string): ProgramPlan {
  const caps = [
    cap.endpoint("builder", {
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: {
        template: {
          id: "builder",
          cwd: home,
          workspace: "isolated",
          io: "stdio",
          adapter: "stdio",
          argv: [process.execPath, buildPeer, home],
        },
        catalog: { adapter: "seatd:stdio", revision: "1" },
        actions: ["open", "build"],
        cleanupMs,
        outcomes: {
          open: { success: "Ready", failure: "Failed" },
          build: { success: "Built", failure: "Failed" },
        },
      },
    }),
  ];
  const scopes = [
    scope.keyed("changes", { policy: "replace-by-key", keyField: "head", events: ["revision"] }),
  ];
  return compileProgram(
    program({
      name: "builder",
      caps,
      scopes,
      initial: { head: "" },
      reducers: [reduce({ id: "select", when: "revision" }, { head: "head" })],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("builder.open", {})),
        on({ id: "wait", when: "Ready" }, ({ awakeable, stop }) =>
          awakeable("revision", { deadlineMs: timeoutMs, onExpire: stop("failure") }),
        ),
        on({ id: "build", when: "revision" }, ({ request }) => request("builder.build", { head: "head" })),
        on({ id: "done", when: "Built" }, ({ stop }) => stop("success")),
        on({ id: "failed", when: "Failed" }, ({ stop }) => stop("failure")),
      ],
    }),
    {
      caps,
      action: "builder.open",
      timeoutMs,
      contract: {
        scope: "builder",
        limit: 4,
        proof: "Built",
        awakeables: { revision: { head: "string" } },
        effects: {
          "builder.open": { input: {}, outcomes: { Ready: {}, Failed: {} } },
          "builder.build": {
            input: { head: "string" },
            outcomes: { Built: { built: "string" }, Failed: {} },
          },
        },
      },
    },
  );
}

function markers(home: string, pattern: string): Promise<string[]> {
  return Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: home }));
}

async function started(home: string, head: string): Promise<void> {
  await changed(
    home,
    { deadline: Date.now() + timeoutMs, signal: new AbortController().signal },
    async () => {
      const [marker] = await markers(home, `${head}-*.started`);
      return marker;
    },
  );
}

test(
  "an owned build is interrupted before reusing its binding, without stopping another build",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const plan = buildPlan(home);
    const id = "preview";
    const other = "independent";
    const turn = (run: string, head: string) => ({
      id: run,
      eventId: head,
      scope: "changes",
      event: "revision",
      key: head,
      payload: { head },
    });
    await programs.run(launch(id, plan));
    await programs.run(launch(other, plan));
    const sibling = programs.keyed(turn(other, "sibling"), { timeoutMs: LIMIT_MS });
    const old = programs.keyed(turn(id, "old"), { timeoutMs: LIMIT_MS });
    const responses = Promise.allSettled([old, sibling]);
    try {
      await started(home, "sibling");
      await started(home, "old");
      const before = await snapshot(daemon, id);
      expect(before.cut.phase).toBe("sent");
      await programs.keyed(turn(id, "new"), { timeoutMs: replacementMs });
      const after = await snapshot(daemon, id);
      expect(after.endpoint.fault).toBeUndefined();
      expect(after.endpoint.key).toBe(before.endpoint.key);
      expect(after.cut).toMatchObject({
        disposition: "success",
        cleanup: "proven",
        receipt: { outcome: "Built", fields: { built: "new" } },
      });
      expect(after.history.entries.filter(({ input }) => input.kind === "lateReceipt")).toMatchObject([
        {
          input: { dispatch: before.cut.cause, receipt: { request: before.cut.request, outcome: "Failed" } },
        },
      ]);
      expect((await snapshot(daemon, other)).cut.phase).toBe("sent");
      await programs.keyed(turn(id, "new"));
      expect((await snapshot(daemon, id)).history).toEqual(after.history);
    } finally {
      await Bun.write(`${home}/release-old`, "open");
      await Bun.write(`${home}/release-sibling`, "open");
      await responses;
    }
    expect((await snapshot(daemon, other)).cut.disposition).toBe("success");
    const reopened = await session.restart();
    expect(await reopened.host.replayProgram({ id })).toMatchObject({ disposition: "success" });
    expect(await markers(home, "old-*.started")).toHaveLength(1);
    expect(await markers(home, "old-*.published")).toHaveLength(0);
    expect(await markers(home, "new-*.published")).toHaveLength(1);
    expect(await markers(home, "sibling-*.published")).toHaveLength(1);
  },
  LIMIT_MS,
);

function terminalPlan(home: string): ProgramPlan {
  const script = 'printf READY; while read -r line; do printf "%s\\n" "$line" >> "$1"; printf RECORDED; done';
  const caps = [
    cap.endpoint("console", {
      kind: "terminal",
      mode: "exclusive",
      endpoint: {
        template: {
          id: "console",
          cwd: home,
          workspace: "isolated",
          io: "pty",
          adapter: "terminal",
          argv: ["/bin/sh", "-c", script, "reader", `${home}/received`],
        },
        catalog: { adapter: "terminal", revision: "1" },
        actions: ["readScreen", "write", "inspect"],
        cleanupMs,
        outcomes: {
          readScreen: { success: "Ready", failure: "Failed" },
          write: { success: "Answered", failure: "Failed" },
          inspect: { success: "Verified", failure: "Failed" },
        },
      },
    }),
  ];
  const scopes = [
    scope.keyed("changes", { policy: "replace-by-key", keyField: "head", events: ["write", "confirm"] }),
  ];
  return compileProgram(
    program({
      name: "console",
      caps,
      scopes,
      reducers: [],
      initial: { start: "READY", line: "one\n", absent: "NEVER", visible: "RECORDED" },
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) =>
          request("console.readScreen", { expect: "start" }),
        ),
        on({ id: "wait", when: "Ready" }, ({ awakeable, stop }) =>
          awakeable("write", { deadlineMs: timeoutMs, onExpire: stop("failure") }),
        ),
        on({ id: "write-line", when: "write" }, ({ request }) =>
          request("console.write", { text: "line", expect: "absent" }),
        ),
        on({ id: "unexpected", when: "Answered" }, ({ stop }) => stop("failure")),
        on({ id: "confirm-line", when: "confirm" }, ({ request }) =>
          request("console.inspect", { expect: "visible" }),
        ),
        on({ id: "complete", when: "Verified" }, ({ stop }) => stop("success")),
        on({ id: "failed", when: "Failed" }, ({ stop }) => stop("failure")),
      ],
    }),
    {
      caps,
      action: "console.readScreen",
      timeoutMs,
      contract: {
        scope: "reader",
        limit: 4,
        proof: "Verified",
        awakeables: { write: { head: "string" } },
        emits: { confirm: { head: "string" } },
        effects: {
          "console.readScreen": { input: { expect: "string" }, outcomes: { Ready: {}, Failed: {} } },
          "console.write": {
            input: { text: "string", expect: "string" },
            outcomes: { Answered: {}, Failed: {} },
          },
          "console.inspect": { input: { expect: "string" }, outcomes: { Verified: {}, Failed: {} } },
        },
      },
    },
  );
}

test(
  "replacing a PTY wait never resends its input or fabricates its missing answer",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const id = "console";
    const { programs } = daemon.host;
    await programs.run(launch(id, terminalPlan(home)));
    const turn = { id, scope: "changes", event: "write", key: "old", payload: { head: "old" } };
    const pending = Promise.allSettled([programs.keyed(turn, { timeoutMs: LIMIT_MS })]);
    const path = `${home}/received`;
    await changed(
      home,
      { deadline: Date.now() + timeoutMs, signal: new AbortController().signal },
      async () => {
        if (await Bun.file(path).exists()) {
          return true;
        }
      },
    );
    const prior = await snapshot(daemon, id);
    expect(prior.cut.phase).toBe("sent");
    await programs.keyed({ ...turn, event: "confirm", key: "new", payload: { head: "new" } });
    await pending;
    expect(await programs.show({ id })).toMatchObject({
      unresolvedDispatches: [prior.cut.cause],
      cut: { disposition: "success", receipt: { outcome: "Verified" } },
    });
    const reopened = await session.restart();
    expect(await reopened.host.replayProgram({ id })).toMatchObject({ disposition: "success" });
    expect(await Bun.file(path).text()).toBe("one\n");
  },
  LIMIT_MS,
);
