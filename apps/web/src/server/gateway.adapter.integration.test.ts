import { expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { requestWebLink, revokeWebAccess, webStatus } from "../control/web-control-client.adapter.ts";
import { createGatewayWorld, sessionHeaders } from "./_gateway-world.adapter.ts";
import { startGateway } from "./gateway.adapter.ts";
import { MAX_BROWSER_MESSAGE_BYTES } from "./web-limits.policy.ts";

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const CLOSE_POLICY = 1008;
const CLOSE_TOO_LARGE = 1009;
const CLOSE_ABNORMAL = 1006;
const TEST_TIMEOUT_MS = 30_000;
const HISTORY_LINES = 200;
const BYTE_MAX = 255;
const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const MALFORMED_HEADER = new Uint8Array([BYTE_MAX, BYTE_MAX, BYTE_MAX, BYTE_MAX]);

test.serial(
  "pairs single-use invitations through the private socket and validates public Origin",
  async () => {
    const world = await createGatewayWorld();
    try {
      await expect(startGateway(world.options)).rejects.toThrow("already running");
      expect((await webStatus(world.rootDir)).port).toBe(world.options.port);
      for (const role of ["../host", "9x", "my_role", "seat", "attach"]) {
        await expect(requestWebLink({ rootDir: world.rootDir, role })).rejects.toThrow("Invalid daemon role");
      }
      const page = await fetch(`${world.endpoint}/`);
      expect(page.status).toBe(HTTP_OK);
      expect(page.headers.get("x-frame-options")).toBe("DENY");
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(page.headers.get("x-content-type-options")).toBe("nosniff");
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(await page.text()).toContain("Seat gateway");
      const seatPage = await fetch(`${world.endpoint}/?seat=test-seat`);
      expect(seatPage.status).toBe(HTTP_OK);
      await seatPage.text();
      const untrusted = await fetch(`${world.endpoint}/api/pair`, {
        method: "POST",
        headers: new Headers([["Origin", "https://foreign.example.test"]]),
        body: JSON.stringify({ code: "bad" }),
      });
      expect(untrusted.status).toBe(HTTP_FORBIDDEN);
      const { session, replay } = await world.pair("observer");
      expect(session.mode).toBe("watch");
      expect(replay.status).toBe(HTTP_UNAUTHORIZED);
      expect(JSON.stringify(session)).not.toContain("role-token");
      const grant = await fetch(`${world.endpoint}/api/session`, {
        headers: sessionHeaders(session.credential),
      });
      expect(await grant.json()).toEqual({ role: "observer", mode: "watch", expiresAt: session.expiresAt });
      expect((await fetch(`${world.endpoint}/api/session?credential=${session.credential}`)).status).toBe(
        HTTP_BAD_REQUEST,
      );
      const badOrigin = await fetch(`${world.endpoint}/api/terminal`, {
        headers: new Headers([
          ["Origin", "https://foreign.example.test"],
          ["Sec-WebSocket-Protocol", `seatd-v1, seatd-session.${session.credential}`],
        ]),
      });
      expect(badOrigin.status).toBe(HTTP_FORBIDDEN);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "keeps viewers separate and refuses watch input without forwarding it to the daemon",
  async () => {
    const world = await createGatewayWorld();
    try {
      const { session } = await world.pair("observer");
      const first = world.connect(session);
      const second = world.connect(session);
      expect(await first.next()).toMatchObject({ ok: true });
      expect(await second.next()).toMatchObject({ ok: true });
      expect(first.socket.protocol).toBe("seatd-v1");
      expect(world.daemon.seen.filter((payload) => isJsonObjectValue(payload) && "token" in payload)).toEqual(
        [
          { token: "test-host-role-token" },
          { token: "test-observer-role-token" },
          { token: "test-observer-role-token" },
        ],
      );
      first.send({ verb: "watch", args: { seat: "test-seat" } });
      second.send({ verb: "capture", args: { seat: "test-seat", lines: HISTORY_LINES } });
      expect(await first.next()).toMatchObject({ result: { verb: "watch" } });
      expect(await second.next()).toMatchObject({ result: { verb: "capture" } });
      first.send({ verb: "write", args: { seat: "test-seat", data: "must not be typed" } });
      expect((await first.closed()).code).toBe(CLOSE_POLICY);
      expect(
        world.daemon.seen.some((payload) => isJsonObjectValue(payload) && payload.verb === "write"),
      ).toBe(false);
      second.send({ verb: "status", args: { seat: "test-seat" } });
      expect(await second.next()).toMatchObject({ result: { verb: "status" } });
      expect(await revokeWebAccess({ rootDir: world.rootDir })).toBe(1);
      expect((await second.closed()).code).toBe(CLOSE_POLICY);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "preserves control input and daemon role authentication, then revokes only the signed-out session",
  async () => {
    const world = await createGatewayWorld();
    try {
      const { session: watch } = await world.pair("observer");
      const { session: control } = await world.pair("host", true);
      expect(control.mode).toBe("control");
      const writer = world.connect(control);
      expect(await writer.next()).toMatchObject({ ok: true });
      expect(world.daemon.seen).toContainEqual({ token: "test-host-role-token" });
      writer.send({ verb: "write", args: { seat: "test-seat", data: "literal\n$HOME;" } });
      expect(await writer.next()).toMatchObject({ result: { verb: "write" } });
      expect(world.daemon.seen).toContainEqual({
        verb: "write",
        args: { seat: "test-seat", data: "literal\n$HOME;" },
      });
      const refused = await fetch(`${world.endpoint}/api/session`, {
        method: "DELETE",
        headers: sessionHeaders(control.credential, "https://foreign.example.test"),
      });
      expect(refused.status).toBe(HTTP_FORBIDDEN);
      const deleted = await fetch(`${world.endpoint}/api/session`, {
        method: "DELETE",
        headers: sessionHeaders(control.credential),
      });
      expect(deleted.status).toBe(HTTP_OK);
      expect((await writer.closed()).code).toBe(CLOSE_POLICY);
      expect(
        (await fetch(`${world.endpoint}/api/session`, { headers: sessionHeaders(watch.credential) })).status,
      ).toBe(HTTP_OK);
      expect(await revokeWebAccess({ rootDir: world.rootDir })).toBe(1);
      expect(
        (await fetch(`${world.endpoint}/api/session`, { headers: sessionHeaders(watch.credential) })).status,
      ).toBe(HTTP_UNAUTHORIZED);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "a browser control grant cannot use the gateway's host token for host-only operations",
  async () => {
    const world = await createGatewayWorld();
    try {
      const { session } = await world.pair("host", true);
      world.daemon.seen.length = 0;
      for (const request of [
        { verb: "logOutput", args: { seat: "test-seat", path: "/tmp/browser.log" } },
        { verb: "spawn", args: { seat: "new-seat", outputLog: "/tmp/browser.log" } },
        { verb: "pipeSpawn", args: {} },
        { verb: "pipeReport", args: { seat: "test-seat" } },
        { verb: "pipeInput", args: { seat: "test-seat" } },
        { verb: "managedPipe", args: { op: "peerAuthority", pid: 1, start: "1" } },
        { verb: "taskSignals", args: { seat: "test-seat", action: "disable" } },
        { verb: "attemptLeases", args: { action: "inspect" } },
        { verb: "spawnIsolated", args: {} },
        { verb: "isolationStatus", args: {} },
        { verb: "isolationReconcile", args: {} },
      ] as const) {
        const control = world.connect(session);
        expect(await control.next()).toMatchObject({ ok: true });
        control.send(request);
        expect((await control.closed()).code).toBe(CLOSE_POLICY);
        expect(
          world.daemon.seen.some((payload) => isJsonObjectValue(payload) && payload.verb === request.verb),
        ).toBe(false);
      }
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "closes malformed framed input and every watch attach, raw or viewport, without forwarding them",
  async () => {
    const world = await createGatewayWorld();
    try {
      const { session } = await world.pair("host");
      const malformed = world.connect(session);
      expect(await malformed.next()).toMatchObject({ ok: true });
      malformed.socket.send(MALFORMED_HEADER);
      expect((await malformed.closed()).code).toBe(CLOSE_POLICY);
      const viewport = world.connect(session);
      expect(await viewport.next()).toMatchObject({ ok: true });
      viewport.send({ verb: "attach", args: { seat: "test-seat", viewport: { cols: 400, rows: 200 } } });
      expect((await viewport.closed()).code).toBe(CLOSE_POLICY);
      const raw = world.connect(session);
      expect(await raw.next()).toMatchObject({ ok: true });
      raw.send({ verb: "attach", args: { seat: "test-seat" } });
      expect((await raw.closed()).code).toBe(CLOSE_POLICY);
      expect(
        world.daemon.seen.some((payload) => isJsonObjectValue(payload) && payload.verb === "attach"),
      ).toBe(false);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "closes a browser message larger than the largest frame the protocol allows",
  async () => {
    const world = await createGatewayWorld();
    try {
      const { session } = await world.pair("host");
      const oversized = world.connect(session);
      expect(await oversized.next()).toMatchObject({ ok: true });
      oversized.socket.send(new Uint8Array(MAX_BROWSER_MESSAGE_BYTES + 1));
      // The server drops the socket as it reads the oversized message, so the browser may see 1006 for the 1009.
      expect([CLOSE_TOO_LARGE, CLOSE_ABNORMAL]).toContain((await oversized.closed()).code);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "refuses a symlinked daemon root or symlinked web.sock without following or deleting targets",
  async () => {
    const world = await createGatewayWorld();
    const scratch = `/tmp/seatd-web-symlink-${crypto.randomUUID()}`;
    try {
      await Bun.$`/bin/mkdir -m 0700 -p ${scratch}/real-root`.quiet();
      const linkedRoot = `${scratch}/linked-root`;
      await Bun.$`ln -s ${scratch}/real-root ${linkedRoot}`.quiet();
      await expect(startGateway({ ...world.options, rootDir: linkedRoot })).rejects.toThrow(
        "0700 daemon root",
      );

      const victim = `${scratch}/victim`;
      await Bun.write(victim, "keep");
      await Bun.$`ln -s ${victim} ${scratch}/real-root/web.sock`.quiet();
      await expect(startGateway({ ...world.options, rootDir: `${scratch}/real-root` })).rejects.toThrow(
        "Refusing to replace the web management path",
      );
      expect(await Bun.file(victim).text()).toBe("keep");
    } finally {
      await world.stop();
      await Bun.$`rm -rf ${scratch}`.quiet();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "the management socket is owner-only, whatever umask the gateway was started under",
  async () => {
    const world = await createGatewayWorld();
    try {
      const socket = await Bun.file(`${world.options.rootDir}/web.sock`).stat();
      expect(socket.isSocket()).toBe(true);
      expect(socket.mode % PERMISSION_BITS).toBe(OWNER_ONLY);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);

test.serial(
  "a scoped management peer cannot issue invitations or revoke another viewer",
  async () => {
    const world = await createGatewayWorld();
    try {
      const { session } = await world.pair("observer");
      world.daemon.scopedPid = process.pid;
      const { rootDir } = world;
      for (const isControl of [false, true]) {
        await expect(requestWebLink({ rootDir, role: "host", isControl })).rejects.toThrow("unscoped");
      }
      await expect(revokeWebAccess({ rootDir })).rejects.toThrow("unscoped");
      const grant = await fetch(`${world.endpoint}/api/session`, {
        headers: sessionHeaders(session.credential),
      });
      expect(grant.status).toBe(HTTP_OK);
      world.daemon.scopedPid = undefined;
      expect(await revokeWebAccess({ rootDir })).toBe(1);
    } finally {
      await world.stop();
    }
  },
  TEST_TIMEOUT_MS,
);
