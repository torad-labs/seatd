import { expect, it } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { episode, waiting } from "./_console-waiting.ts";
import { replayDirectory } from "./adapters/host-files/program-files.adapter.ts";
import { consoleReader } from "./adapters/sqlite/console-reader.sqlite.ts";
import { ReactionStore } from "./adapters/sqlite/reactions.sqlite.ts";
import { initializeJournal } from "./adapters/sqlite/schema.sqlite.ts";
import { WorkflowStore } from "./adapters/sqlite/workflows.sqlite.ts";
import { startConsole } from "./console.ts";
import { binding, run } from "./run/_claim-fixture.ts";
import { HOST_TOKEN, standIn } from "./run/_daemon-stand-in.ts";
import type { AwakeableRecord } from "./run/reactions.types.ts";

const OK = 200;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const CONFLICT = 409;
const SERVICE_UNAVAILABLE = 503;
const test: typeof it.serial = it.serial;
const roleToken = "b".repeat(HOST_TOKEN.length);
const id = "shipment7";
const REVISION = 3;
const address: JsonObject = { run: id, decision: "route", revision: REVISION, checkpoint: "fixed" };
const menu: JsonObject = { ...address, options: ["yes", "no"], context: { ready: false } };
const selection: JsonObject = { ...address, option: "yes" };

function reply(payload: JsonValue): Promise<JsonObject> {
  if (!isJsonObjectValue(payload)) {
    throw new Error("Missing request");
  }
  const { role, token, action } = payload;
  if (role === undefined && token === HOST_TOKEN && (action === "inventory" || action === "cancel")) {
    return Promise.resolve({ private: token });
  }
  if (role === "editor" && token === roleToken && payload.id === id) {
    if (action === "menu") {
      return Promise.resolve(menu);
    }
    if (
      action === "select" &&
      isJsonObjectValue(payload.selection) &&
      payload.selection.revision === REVISION
    ) {
      return Promise.resolve({ accepted: true, revision: REVISION });
    }
  }
  throw new Error(`Refused ${roleToken}`);
}

function daemon(root: string, kind = "host"): Disposable {
  return standIn(root, [MANAGED_CAPABILITY.peerAuthority, "whoami-kind"], {
    undefined: () => ({ ok: true, result: { seat: kind, kind } }),
    program: reply,
  });
}

function auth(url: URL): Record<string, string> {
  return { authorization: `Bearer ${url.hash.slice(1)}` };
}

function post(url: URL, body: JsonObject, origin = url.origin): Promise<Response> {
  return fetch(new URL("/action", url), {
    method: "POST",
    headers: { ...auth(url), origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("an explicit private root and a live host principal are required", async () => {
  using dir = replayDirectory();
  await expect(startConsole([])).rejects.toThrow("Usage");
  await expect(startConsole(["."])).rejects.toThrow("Usage");
  using _service = daemon(dir.path, "seat");
  await expect(startConsole([dir.path])).rejects.toThrow("owner");
  expect(await Bun.file(`${dir.path}/workflows.sqlite`).exists()).toBe(false);
});

test("only the shell is public; a reader follows daemon restarts without writing to the journal", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  initializeJournal(store.db);
  using db = consoleReader(dir.path);
  expect(() => db.run("DELETE FROM reaction_runs")).toThrow();
  using first = new DisposableStack();
  first.use(daemon(dir.path));
  await using session = await startConsole([dir.path]);
  const url = new URL(session.url.href);
  const page = await fetch(url);
  expect(page.status).toBe(OK);
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(await page.text()).not.toContain(url.hash.slice(1));
  const api = new URL("/api", url);
  expect((await fetch(api)).status).toBe(UNAUTHORIZED);
  expect((await fetch(api, { headers: { ...auth(url), host: "wrong.invalid" } })).status).toBe(FORBIDDEN);
  const get = (): Promise<Response> => fetch(api, { headers: auth(url) });
  expect(await (await get()).json()).toMatchObject({ runs: [], more: false });
  first.dispose();
  expect((await get()).status).toBe(SERVICE_UNAVAILABLE);
  using _second = daemon(dir.path);
  expect(await (await get()).json()).toMatchObject({ runs: [], more: false });
});

test("same-origin actions keep role decisions separate from host cancellation", async () => {
  using dir = replayDirectory();
  using _store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  using _service = daemon(dir.path);
  await Bun.write(`${dir.path}/editor.token`, roleToken);
  await using session = await startConsole([dir.path, "editor"]);
  const url = new URL(session.url.href);
  const cancel: JsonObject = { action: "cancel", id };
  expect((await post(url, cancel, "https://wrong.invalid")).status).toBe(FORBIDDEN);
  expect((await post(url, { ...cancel, role: "host" })).status).toBe(BAD_REQUEST);
  expect((await post(url, { action: "run", id })).status).toBe(BAD_REQUEST);
  expect(await (await post(url, { action: "menu", id })).json()).toEqual(menu);
  const select: JsonObject = { action: "select", id, selection };
  expect((await post(url, { ...select, id: "different" })).status).toBe(BAD_REQUEST);
  const stale = await post(url, { ...select, selection: { ...selection, revision: 2 } });
  expect(stale.status).toBe(CONFLICT);
  expect(await stale.text()).not.toContain(roleToken);
  expect(await (await post(url, select)).json()).toEqual({ accepted: true, revision: REVISION });
  expect(await (await post(url, cancel)).json()).toEqual({ accepted: true });
});

const name: string = binding.child;
const targets: JsonObject = { action: "targets", id: run };
const features: readonly string[] = [
  MANAGED_CAPABILITY.peerAuthority,
  ...["whoami-kind", "seat-done", "seat-messaging"],
];

function liveSeat({ seat }: JsonObject): JsonObject {
  if (seat === name) {
    return { ok: true, result: { seat, episode, state: "running" } };
  }
  return { ok: true, result: { seat: "host", kind: "host" } };
}

async function overview(url: URL): Promise<unknown> {
  return await (await fetch(new URL("/api", url), { headers: auth(url) })).json();
}

function callbacksOf(journal: ReactionStore): readonly AwakeableRecord[] {
  return Object.values(journal.read(run).cut.awakeables ?? {});
}

/** Wakes the run with `payload`, as the daemon does for the callback of `token`. */
function resolveCallback(journal: ReactionStore, token: string, payload: { readonly note: string }): void {
  journal.commit(run, journal.read(run).revision, {
    input: { kind: "awake", token, payload },
    at: Date.now(),
  });
}

test("only the current callback can be resolved and its token stays on the host", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  waiting(store, dir.path);
  const journal = new ReactionStore(store);
  const [wake] = callbacksOf(journal);
  if (!wake) {
    throw new Error("Missing pending callback");
  }
  const { port, epoch, deadline } = wake;
  using _service = standIn(dir.path, features, {
    undefined: liveSeat,
    program: (body: JsonValue) => {
      if (
        isJsonObjectValue(body) &&
        body.role === undefined &&
        body.token === HOST_TOKEN &&
        body.action === "awakeable" &&
        body.id === run &&
        typeof body.awakeableId === "string" &&
        isJsonObjectValue(body.payload) &&
        typeof body.payload.note === "string"
      ) {
        resolveCallback(journal, body.awakeableId, { note: body.payload.note });
        return Promise.resolve({ token: wake.token, private: HOST_TOKEN });
      }
      return reply(body);
    },
  });
  await Bun.write(`${dir.path}/editor.token`, roleToken);
  await using session = await startConsole([dir.path, "editor"]);
  const url = new URL(session.url.href);
  expect(await overview(url)).toMatchObject({ overview: { needsYou: 1, running: 0 } });
  expect(await (await post(url, targets)).json()).toEqual({
    callbacks: [{ port, epoch, occurrence: 1, deadline }],
    seats: [{ name, episode }],
  });
  const resolve: JsonObject = { action: "resolve", id: run, port, epoch, payload: { note: "ready" } };
  expect((await post(url, { ...resolve, token: wake.token })).status).toBe(BAD_REQUEST);
  expect((await post(url, { ...resolve, callbackToken: wake.token })).status).toBe(BAD_REQUEST);
  expect((await post(url, { ...resolve, payload: [] })).status).toBe(BAD_REQUEST);
  expect((await post(url, { ...resolve, epoch: epoch + 1 })).status).toBe(CONFLICT);
  expect((await post(url, { ...resolve, occurrence: 2 })).status).toBe(CONFLICT);
  expect((await post(url, { ...resolve, id })).status).toBe(CONFLICT);
  const first = { ...resolve, occurrence: 1, payload: { note: "again" } };
  expect(await (await post(url, first)).json()).toEqual({ accepted: true });
  expect(await (await post(url, targets)).json()).toMatchObject({
    callbacks: [{ port, epoch, occurrence: 2 }],
  });
  expect((await post(url, first)).status).toBe(CONFLICT);
  expect(await (await post(url, { ...resolve, occurrence: 2 })).json()).toEqual({ accepted: true });
  expect(callbacksOf(journal).find((entry) => entry.payload?.note === "ready")).toMatchObject({
    status: "resolved",
    payload: resolve.payload,
  });
  expect((await post(url, resolve)).status).toBe(CONFLICT);
  expect(await (await post(url, targets)).json()).toEqual({ callbacks: [], seats: [] });
  expect(await overview(url)).toMatchObject({ overview: { needsYou: 0 } });
});

test("outbox delivery is pinned to the live run episode, never a name or its replacement", async () => {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  waiting(store, dir.path);
  let current = episode;
  const inbox: string[] = [];
  using _service = standIn(dir.path, features, {
    program: reply,
    undefined: ({ seat, text }: JsonObject) => {
      if (typeof text === "string") {
        if (seat !== current) {
          return { ok: false, error: "SEAT_UNKNOWN", reason: HOST_TOKEN };
        }
        inbox.push(text);
        return { ok: true, result: { messageId: "sent", state: "queued", private: HOST_TOKEN } };
      }
      if (seat === name) {
        return { ok: true, result: { seat, episode: current, state: "running" } };
      }
      return { ok: true, result: { seat: "host", kind: "host" } };
    },
  });
  await using session = await startConsole([dir.path]);
  const url = new URL(session.url.href);
  const send: JsonObject = { action: "send", id: run, name, episode, text: "hello" };
  expect((await post(url, { ...send, name: "unrelated" })).status).toBe(CONFLICT);
  expect((await post(url, { ...send, id })).status).toBe(CONFLICT);
  expect((await post(url, { ...send, episode: name })).status).toBe(BAD_REQUEST);
  expect((await post(url, { ...send, text: " " })).status).toBe(BAD_REQUEST);
  expect(await (await post(url, send)).json()).toEqual({
    accepted: true,
    messageId: "sent",
    state: "queued",
  });
  current = "seat_18";
  expect(await (await post(url, targets)).json()).toMatchObject({ seats: [] });
  expect((await post(url, send)).status).toBe(CONFLICT);
  expect((await post(url, { ...send, episode: current })).status).toBe(CONFLICT);
  expect(inbox).toEqual(["hello"]);
});
