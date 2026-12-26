import { expect, test } from "bun:test";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Allocations } from "../src/adapters/sqlite/allocations.sqlite.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import { accepted, CYLINDER_SERIAL, LIMIT_MS, open, send } from "./_observer.ts";
import {
  begin,
  CHECKPOINT,
  control,
  impressions,
  type Publication,
  publish,
  ROLE,
  setup,
} from "./_signals.ts";

type Page = ReturnType<Allocations["page"]>;
const RUN = "observed";
const FIT = "annotation.fields.fits";
const PROFILE: TapProfile = {
  id: "inspection",
  revision: 1,
  reader: "analyst",
  retention: 64,
  fields: [
    FIT,
    "operation",
    "annotation.fields.id",
    "annotation.fields.actor",
    "annotation.fields.role",
    "annotation.fields.checkpoint",
  ],
  signals: [
    {
      id: "fit",
      source: "annotation",
      kind: "scan",
      action: "publish",
      field: FIT,
      units: "labels",
      values: [
        { when: true, label: "complete", value: 1 },
        { when: false, label: "clipped", value: 0 },
      ],
      decision: { kind: "choice", role: ROLE, checkpoint: CHECKPOINT },
      required: true,
    },
  ],
};
const OPTIONAL: TapProfile = {
  ...PROFILE,
  id: "proofs",
  fields: ["receipt.outcome"],
  signals: [
    {
      id: "draft",
      source: "receipt",
      action: "typeset",
      field: "receipt.outcome",
      units: "drafts",
      values: [{ when: "prepared", label: "prepared" }],
    },
  ],
};
interface Query extends Readonly<Record<string, unknown>> {
  readonly action: string;
  readonly role: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly after: number;
  readonly limit: number;
}
const READ: Query = {
  action: "allocations",
  role: PROFILE.reader,
  subscriber: PROFILE.id,
  revision: PROFILE.revision,
  after: 0,
  limit: PROFILE.retention,
};
const SECOND: Query = { ...READ, subscriber: OPTIONAL.id };

test(
  "revoking an optional subscriber leaves printer output and control history unchanged",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await setup(resources);
    using _host = open(daemon);
    expect(await begin(daemon, "plain")).toMatchObject({ cut: { phase: "choosing" } });
    const baseline = await publish(daemon, "plain");
    expect(await begin(daemon, RUN)).toMatchObject({ cut: { phase: "choosing" } });
    await accepted(daemon, { action: "subscribe", profile: PROFILE });
    await accepted(daemon, { action: "subscribe", profile: OPTIONAL });
    const page = await accepted<Page>(daemon, SECOND);
    expect(page.changes).toMatchObject([{ kind: "label", sign: 1, label: "prepared" }]);
    expect(await send(daemon, { ...READ, role: ROLE })).toMatchObject({ ok: false });
    expect(await send(daemon, { ...READ, id: "plain" })).toMatchObject({ ok: false });
    expect(await send(daemon, { ...READ, revision: PROFILE.revision + 1 })).toMatchObject({ ok: false });
    await accepted(daemon, { action: "revoke", subscriber: OPTIONAL.id, revision: OPTIONAL.revision });
    expect(await send(daemon, SECOND)).toMatchObject({ ok: false });
    const publication = await publish(daemon, RUN);
    expect(control(publication.history)).toEqual(control(baseline.history));
    for (const { menu, result, choices, selection, native, print, applied } of [baseline, publication]) {
      expect(menu.context).toEqual({ wide: true });
      expect(result).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
      expect(choices).toEqual([{ actor: ROLE, selection }]);
      expect(native.map(({ receipt }) => receipt.outcome)).toEqual(["prepared", "printed"]);
      expect(print.receipt.request.action).toBe("publish");
      expect(JSON.parse(print.receipt.request.payload)).toMatchObject({ arguments: { wide: false } });
      expect(print.paper).toBe("private");
      expect(applied).toEqual(native.map(({ receipt }) => receipt));
    }
  },
  LIMIT_MS,
);

interface Note<T> {
  readonly operation: string;
  readonly version: number;
  readonly key: string;
  readonly kind: string;
  readonly fields: T;
}
interface Recipient {
  readonly id: string;
  readonly actor: string;
  readonly role: string;
  readonly checkpoint: string;
}
interface Evidence {
  readonly scan: Note<Record<"fits", boolean> & { internal: string }>;
  readonly choice: Note<Recipient>;
  readonly recipient: Recipient;
}

function evidence({ print, selection }: Publication): Evidence {
  const { operation, inputVersion: version } = print.receipt.request;
  const subject = { operation, version, key: "impression" };
  const fields = { fits: print.paper === CYLINDER_SERIAL, internal: CYLINDER_SERIAL };
  const scan = { ...subject, kind: "scan", fields };
  const { decision, revision, checkpoint } = selection;
  const recipient = { id: `${decision}:${revision}`, actor: ROLE, role: ROLE, checkpoint };
  const choice = { ...subject, kind: "choice", fields: recipient };
  return { scan, choice, recipient };
}

interface Inspection {
  readonly publication: Publication;
  readonly pending: Page;
  readonly denied: unknown;
}

async function inspect(daemon: PlainDaemon): Promise<Inspection> {
  using _host = open(daemon);
  await begin(daemon, RUN);
  await accepted(daemon, { action: "subscribe", profile: PROFILE });
  await accepted(daemon, { action: "subscribe", profile: OPTIONAL });
  await accepted(daemon, { action: "revoke", subscriber: OPTIONAL.id, revision: OPTIONAL.revision });
  const publication = await publish(daemon, RUN);
  const pending = await accepted<Page>(daemon, READ);
  const report = { action: "annotate", record: evidence(publication).scan };
  const denied = await send(daemon, { ...report, role: PROFILE.reader });
  await accepted(daemon, report);
  await accepted(daemon, report);
  return { publication, pending, denied };
}

interface Collection {
  readonly revoked: unknown;
  readonly denied: unknown;
  readonly page: Page;
  readonly first: Page;
  readonly award: Page;
}

async function collect(daemon: PlainDaemon, { publication, pending }: Inspection): Promise<Collection> {
  using _host = open(daemon);
  const revoked = await send(daemon, SECOND);
  const page = await accepted<Page>(daemon, { ...READ, after: pending.through });
  const note = { action: "annotate", record: evidence(publication).choice };
  const denied = await send(daemon, { ...note, role: ROLE });
  await accepted(daemon, note);
  await accepted(daemon, note);
  const first = await accepted<Page>(daemon, { ...READ, after: page.through, limit: 1 });
  const award = await accepted<Page>(daemon, { ...READ, after: first.through });
  return { revoked, denied, page, first, award };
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

test(
  "a delayed print inspection survives restart and retracts credit without changing publication",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await setup(resources);
    const inspection = await inspect(daemon);
    const { publication, pending } = inspection;
    const { scan, choice } = evidence(publication);
    expect(pending.ready).toBe(false);
    expect(pending.changes).toEqual([]);
    expect(pending.gaps).toMatchObject([{ reason: "missing-allocation", operation: scan.operation }]);
    expect(inspection.denied).toMatchObject({ ok: false });
    const original = await impressions(daemon, RUN);
    const { revoked, denied, page, first, award } = await collect(daemon, inspection);
    expect(revoked).toMatchObject({ ok: false });
    expect(page.ready).toBe(false);
    expect(page.changes).toMatchObject([
      { sign: 1, kind: "label", label: "clipped" },
      { sign: 1, kind: "exclusion", reason: "missing-decision" },
    ]);
    expect(denied).toMatchObject({ ok: false });
    expect(first.changes).toMatchObject([{ sign: -1, kind: "exclusion" }]);
    expect(first.through).toBeLessThan(first.head);
    expect(award.through).toBe(award.head);
    expect(award.ready).toBe(true);
    expect(award.gaps).toEqual([]);
    expect(award.changes).toMatchObject([allocation(evidence(publication))]);
    expect(JSON.stringify(award)).not.toContain(publication.print.receipt.application);
    using _host = open(daemon);
    await accepted(daemon, { action: "annotate", record: choice });
    const query = { ...READ, after: award.through };
    expect(await accepted(daemon, query)).toMatchObject({ ready: true, changes: [] });
    const record = { ...scan, fields: { ...scan.fields, fits: !scan.fields.fits } };
    await accepted(daemon, { action: "annotate", record });
    const correction = await accepted<Page>(daemon, query);
    expect(correction.ready).toBe(false);
    expect(correction.gaps).toContainEqual({ reason: "disputed" });
    const withdrawals = correction.changes.filter(({ kind }) => kind === "allocation");
    expect(withdrawals).toMatchObject([{ id: award.changes[0]?.id, sign: -1, value: 0 }]);
    await accepted(daemon, { action: "annotate", record });
    await accepted(daemon, { action: "annotate", record: scan });
    const end = await accepted<Page>(daemon, { ...READ, after: correction.through });
    expect(end).toMatchObject({ ready: false, changes: [], head: correction.head });
    expect(await accepted(daemon, { action: "replay" })).toEqual(publication.history.entries.at(-1)?.cut);
    expect(await accepted(daemon, { action: "show" })).toMatchObject({ history: publication.history });
    expect(await impressions(daemon, RUN)).toEqual(original);
  },
  LIMIT_MS,
);
