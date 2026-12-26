import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import { createCleanups } from "./_cleanups.ts";
import { seatdAt } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { applied, DEADLINE, launchKey, managedFixture, ready, settle } from "./_managed-pipe.ts";
import type { PlainPlace } from "./_plain-daemon.ts";
import { isRunning } from "./_real-holder.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const MAX_BRIEF_BYTES = 65_536;
const { home, boot } = managedFixture(cleanups);
const target = { op: "launch", launchKey, session: "writer-session", seat: "writer" } as const;
const BASE = { id: "program", argv: ["/bin/cat"], workspace: "shared", adapter: "raw" } as const;

test(
  "profiles checks an executable adapter before the launcher starts",
  async () => {
    const place = await home();
    const { host } = await boot(place, { [SEATD_VARIABLE.execPolicy.current]: "profiles" });
    const marker = `${place.home}/unexpected`;
    const adapter = `  ${JSON.stringify({ kind: "executable", argv: ["/usr/bin/touch", marker] })}`;
    const template = { ...BASE, cwd: place.home, argv: ["/bin/sh"], adapter };
    const denied = unwrap(await managed(host, { ...target, template }));
    expect(denied.status).toBe("failed");
    expect(denied.episode).toBeUndefined();
    expect(await Bun.file(marker).exists()).toBe(false);
    // Same main program, no extra executable: it is the adapter the policy refused.
    const accepted = unwrap(
      await managed(host, { ...target, launchKey: "safe", template: { ...template, adapter: "raw" } }),
    );
    expect(accepted.episode).toBeDefined();
  },
  DEADLINE,
);

test(
  "managed delivery survives restart, --wait, and the same key on a replacement launch",
  async () => {
    const place = await home();
    const first = await boot(place);
    const asked = { ...target, template: { ...BASE, cwd: place.home } };
    unwrap(await managed(first.host, asked));
    await ready(first.host);
    const { seat } = target;
    const send = { seat, idempotencyKey: "exact", text: "  unaltered   text  " };
    const { messageId } = unwrap(await first.host.sendMessage(send));
    expect(messageId).not.toBe(send.idempotencyKey);
    await first.kill();

    const { host } = await boot(place);
    const adopted = await ready(host);
    const row = unwrap(await host.deliveryStatus(messageId));
    expect(row).toMatchObject({
      messageId,
      recipient: seat,
      sender: "host",
      state: "confirmed",
      route: "pipe",
      idempotencyKey: send.idempotencyKey,
      text: send.text,
    });
    expect(unwrap(await host.sendMessage(send))).toEqual({ messageId, state: "confirmed" });
    expect((await host.sendMessage({ ...send, text: "different" })).ok).toBe(false);
    const cli = await seatdAt(place.root, ["--json", "send-message", seat, "--wait", "another"]);
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain("confirmed");
    const late = unwrap(await host.sendMessage({ seat, text: "last", idempotencyKey: "brief" }));
    expect(await applied(host)).toBe("applied");
    await settle(host, adopted.episode);

    const key = "replacement";
    unwrap(await managed(host, { ...asked, launchKey: key }));
    const fresh = await ready(host, key);
    const replacement = unwrap(await host.sendMessage({ ...send, text: "different" }));
    expect(replacement.messageId).not.toBe(messageId);
    expect(unwrap(await host.deliveryStatus(replacement.messageId)).text).toBe("different");
    expect(unwrap(await host.deliveryStatus(messageId))).toEqual(row);
    expect(unwrap(await host.deliveryStatus(late.messageId)).state).toBe("confirmed");
    await settle(host, fresh.episode, key);
  },
  DEADLINE,
);

function beforePidCommit(place: PlainPlace): number {
  using store = openFleetStore(`${place.root}/${ROOT_FILE.database}.fleet`);
  const record = store.launch(launchKey);
  if (record?.pid === undefined || record.scope === undefined) {
    throw new Error("missing scoped launcher");
  }
  const { pid, start: _start, receipt, ...reservation } = record;
  const { session, seat, directory, cwd, declaration } = receipt;
  const { source } = record;
  const saved = { launchKey, session, seat, source, directory, cwd, declaration };
  store.saveLaunch({ ...reservation, receipt: { ...saved, scoped: true, status: "reserved" } });
  return pid;
}

test(
  "a crash before scoped PID commit stops the surviving scope without relaunching",
  async () => {
    const place = await home();
    const first = await boot(place);
    const asked = { ...target, scoped: true, template: { ...BASE, cwd: place.home } } as const;
    unwrap(await managed(first.host, asked));
    const original = await ready(first.host);
    await first.kill();
    const pid = beforePidCommit(place);
    expect(await isRunning(pid)).toBe(true);
    const { host } = await boot(place);
    const after = unwrap(await managed(host, { op: "inspect", launchKey }));
    expect(after).toMatchObject({ status: "failed", source: original.source });
    expect(after.episode).toBeUndefined();
    expect(await isRunning(pid)).toBe(false);
    expect(unwrap(await managed(host, asked))).toEqual(after);
    const next = unwrap(await managed(host, { ...asked, launchKey: "next" }));
    expect(next.episode).toBeDefined();
  },
  DEADLINE,
);

test(
  "a dead launcher with a persisted PID but no episode releases its session after cleanup",
  async () => {
    const place = await home();
    const first = await boot(place);
    const template = { ...BASE, cwd: place.home, argv: ["/bin/sh", "-c", "exit 0"] };
    const asked = { ...target, template };
    unwrap(await managed(first.host, asked));
    const until = Date.now() + DEADLINE;
    while (unwrap(await managed(first.host, { op: "inspect", launchKey })).status !== "exited") {
      if (Date.now() > until) {
        throw new Error("launcher did not exit");
      }
      await Bun.sleep(10);
    }
    await first.kill();
    {
      // Recreate the last commit before binding, without inventing a PID or scope.
      using store = openFleetStore(`${place.root}/${ROOT_FILE.database}.fleet`);
      const record = store.launch(launchKey);
      if (record?.pid === undefined) {
        throw new Error("no saved launcher pid");
      }
      const { origin: _origin, episode: _episode, ...receipt } = record.receipt;
      store.saveLaunch({ ...record, receipt: { ...receipt, status: "reserved" } });
    }
    const second = await boot(place);
    const after = unwrap(await managed(second.host, { op: "inspect", launchKey }));
    expect(after.status).toBe("failed");
    expect(unwrap(await managed(second.host, asked))).toEqual(after);
    const next = unwrap(await managed(second.host, { ...asked, launchKey: "next" }));
    expect(next.episode).toBeDefined();
  },
  DEADLINE,
);

test(
  "archived Fleet dispatch stays readable and replayable after worker exit and daemon restart",
  async () => {
    const place = await home();
    const daemon = await boot(place);
    const { host } = daemon;
    unwrap(await managed(host, { ...target, template: { ...BASE, cwd: place.home } }));
    const { episode } = await ready(host);
    const task = { id: "work", attempt: 1 };
    const bundle = "brief";
    const assign = { op: "assign", launchKey, bundle, episode, goal: "work", criteria: "proof" } as const;
    unwrap(await managed(host, { op: "reserve", bundle, ids: [task.id] }));
    unwrap(await managed(host, { ...assign, id: task.id }));
    const dispatch = { action: "dispatch", ...task, text: "  keep   this space  " };
    const oversized = { ...dispatch, text: "x".repeat(MAX_BRIEF_BYTES + 1) };
    expect((await host.call("fleet", { args: oversized, read: readFleetReply })).ok).toBe(false);
    const sent: { task: FleetTask } | { tasks: readonly FleetTask[] } = unwrap(
      await host.call("fleet", { args: dispatch, read: readFleetReply }),
    );
    if (!("task" in sent) || sent.task.messageId === undefined) {
      throw new Error("missing dispatch receipt");
    }
    const { messageId } = sent.task;
    expect(unwrap(await host.deliveryStatus(messageId)).text).toBe(dispatch.text);
    await settle(host, episode);
    unwrap(await managed(host, { op: "report", ...task, episode, artifact: "ready" }));
    unwrap(await managed(host, { op: "archive", ...task, episode }));
    await daemon.kill();
    const resumed = await boot(place);
    const status = unwrap(await resumed.host.deliveryStatus(messageId));
    expect(status).toMatchObject({ messageId, text: dispatch.text, state: "confirmed" });
    for (const args of [{ action: "show", ...task }, dispatch]) {
      const result = unwrap(await resumed.host.call("fleet", { args, read: readFleetReply }));
      expect(result).toMatchObject({ task: { ...task, messageId, deliveryState: status.state } });
    }
    const changed = { ...dispatch, text: "different" };
    expect((await resumed.host.call("fleet", { args: changed, read: readFleetReply })).ok).toBe(false);
  },
  DEADLINE,
);

test(
  "raw cancellation before any input allows a new claim but rejects the late old work",
  async () => {
    const place = await home();
    const { host } = await boot(place);
    unwrap(await managed(host, { ...target, template: { ...BASE, cwd: place.home } }));
    const { seat, episode } = await ready(host);
    const bundle = "raw";
    const assign = { op: "assign", launchKey, bundle, episode, goal: "work", criteria: "proof" } as const;
    unwrap(await managed(host, { op: "reserve", bundle, ids: ["first", "second"] }));
    unwrap(await managed(host, { ...assign, id: "first" }));
    const work = { id: "first", attempt: 1, episode };
    unwrap(await managed(host, { op: "cancel", ...work }));
    unwrap(await managed(host, { op: "archive", ...work }));
    unwrap(await managed(host, { ...assign, id: "second" }));
    const message = { seat, text: "new", idempotencyKey: "brief" };
    expect((await host.sendMessage({ ...message, workId: "first:1" })).ok).toBe(false);
    unwrap(await host.sendMessage({ ...message, workId: "second:1" }));
    expect(await applied(host)).toBe("applied");
    await settle(host, episode);
  },
  DEADLINE,
);

test(
  "cancelling entered input never lets a second assignment join the open turn",
  async () => {
    const place = await home();
    const { host } = await boot(place);
    // cat echoes the exact user UUID but never emits a result. The real driver
    // confirms entry while the original turn is still open.
    const template = { ...BASE, cwd: place.home, adapter: "claude-stream" };
    unwrap(await managed(host, { ...target, template }));
    const { seat, episode } = await ready(host);
    const bundle = "turns";
    const assign = { op: "assign", launchKey, bundle, episode, goal: "work", criteria: "proof" } as const;
    unwrap(await managed(host, { op: "reserve", bundle, ids: ["first", "second"] }));
    unwrap(await managed(host, { ...assign, id: "first" }));
    const work = { id: "first", attempt: 1, episode };
    unwrap(await host.sendMessage({ seat, text: "original", workId: "first:1", idempotencyKey: "brief" }));
    expect(await applied(host)).toBe("entered");
    unwrap(await managed(host, { op: "cancel", ...work }));
    unwrap(await managed(host, { op: "archive", ...work }));
    expect((await managed(host, { ...assign, id: "second" })).ok).toBe(false);
    expect(["retiring", "settled"]).toContain(
      unwrap(await managed(host, { op: "inspect", launchKey })).status,
    );
    await settle(host, episode);
  },
  DEADLINE,
);

test(
  "closed report and archive accept only the assigned or proven live adopted episode",
  async () => {
    const place = await home();
    const first = await boot(place);
    const template = { ...BASE, cwd: place.home };
    unwrap(await managed(first.host, { ...target, template }));
    const row = await ready(first.host);
    const bundle = "reserve";
    const id = "result";
    unwrap(await managed(first.host, { op: "reserve", bundle, ids: [id] }));
    unwrap(
      await managed(first.host, {
        op: "assign",
        bundle,
        id,
        launchKey,
        episode: row.episode,
        goal: "work",
        criteria: "proof",
      }),
    );
    const work = { id, attempt: 1, episode: row.episode };
    const report = { op: "report", artifact: "result", ...work } as const;
    unwrap(await managed(first.host, report));
    await first.kill();
    const { host } = await boot(place);
    const adopted = await ready(host);
    expect(adopted.episode).not.toBe(row.episode);
    const other = unwrap(await host.spawn({ seat: "another", provider: "/bin/sh" }));
    if (other.episode === undefined) {
      throw new Error("no unrelated episode");
    }
    expect((await managed(host, { ...report, episode: other.episode })).ok).toBe(false);
    expect((await managed(host, { ...report, episode: adopted.episode, attempt: 2 })).ok).toBe(false);
    expect(unwrap(await managed(host, { ...report, episode: adopted.episode })).task.artifact).toBe("result");
    unwrap(await managed(host, { op: "archive", ...work, episode: adopted.episode }));
    expect(unwrap(await managed(host, report)).task.artifact).toBe("result");
    expect((await managed(host, { op: "archive", ...work, episode: other.episode })).ok).toBe(false);
    await settle(host, adopted.episode);
  },
  DEADLINE,
);
