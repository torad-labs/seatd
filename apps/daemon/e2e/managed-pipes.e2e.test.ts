import type { ClientFailure } from "@seatd/client/client-failure";
import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
  MANAGED_UNKNOWN_LAUNCH,
  type ManagedLaunch,
  readManagedReply,
} from "@seatd/protocol/managed-pipes";
import type { Result } from "@seatd/protocol/protocol-result";
import { ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { sqliteLaunchers } from "#adapters/sqlite/launcher.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import {
  ASSIGN,
  applied,
  BUNDLE,
  DEADLINE,
  input,
  launchKey,
  managedFixture,
  peer,
  peerSupport,
  ready,
  request,
  restoreReservation,
  SESSION,
  settle,
  task,
} from "./_managed-pipe.ts";
import type { PlainDaemon, PlainPlace } from "./_plain-daemon.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const { home, boot } = managedFixture(cleanups);

const support = peerSupport();

async function scopedAdmission(): Promise<{
  first: PlainDaemon;
  place: PlainPlace;
  plain: ReturnType<typeof request>;
  asked: ReturnType<typeof request>;
  numeric: ReturnType<typeof peer>;
  raw: Result<ManagedLaunch, ClientFailure>;
}> {
  const place = await home();
  const first = await boot(place);
  const { host } = first;
  const plain = request(place);
  const asked = { ...plain, scoped: true } as const;
  const numeric = { ...peer(process.pid), numeric: true } as const;
  expect(host.hasCapability(MANAGED_LAUNCH_SCOPED_CAPABILITY)).toBe(support === "live");
  expect(unwrap(await managed(host, numeric)).isAllowed).toBe(support === "legacy");
  const raw = await host.call("managedPipe", {
    args: asked,
    read: (value: JsonValue) => readManagedReply("launch", value),
  });
  return { first, place, plain, asked, numeric, raw };
}

if (support === "live") {
  test(
    "a scoped admission survives adoption, refuses its seat credential and never downgrades a retry",
    async () => {
      const { first, place, plain, asked, numeric, raw } = await scopedAdmission();
      expect(unwrap(raw)).toMatchObject({ scoped: true });
      unwrap(await managed(first.host, asked));
      const origin = await ready(first.host);
      expect(refusalOf(await managed(first.host, plain)).reason).toBe("launch key conflict");
      using opened = openSeatdDatabase({ path: `${place.root}/${ROOT_FILE.database}` });
      const row = sqliteLaunchers(opened.database).get(origin.seat);
      const lineage = row?.lineage;
      if (lineage === undefined) {
        throw new Error("missing scoped launcher identity");
      }
      if (row === undefined || row.childPid === null || row.launcherPid === null) {
        throw new Error("missing scoped processes");
      }
      const child = peer(row.childPid);
      expect(unwrap(await managed(first.host, peer(row.launcherPid))).isAllowed).toBe(false);
      expect(unwrap(await managed(first.host, child)).isAllowed).toBe(false);
      expect(origin.binding).toEqual({
        launch: lineage.launch,
        realm: { ...lineage.realm },
        child: lineage.child,
        generation: origin.generation,
      });
      const token = (await Bun.file(`${origin.directory}.seat`).text()).trim();
      expect((await createSeatdClient({ socketPath: first.socketPath, token })).ok).toBe(false);
      unwrap(await managed(first.host, BUNDLE));
      unwrap(await managed(first.host, { ...ASSIGN, episode: origin.episode }));
      unwrap(await managed(first.host, input(origin)));
      expect(await applied(first.host)).toBe("applied");
      await first.kill();
      const second = await boot(place);
      const next = await ready(second.host);
      expect(next.binding).toEqual(origin.binding);
      expect(unwrap(await managed(second.host, numeric)).isAllowed).toBe(false);
      expect(unwrap(await managed(second.host, child)).isAllowed).toBe(false);
      expect(next.episode).not.toBe(origin.episode);
      expect((await createSeatdClient({ socketPath: second.socketPath, token })).ok).toBe(false);
      expect(unwrap(await managed(second.host, input(next))).receipt?.outcome).toBe("applied");
      await settle(second.host, next.episode);
      expect(unwrap(await managed(second.host, child)).isAllowed).toBe(false);
    },
    DEADLINE,
  );
} else {
  test(
    `${support} peers reject scoped admission without reserving the key for an ordinary launch`,
    async () => {
      const { first, plain, raw } = await scopedAdmission();
      const { host } = first;
      expect(refusalOf(raw)).toEqual({
        error: "BACKEND_DENIED",
        reason: "scoped launch requires live socket peer identification",
      });
      const inspected = await managed(host, { op: "inspect", launchKey });
      expect(refusalOf(inspected).reason).toBe(MANAGED_UNKNOWN_LAUNCH);
      const receipt = unwrap(await managed(host, plain));
      const origin = await ready(host);
      expect(origin.directory).toBe(receipt.directory);
      expect(origin.binding).toBeUndefined();
    },
    DEADLINE,
  );
}

test(
  "managed input is exact, adopted after SIGKILL, and reportable after settlement",
  async () => {
    const place = await home();
    const first = await boot(place);
    const asked = request(place);
    const { host } = first;
    const receipt = unwrap(await managed(host, asked));
    const origin = await ready(host);
    expect(origin.directory).toBe(receipt.directory);
    expect(origin.cwd.startsWith(`${place.home}/`)).toBe(true);
    expect(unwrap(await managed(host, asked)).episode).toBe(origin.episode);
    expect((await managed(host, { ...asked, session: "different" })).ok).toBe(false);
    unwrap(await managed(host, BUNDLE));
    unwrap(await managed(host, { ...ASSIGN, episode: origin.episode }));
    const brief = input(origin);
    expect((await managed(host, { ...brief, action: { ...brief.action, sender: "someone" } })).ok).toBe(
      false,
    );
    expect((await managed(host, { ...brief, task: { ...task, attempt: 2 } })).ok).toBe(false);
    unwrap(await managed(host, brief));
    expect(await applied(host)).toBe("applied");
    await first.kill();
    const second = await boot(place);
    const next = await ready(second.host);
    expect(next.source).toBe(origin.source);
    expect(next.episode).not.toBe(origin.episode);
    expect(next.origin).toBe(origin.episode);
    expect(unwrap(await managed(second.host, { op: "lineage", episode: origin.episode }))).toMatchObject({
      episode: next.episode,
      origin: origin.episode,
      session: SESSION,
      launchKey,
      source: origin.source,
      declaration: "cat",
    });
    expect((await managed(second.host, brief)).ok).toBe(false);
    expect((await managed(second.host, { op: "retire", launchKey, episode: origin.episode })).ok).toBe(false);
    expect(unwrap(await managed(second.host, input(next))).receipt?.outcome).toBe("applied");
    await settle(second.host, next.episode);
    expect(
      unwrap(await managed(second.host, { op: "lookup", launchKey, id: "brief" })).receipt?.outcome,
    ).toBe("applied");
    expect(unwrap(await managed(second.host, asked)).status).toBe("settled");
    const report = { op: "report", ...task, episode: origin.episode, artifact: "proof" } as const;
    expect((await managed(second.host, { ...report, attempt: 2 })).ok).toBe(false);
    expect(unwrap(await managed(second.host, report)).task.state).toBe("reported");
    unwrap(await managed(second.host, { ...task, op: "archive", episode: next.episode }));
    expect(unwrap(await managed(second.host, report)).task.artifact).toBe("proof");
    const journal = await Bun.file(`${next.directory}/journal.ndjson`).text();
    expect(journal).toContain("  hello    worker  ");
  },
  DEADLINE,
);

test(
  "only the owner dispatches, cancellation reaches the receiver before reassignment",
  async () => {
    const place = await home();
    const daemon = await boot(place, { [SEATD_VARIABLE.roles.current]: "other" });
    const { host } = daemon;
    const role = unwrap(
      await createSeatdClient({
        socketPath: daemon.socketPath,
        token: (await Bun.file(`${place.root}/other.token`).text()).trim(),
      }),
    );
    cleanups.add(() => role.close());
    const caller = peer(process.pid);
    expect(unwrap(await managed(host, caller)).isAllowed).toBe(true);
    expect((await managed(role, caller)).ok).toBe(false);
    const stale = { ...caller, start: String(BigInt(caller.start) + 1n) };
    expect(unwrap(await managed(host, stale)).isAllowed).toBe(false);
    unwrap(await managed(host, request(place)));
    const row = await ready(host);
    const { episode } = row;
    const brief = input(row);
    expect((await managed(role, { op: "inspect", launchKey })).ok).toBe(false);
    expect((await managed(role, { op: "retire", launchKey, episode })).ok).toBe(false);
    unwrap(await managed(host, BUNDLE));
    unwrap(await managed(host, { ...ASSIGN, episode }));
    const dispatch = { action: "dispatch", ...task, text: "  keep   this space  " };
    expect((await role.call("fleet", { args: dispatch, read: readFleetReply })).ok).toBe(false);
    expect((await managed(role, brief)).ok).toBe(false);
    const sent: { task: FleetTask } | { tasks: readonly FleetTask[] } = unwrap(
      await host.call("fleet", { args: dispatch, read: readFleetReply }),
    );
    if (!("task" in sent) || sent.task.messageId === undefined) {
      throw new Error("missing dispatch receipt");
    }
    const { messageId } = sent.task;
    expect((await role.deliveryStatus(messageId)).ok).toBe(false);
    expect(unwrap(await managed(host, { op: "lookup", launchKey, id: messageId })).receipt?.id).toBe(
      messageId,
    );
    const exact = { seat: row.seat, text: "exact message", workId: "producer:1", idempotencyKey: "exact" };
    const receipt = unwrap(await host.sendMessage(exact));
    expect((await role.deliveryStatus(receipt.messageId)).ok).toBe(false);
    expect((await host.sendMessage({ ...exact, workId: "producer:2" })).ok).toBe(false);
    expect(unwrap(await managed(host, { op: "lookup", launchKey, id: "exact" })).receipt?.id).toBe("exact");
    expect((await managed(host, { ...ASSIGN, episode, id: "review" })).ok).toBe(false);
    unwrap(await host.call("fleet", { args: { action: "cancel", ...task }, read: readFleetReply }));
    const control = unwrap(await managed(host, { op: "lookup", launchKey, id: "daemon:cancel:producer:1" }));
    expect(control.receipt?.cancellation?.workId).toBe("producer:1");
    expect((await managed(host, brief)).ok).toBe(false);
    unwrap(await managed(host, { op: "archive", ...task, episode }));
    unwrap(await managed(host, { ...ASSIGN, episode, id: "review" }));
    expect((await managed(host, brief)).ok).toBe(false);
    await settle(host, episode);
  },
  DEADLINE,
);

test(
  "a cancellation withdraws queued input behind an unresolved pipe write",
  async () => {
    const place = await home();
    const daemon = await boot(place);
    const { host } = daemon;
    const asked = request(place);
    // The child holds its stdin open without reading. Write past the pipe capacity before cancelling.
    unwrap(
      await managed(host, {
        ...asked,
        template: { ...asked.template, workspace: "shared", argv: ["/bin/sleep", "60"] },
      }),
    );
    const row = await ready(host);
    expect(row.cwd).toBe(place.home);
    const { episode } = row;
    unwrap(await managed(host, BUNDLE));
    unwrap(await managed(host, { ...ASSIGN, episode }));
    const brief = input(row);
    const bytes = 48_000;
    const writes = 12;
    for (let i = 0; i < writes; i += 1) {
      const action = { ...brief.action, id: `pending-${i}`, payload: { text: "x".repeat(bytes) } };
      unwrap(await managed(host, { ...brief, action }));
    }
    const queued = unwrap(await host.sendMessage({ seat: row.seat, text: "pending", workId: "producer:1" }));
    expect(unwrap(await host.deliveryStatus(queued.messageId)).state).toBe("queued");
    const id = `pending-${writes - 1}`;
    expect(unwrap(await managed(host, { op: "lookup", launchKey, id })).receipt?.outcome).toBe("accepted");
    unwrap(await managed(host, { op: "cancel", ...task, episode }));
    const latest = unwrap(await managed(host, { op: "lookup", launchKey, id }));
    expect(latest.receipt).toMatchObject({ outcome: "refused", reason: "cancelled" });
    expect(unwrap(await host.deliveryStatus(queued.messageId))).toMatchObject({
      state: "failed",
      failureReason: "cancelled",
    });
    const control = unwrap(await managed(host, { op: "lookup", launchKey, id: "daemon:cancel:producer:1" }));
    expect(control.receipt?.cancellation?.disposition).toBe("retire");
    expect((await managed(host, { ...ASSIGN, id: "review", episode })).ok).toBe(false);
    await settle(host, episode);
  },
  DEADLINE,
);

test(
  "recovery across the spawn-to-PID gap locates the one supervised launcher",
  async () => {
    const place = await home();
    const first = await boot(place);
    const asked = request(place);
    unwrap(await managed(first.host, asked));
    const before = await ready(first.host);
    await first.kill();
    restoreReservation(place);
    const second = await boot(place);
    const restored = await ready(second.host);
    expect(restored.origin).toBe(before.origin);
    expect(unwrap(await managed(second.host, asked)).source).toBe(before.source);
    await settle(second.host, restored.episode);
  },
  DEADLINE,
);
