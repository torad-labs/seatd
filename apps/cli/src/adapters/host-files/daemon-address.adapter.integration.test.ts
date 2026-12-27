import { expect, test } from "bun:test";
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { connectToDaemon as connectFromRoot } from "@seatd/client/fleet-connection";
import { connectToDaemon } from "../../cli/fleet-connection.adapter.ts";
import { startWaitDaemon } from "../../commands/_wait-daemon.ts";
import { addressFiles, daemonSocket } from "./daemon-address.adapter.ts";

const PRIVATE = 0o600;
const SHARED = 0o644;
const SHARED_DIRECTORY = 0o755;
const TOKEN_BYTES = 32;
const TOKEN = "ab".repeat(TOKEN_BYTES);

function place(resources: DisposableStack): string {
  const root = mkdtempSync("/tmp/seatd-address-");
  resources.defer(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function announce(root: string, path: string): Promise<string> {
  chmodSync(path, PRIVATE);
  const { dev, ino } = lstatSync(path, { bigint: true });
  const file = `${root}/program-address.json`;
  await Bun.write(file, JSON.stringify({ path, identity: `${dev}:${ino}` }));
  chmodSync(file, PRIVATE);
  return file;
}

test("the CLI follows the root's sealed socket and observes a new publication", async () => {
  using resources = new DisposableStack();
  const root = place(resources);
  await Bun.write(`${root}/host.token`, TOKEN);
  expect(daemonSocket(root)).toEqual({ ok: true, value: `${root}/seatd.sock` });
  const first = `${root}/one`;
  const second = `${root}/two`;
  resources.defer(startWaitDaemon(first).stop);
  resources.defer(startWaitDaemon(second).stop);
  await announce(root, first);
  const connected = await connectToDaemon({ rootFlag: root, env: {} });
  if (connected.ok) {
    connected.value.close();
  }
  expect(connected.ok).toBe(true);
  await announce(root, second);
  expect(daemonSocket(root)).toEqual({ ok: true, value: second });
});

test("a stale record cannot fall back to a listening default, but an explicit path still wins", async () => {
  using resources = new DisposableStack();
  const root = place(resources);
  const socketPath = `${root}/seatd.sock`;
  resources.defer(startWaitDaemon(socketPath).stop);
  await Bun.write(`${root}/host.token`, TOKEN);
  const file = await announce(root, socketPath);
  await Bun.write(file, JSON.stringify({ path: socketPath, identity: "replaced" }));
  const input = { rootFlag: root, env: {} };
  expect(await connectToDaemon(input)).toMatchObject({
    ok: false,
    error: { reason: expect.stringContaining("Program socket changed") },
  });
  const explicit = await connectFromRoot({ ...input, addressFiles, socketPath });
  if (explicit.ok) {
    explicit.value.close();
  }
  expect(explicit.ok).toBe(true);
});

test("discovery rejects shared sockets, linked or shared records and a shared root", async () => {
  using resources = new DisposableStack();
  const root = place(resources);
  const socket = `${root}/custom`;
  resources.defer(startWaitDaemon(socket).stop);
  const file = await announce(root, socket);
  chmodSync(socket, SHARED);
  expect(daemonSocket(root).ok).toBe(false);
  chmodSync(socket, PRIVATE);
  chmodSync(file, SHARED);
  expect(daemonSocket(root).ok).toBe(false);
  chmodSync(file, PRIVATE);
  const other = `${root}/other`;
  linkSync(file, other);
  expect(daemonSocket(root).ok).toBe(false);
  unlinkSync(file);
  symlinkSync(other, file);
  expect(daemonSocket(root).ok).toBe(false);
  unlinkSync(file);
  await Bun.write(file, "not JSON");
  chmodSync(file, PRIVATE);
  expect(daemonSocket(root).ok).toBe(false);
  await announce(root, socket);
  chmodSync(root, SHARED_DIRECTORY);
  expect(daemonSocket(root).ok).toBe(false);
});
