import { expect, it } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "./adapters/host-files/program-files.adapter.ts";
import { consoleReader } from "./adapters/sqlite/console-reader.sqlite.ts";
import { reactions } from "./adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "./adapters/sqlite/workflows.sqlite.ts";
import { startConsole } from "./console.ts";
import { HOST_TOKEN, standIn } from "./run/_daemon-stand-in.ts";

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
  reactions(store);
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
  expect(await (await get()).json()).toEqual({ runs: [], more: false });
  first.dispose();
  expect((await get()).status).toBe(SERVICE_UNAVAILABLE);
  using _second = daemon(dir.path);
  expect(await (await get()).json()).toEqual({ runs: [], more: false });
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
