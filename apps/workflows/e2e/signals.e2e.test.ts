import { expect, test } from "bun:test";
import { parseSignalSubscription } from "@seatd/signals/rules";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type { AllocationPage, TapDeltaSource } from "@seatd/signals/types";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { accepted, CYLINDER_SERIAL, LIMIT_MS, open, send } from "./_observer.ts";
import {
  begin,
  control,
  FIT_SIGNALS,
  impressions,
  layer2SchemaMatches,
  OPTIONAL,
  OPTIONAL_SIGNALS,
  PROFILE,
  type Publication,
  publish,
  ROLE,
  setup,
  signalsDbPath,
  tapSource,
} from "./_signals.ts";

const RUN = "observed";

interface Note<T> {
  readonly operation: string;
  readonly version: number;
  readonly key: string;
  readonly kind: string;
  readonly fields: T;
}
type Recipient = Record<"id" | "actor" | "role" | "checkpoint", string>;
interface Evidence {
  readonly scan: Note<Record<"fits", boolean> & { internal: string }>;
  readonly choice: Note<Recipient>;
  readonly recipient: Recipient;
}

function evidence({ print, selection }: Publication): Evidence {
  const { operation, inputVersion: version } = print.receipt.request;
  const subject = { operation, version, key: "impression" };
  const scan = {
    ...subject,
    kind: "scan",
    fields: { fits: print.paper === CYLINDER_SERIAL, internal: CYLINDER_SERIAL },
  };
  const recipient = {
    id: `${selection.decision}:${selection.revision}`,
    actor: ROLE,
    role: ROLE,
    checkpoint: selection.checkpoint,
  };
  return { scan, choice: { ...subject, kind: "choice", fields: recipient }, recipient };
}

function allocation({ choice, recipient }: Evidence): Record<string, unknown> {
  return {
    sign: 1,
    kind: "allocation",
    rule: "fit",
    operation: choice.operation,
    version: choice.version,
    subject: choice.key,
    recipient,
    label: "clipped",
    units: "labels",
    value: 0,
  };
}

function fitSubscription(run = RUN): ReturnType<typeof parseSignalSubscription> {
  return parseSignalSubscription({
    run,
    subscriber: PROFILE.id,
    revision: PROFILE.revision,
    fields: PROFILE.fields,
    retention: PROFILE.retention,
    signals: FIT_SIGNALS,
  });
}

async function runObservedRun(
  daemon: PlainDaemon,
  signalStore: SqliteSignalStore,
): Promise<{
  readonly publication: Publication;
  readonly optionalPage: AllocationPage;
  readonly rejections: readonly unknown[];
}> {
  await begin(daemon, RUN);
  await accepted(daemon, { action: "subscribe", id: RUN, profile: PROFILE });
  await accepted(daemon, { action: "subscribe", id: RUN, profile: OPTIONAL });
  const rejectedAllocations = await send(daemon, { action: "allocations", id: RUN, role: PROFILE.reader });
  const rejectedSignals = await send(daemon, {
    action: "subscribe",
    id: RUN,
    profile: { ...PROFILE, revision: 2, signals: FIT_SIGNALS },
  });
  const subscriber = new SignalSubscriber(tapSource(daemon, PROFILE.reader), signalStore);
  const optAddr = { run: RUN, subscriber: OPTIONAL.id, revision: OPTIONAL.revision };
  subscriber.register(
    parseSignalSubscription({
      ...optAddr,
      fields: OPTIONAL.fields,
      retention: OPTIONAL.retention,
      signals: OPTIONAL_SIGNALS,
    }),
  );
  await subscriber.catchUp(optAddr);
  const optionalPage = subscriber.allocations({ ...optAddr, after: 0, limit: OPTIONAL.retention });
  const readDeltas = {
    action: "deltas",
    id: RUN,
    role: PROFILE.reader,
    subscriber: PROFILE.id,
    revision: PROFILE.revision,
    after: 0,
    limit: PROFILE.retention,
  };
  const wrongRole = await send(daemon, { ...readDeltas, role: ROLE });
  const unsubscribedRun = await send(daemon, { ...readDeltas, id: "plain" });
  await accepted(daemon, { action: "revoke", id: RUN, subscriber: OPTIONAL.id, revision: OPTIONAL.revision });
  const revokedOptional = await send(daemon, { ...readDeltas, subscriber: OPTIONAL.id });
  return {
    publication: await publish(daemon, RUN),
    optionalPage,
    rejections: [rejectedAllocations, rejectedSignals, wrongRole, unsubscribedRun, revokedOptional],
  };
}

async function runFaultedRun(
  daemon: PlainDaemon,
  signalStore: SqliteSignalStore,
): Promise<{ readonly publication: Publication; readonly faultMessage: string }> {
  await begin(daemon, "faulted");
  await accepted(daemon, { action: "subscribe", id: "faulted", profile: PROFILE });
  const brokenSource: TapDeltaSource = {
    deltas: () => Promise.reject(new Error("Subscriber transport fault")),
    ack: () => Promise.reject(new Error("Subscriber ack fault")),
  };
  const broken = new SignalSubscriber(brokenSource, signalStore);
  broken.register(fitSubscription("faulted"));
  let faultMessage = "";
  try {
    await broken.syncOnce({ run: "faulted", subscriber: PROFILE.id, revision: PROFILE.revision });
  } catch (error) {
    faultMessage = String(error);
  }
  return { publication: await publish(daemon, "faulted"), faultMessage };
}

test(
  "absent, active, and faulted @seatd/signals subscribers leave output, history, and domain-blind workflows.sqlite identical",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await setup(resources);
    using _host = open(daemon);
    expect(await begin(daemon, "plain")).toMatchObject({ cut: { phase: "choosing" } });
    const baseline = await publish(daemon, "plain");
    using signalStore = new SqliteSignalStore(signalsDbPath(daemon));
    const observed = await runObservedRun(daemon, signalStore);
    const faulted = await runFaultedRun(daemon, signalStore);
    expect(observed.optionalPage.changes).toMatchObject([{ kind: "label", sign: 1, label: "prepared" }]);
    for (const rejection of observed.rejections) {
      expect(rejection).toMatchObject({ ok: false });
    }
    expect(faulted.faultMessage).toContain("Subscriber transport fault");
    expect(control(observed.publication.history)).toEqual(control(baseline.history));
    expect(control(faulted.publication.history)).toEqual(control(baseline.history));
    for (const run of [baseline, observed.publication, faulted.publication]) {
      expect(run.result).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
      expect(run.print.paper).toBe("private");
      expect(run.applied).toEqual(run.native.map(({ receipt }) => receipt));
    }
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);

async function inspectBeforeRestart(daemon: PlainDaemon): Promise<{
  readonly publication: Publication;
  readonly pending: AllocationPage;
  readonly denied: unknown;
}> {
  using _host = open(daemon);
  const address = { run: RUN, subscriber: PROFILE.id, revision: PROFILE.revision };
  await begin(daemon, RUN);
  await accepted(daemon, { action: "subscribe", id: RUN, profile: PROFILE });
  await accepted(daemon, { action: "subscribe", id: RUN, profile: OPTIONAL });
  await accepted(daemon, { action: "revoke", id: RUN, subscriber: OPTIONAL.id, revision: OPTIONAL.revision });
  const publication = await publish(daemon, RUN);
  using signalStore = new SqliteSignalStore(signalsDbPath(daemon));
  const subscriber = new SignalSubscriber(tapSource(daemon, PROFILE.reader), signalStore);
  subscriber.register(fitSubscription());
  await subscriber.catchUp(address);
  const pending = subscriber.allocations({ ...address, after: 0, limit: PROFILE.retention });
  const report = { action: "annotate", id: RUN, record: evidence(publication).scan };
  const denied = await send(daemon, { ...report, role: PROFILE.reader });
  await accepted(daemon, report);
  await accepted(daemon, report);
  return { publication, pending, denied };
}

async function collectAfterRestart(
  daemon: PlainDaemon,
  { publication, pending }: { readonly publication: Publication; readonly pending: AllocationPage },
): Promise<{
  readonly revoked: unknown;
  readonly denied: unknown;
  readonly page: AllocationPage;
  readonly first: AllocationPage;
  readonly award: AllocationPage;
}> {
  using _host = open(daemon);
  using signalStore = new SqliteSignalStore(signalsDbPath(daemon));
  const address = { run: RUN, subscriber: PROFILE.id, revision: PROFILE.revision };
  const subscriber = new SignalSubscriber(tapSource(daemon, PROFILE.reader), signalStore);
  subscriber.register(fitSubscription());
  const revoked = await send(daemon, {
    action: "deltas",
    id: RUN,
    role: OPTIONAL.reader,
    subscriber: OPTIONAL.id,
    revision: OPTIONAL.revision,
    after: 0,
    limit: OPTIONAL.retention,
  });
  await subscriber.catchUp(address);
  const page = subscriber.allocations({ ...address, after: pending.through, limit: PROFILE.retention });
  const note = { action: "annotate", id: RUN, record: evidence(publication).choice };
  const denied = await send(daemon, { ...note, role: ROLE });
  await accepted(daemon, note);
  await accepted(daemon, note);
  await subscriber.catchUp(address);
  const first = subscriber.allocations({ ...address, after: page.through, limit: 1 });
  const award = subscriber.allocations({ ...address, after: first.through, limit: PROFILE.retention });
  return { revoked, denied, page, first, award };
}

test(
  "a delayed print inspection survives programHost and signals.sqlite restarts and retracts credit without changing publication",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await setup(resources);
    const inspection = await inspectBeforeRestart(daemon);
    const { publication, pending } = inspection;
    const { scan, choice } = evidence(publication);
    expect(pending.isReady).toBe(false);
    expect(pending.gaps).toMatchObject([{ reason: "missing-allocation", operation: scan.operation }]);
    expect(inspection.denied).toMatchObject({ ok: false });
    const original = await impressions(daemon, RUN);

    const { revoked, denied, page, first, award } = await collectAfterRestart(daemon, inspection);
    expect(revoked).toMatchObject({ ok: false });
    expect(denied).toMatchObject({ ok: false });
    expect(page.changes).toMatchObject([
      { sign: 1, kind: "label", label: "clipped" },
      { sign: 1, kind: "exclusion", reason: "missing-decision" },
    ]);
    expect(first.changes).toMatchObject([{ sign: -1, kind: "exclusion" }]);
    expect(award.isReady).toBe(true);
    expect(award.changes).toMatchObject([allocation(evidence(publication))]);
    expect(JSON.stringify(award)).not.toContain(publication.print.receipt.application);

    using _host = open(daemon);
    using signalStore = new SqliteSignalStore(signalsDbPath(daemon));
    const address = { run: RUN, subscriber: PROFILE.id, revision: PROFILE.revision };
    const subscriber = new SignalSubscriber(tapSource(daemon, PROFILE.reader), signalStore);
    subscriber.register(fitSubscription());
    await accepted(daemon, {
      action: "annotate",
      id: RUN,
      record: { ...scan, fields: { ...scan.fields, fits: !scan.fields.fits } },
    });
    await subscriber.catchUp(address);
    const correction = subscriber.allocations({ ...address, after: award.through, limit: PROFILE.retention });
    expect(correction.isReady).toBe(false);
    expect(correction.gaps).toContainEqual({ reason: "disputed" });
    expect(correction.changes.filter(({ kind }) => kind === "allocation")).toMatchObject([
      { id: award.changes[0]?.id, sign: -1, value: 0 },
    ]);
    await accepted(daemon, { action: "annotate", id: RUN, record: choice });
    await accepted(daemon, { action: "annotate", id: RUN, record: scan });
    await subscriber.catchUp(address);
    expect(
      subscriber.allocations({ ...address, after: correction.through, limit: PROFILE.retention }),
    ).toMatchObject({ isReady: false, changes: [], head: correction.head });
    expect(await accepted(daemon, { action: "replay", id: RUN })).toEqual(
      publication.history.entries.at(-1)?.cut,
    );
    expect(await impressions(daemon, RUN)).toEqual(original);
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);
