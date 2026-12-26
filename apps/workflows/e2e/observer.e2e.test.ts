import { expect, test } from "bun:test";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import type { History, Request } from "../src/run/reactions.policy.ts";
import { accepted, CYLINDER_SERIAL, finish, fixture, LIMIT_MS, open, START, send } from "./_observer.ts";

const BAND = "annotation.fields.band";
const STATION = "annotation.fields.station";
const PROFILE: TapProfile = {
  id: "readings",
  revision: 1,
  reader: "analyst",
  fields: ["receipt.fields.stable", BAND],
  retention: 64,
};
const SMALL: TapProfile = { id: "audit", revision: 1, reader: "clerk", fields: [STATION], retention: 1 };
const ADDRESS: { subscriber: string; revision: number } = {
  subscriber: PROFILE.id,
  revision: PROFILE.revision,
};
type Query = typeof ADDRESS & { action: string; role: string; after: number; limit: number };
const READ: Query = { action: "deltas", ...ADDRESS, role: PROFILE.reader, after: 0, limit: 64 };
const AUDIT: Query = { ...READ, role: SMALL.reader, subscriber: SMALL.id };

interface Page {
  readonly through: number;
  readonly deltas: readonly { readonly fields: Record<string, string | number | boolean> }[];
  readonly gap?: unknown;
}

function decisions({ entries }: History): unknown[] {
  return entries.map(({ input, cut }) => {
    const { event, phase, selected, values, remaining, disposition, request } = cut;
    const { action, operation, payload, fingerprint } = request ?? {};
    return {
      kind: input.kind,
      event,
      phase,
      selected,
      values,
      remaining,
      disposition,
      action,
      operation,
      payload,
      fingerprint,
    };
  });
}

function report(operation: string, band: string): Record<string, unknown> {
  const fields = { band, station: "north", internal: CYLINDER_SERIAL };
  return { key: "dial", version: 1, kind: "sample", operation, fields };
}

async function observed(daemon: PlainDaemon): Promise<{ history: History; operation: string }> {
  const { dispatch } = await accepted<{ dispatch: Request }>(daemon, START);
  await accepted(daemon, { action: "subscribe", profile: PROFILE });
  const history = await finish(daemon, "observed", dispatch);
  await accepted(daemon, { action: "subscribe", profile: SMALL });
  return { history, operation: dispatch.operation };
}

test(
  "readers cannot grant access, change reports or use another reader's cursor",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    using _host = open(daemon);
    const { dispatch } = await accepted<{ dispatch: Request }>(daemon, START);
    expect(await send(daemon, { action: "subscribe", profile: PROFILE, role: "analyst" })).toMatchObject({
      ok: false,
    });
    await accepted(daemon, { action: "subscribe", profile: PROFILE });
    const record = report(dispatch.operation, "low");
    const { through } = await accepted<Page>(daemon, READ);
    const restricted = [
      { ...READ, role: "clerk" },
      { ...READ, revision: 2 },
      { action: "ack", ...ADDRESS, through, role: "clerk" },
      { action: "revoke", ...ADDRESS, role: "analyst" },
      { action: "annotate", role: "analyst", record },
      { action: "annotate", record: { ...record, operation: "unissued" } },
      { action: "show", role: "analyst" },
    ];
    const denied: unknown[] = [];
    for (const command of restricted) {
      denied.push(await send(daemon, command));
    }

    expect(denied).toMatchObject(restricted.map(() => ({ ok: false })));
  },
  LIMIT_MS,
);

async function annotate(daemon: PlainDaemon, operation: string): Promise<{ prior: Page; page: Page }> {
  const prior = await accepted<Page>(daemon, READ);
  const record = report(operation, "low");
  await accepted(daemon, { action: "annotate", record });
  await accepted(daemon, { action: "annotate", record });
  const page = await accepted<Page>(daemon, { ...READ, after: prior.through });

  return { prior, page };
}

test(
  "independent readers can lag without changing outbox decisions",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    using _host = open(daemon);
    const plain = await accepted<{ dispatch: Request }>(daemon, { ...START, id: "plain" });
    const baseline = await finish(daemon, "plain", plain.dispatch);
    const { history, operation } = await observed(daemon);
    expect(decisions(history)).toEqual(decisions(baseline));
    expect(history.entries.filter(({ input }) => input.kind === "dispatch")).toHaveLength(2);
    expect(await send(daemon, { ...READ, id: "plain" })).toMatchObject({ ok: false });
    const { prior, page } = await annotate(daemon, operation);
    expect(prior.gap).toBeUndefined();
    const readings = prior.deltas.map(({ fields }) => fields["receipt.fields.stable"]);
    expect(readings.filter((value) => value !== undefined)).toEqual([false, true]);
    expect(page.deltas).toMatchObject([{ sign: 1, operation }]);
    expect(page.deltas.map(({ fields }) => fields)).toEqual([{ [BAND]: "low" }]);
    expect(page.through).toBeGreaterThan(prior.through);
    const audit = await accepted<Page>(daemon, AUDIT);
    expect(audit.gap).toBeDefined();
    expect(audit.deltas.map(({ fields }) => fields)).toEqual([{ [STATION]: "north" }]);
    await accepted(daemon, { action: "ack", role: "analyst", ...ADDRESS, through: page.through });
    expect(await accepted(daemon, AUDIT)).toEqual(audit);
  },
  LIMIT_MS,
);

async function dispute(daemon: PlainDaemon, operation: string, after: number): Promise<[Page, Page]> {
  using _host = open(daemon);
  await accepted(daemon, { action: "annotate", record: report(operation, "high") });
  const correction = await accepted<Page>(daemon, { ...READ, after, limit: 1 });
  const disputed = await accepted<Page>(daemon, { ...READ, after: correction.through });
  return [correction, disputed];
}

test(
  "a disputed reading is withdrawn once across restarts without changing replay",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    let history: History;
    let operation: string;
    let page: Page;
    {
      using _host = open(daemon);
      ({ history, operation } = await observed(daemon));
      ({ page } = await annotate(daemon, operation));
      await accepted(daemon, { action: "ack", role: "analyst", ...ADDRESS, through: page.through });
    }
    const [correction, disputed] = await dispute(daemon, operation, page.through);
    expect(correction.deltas).toHaveLength(1);
    expect(correction.deltas).toMatchObject([{ sign: -1, operation, fields: { [BAND]: "low" } }]);
    expect(disputed.deltas).toHaveLength(1);
    expect(disputed.deltas).toMatchObject([{ sign: 1, operation, status: "disputed" }]);
    expect(disputed.deltas[0]?.fields).toEqual({});
    expect(disputed.through).toBeGreaterThan(correction.through);
    using _reopened = open(daemon);
    const after = disputed.through;
    await accepted(daemon, { action: "annotate", record: report(operation, "high") });
    await accepted(daemon, { action: "annotate", record: report(operation, "low") });
    expect(await accepted(daemon, { ...READ, after })).toMatchObject({ deltas: [], through: after });
    const record = { key: "origin", version: 1, operation, kind: "decision", fields: { band: "initial" } };
    await accepted(daemon, { action: "annotate", record });
    const last = await accepted<Page>(daemon, { ...READ, after });
    expect(last.deltas).toHaveLength(1);
    expect(last.deltas).toMatchObject([{ sign: 1, operation, fields: { [BAND]: "initial" } }]);
    await accepted(daemon, { action: "revoke", ...ADDRESS });
    expect(await send(daemon, READ)).toMatchObject({ ok: false });
    expect(await send(daemon, AUDIT)).toMatchObject({ ok: true });
    const replay = await accepted(daemon, { action: "replay" });
    expect(replay).toEqual(history.entries.at(-1)?.cut);
    expect(await accepted(daemon, { action: "replay" })).toEqual(replay);
    expect(await accepted(daemon, START)).not.toHaveProperty("dispatch");
    expect(await accepted(daemon, { action: "show" })).toMatchObject({ history });
  },
  LIMIT_MS,
);
