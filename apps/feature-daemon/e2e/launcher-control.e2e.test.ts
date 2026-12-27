import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { privateKeyText } from "@seatd/host/private-channel";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { sqliteLaunchers } from "#adapters/sqlite/launcher.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { LaunchLineage } from "#kernel/launcher.repository.ts";
import { createCleanups } from "./_cleanups.ts";
import type { BootedDaemon } from "./_harness.ts";
import { type Controller, controllers } from "./_launcher-channel.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { frameObject } from "./_raw-frames.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const controller = controllers(cleanups);
const alias = "renamed";
const seat = "shared-control";
test("a wrapped program holding the authenticated descriptor and seat token cannot speak for its launcher", async () => {
  const daemon = await cleanups.startDaemon();
  const secret = privateKeyText();
  const owner = await controller(daemon.root.config.socketPath, daemon.hostToken, secret);
  const launch = { seat, provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [] };
  const {
    result: { token, scope },
  } = await owner.request("pipeSpawn", launch);
  if (typeof token !== "string") {
    throw new Error("missing plan token");
  }
  // cat's stdout is a duplicate of the authenticated socket, not a second connection.
  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: owner.fd });
  cleanups.add(async () => {
    await child.stdin.end();
    await child.exited;
  });
  const { pid } = child;
  const start = await owner.request("pipeReport", { seat, token, pid, event: "started" });
  const adoption = {
    ...launch,
    adopt: { pid, token, ...(scope !== undefined && { scope }) },
  };

  expect(
    (
      await daemon.host.call("seatRename", {
        args: { seat, to: alias },
        read: () => ({ ok: true, value: true }),
      })
    ).ok,
  ).toBe(true);
  const attempts = [
    frameObject({ verb: "pipeInput", args: { seat: alias, token } }),
    frameObject({ verb: "pipeReport", args: { seat: alias, token, event: "exited", code: 0 } }),
    start.frame,
    frameObject({ verb: "pipeSpawn", args: adoption }),
    frameObject({ verb: "pipeReport", args: { seat, token, event: "exited", code: 0 } }),
    frameObject({ verb: "pipeInput", args: { seat, token } }),
    frameObject({
      verb: "fleetMeter",
      args: { seat, token, pid, questions: 0, isMetered: true, isTurnOpen: false, results: 0 },
    }),
  ];
  for (const frame of attempts) {
    child.stdin.write(frame);
    await child.stdin.flush();
    expect(await owner.next()).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  }
  const other = await daemon.connect(token);
  cleanups.add(() => other.close());
  expect(
    await other.call("pipeSpawn", { args: adoption, read: () => ({ ok: true, value: true }) }),
  ).toMatchObject({ ok: false });
  const rejoined = await controller(daemon.root.config.socketPath, daemon.hostToken, secret);
  expect((await rejoined.request("pipeSpawn", adoption)).result.token).toBe(token);
  await replaceChild(owner, rejoined, token);
});

async function replaceChild(owner: Controller, rejoined: Controller, token: string): Promise<void> {
  const next = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  cleanups.add(async () => {
    await next.stdin.end();
    await next.exited;
  });
  await rejoined.request("pipeReport", { seat, token, event: "replacing", replacement: 1 });
  await rejoined.request(
    "pipeReport",
    { seat, token, event: "replaced", replacement: 1, pid: next.pid },
    { generation: 1 },
  );
  // The other connection still has the last generation when the replacement acknowledgement is lost.
  await expect(owner.request("pipeInput", { seat, token })).rejects.toThrow("launcher generation changed");
  await rejoined.request("pipeReport", { seat, token, event: "exited", code: 0 }, { generation: 1 });
}

test("a new legacy launch can report after a protected plan of the same name failed", async () => {
  const daemon = await cleanups.startDaemon();
  const legacyName = "reusable";
  const owner = await controller(daemon.root.config.socketPath, daemon.hostToken, privateKeyText());
  const args = { seat: legacyName, provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [] };
  const { result } = await owner.request("pipeSpawn", args);
  await owner.request("pipeReport", {
    seat: legacyName,
    token: result.token ?? "",
    event: "failed",
    reason: "program unavailable",
  });
  const plan = await daemon.host.call("pipeSpawn", {
    args,
    read: (value: JsonObject[keyof JsonObject]) => ({ ok: true, value }),
  });
  if (!(plan.ok && isJsonObjectValue(plan.value))) {
    throw new Error("second launch refused");
  }
  const reported = await daemon.host.call("pipeReport", {
    args: { seat: legacyName, token: plan.value.token ?? "", event: "failed", reason: "program unavailable" },
    read: () => ({ ok: true, value: true }),
  });
  expect(reported.ok).toBe(true);
});

interface ReconnectingChild {
  readonly pid: number;
  reconnect(daemon: BootedDaemon, adoption: JsonObject): Promise<void>;
  finish(): Promise<void>;
}

function reconnectingChild(): ReconnectingChild {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/_reconnecting-child.ts`], {
    stdin: "pipe",
    stdout: "pipe",
  });
  const reader = child.stdout.getReader();
  cleanups.add(async () => {
    child.kill();
    await child.exited;
  });
  return {
    pid: child.pid,
    async finish(): Promise<void> {
      await child.stdin.end();
      expect(await child.exited).toBe(0);
    },
    async reconnect(daemon: BootedDaemon, adoption: JsonObject): Promise<void> {
      const request = { socketPath: daemon.root.config.socketPath, token: daemon.hostToken, adoption };
      child.stdin.write(`${JSON.stringify(request)}\n`);
      await child.stdin.flush();
      const result = new TextDecoder().decode((await reader.read()).value);
      expect(result.trim()).toBe("PRINCIPAL_DENIED PRINCIPAL_DENIED");
    },
  };
}

function readLineage(root: string): LaunchLineage {
  using opened = openSeatdDatabase({ path: `${root}/seatd.db` });
  const launches = sqliteLaunchers(opened.database);
  const outer = launches.get("outer")?.lineage;
  const nested = launches.get("nested")?.lineage;
  if (outer === undefined || nested === undefined) {
    throw new Error("launch lineage is missing");
  }
  expect(nested.parent).toEqual(outer.realm);
  expect(nested.realm.run).toBe(outer.realm.run);
  expect(nested.realm.id).not.toBe(outer.realm.id);
  expect(nested.launch).not.toBe(outer.launch);
  expect(nested.child).not.toBe(outer.child);
  return nested;
}

test("a nested child reconnecting first cannot claim its run or a reused name", async () => {
  const rig = memoryHolderRig(cleanups);
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await rig.bootOver(home, holder);
  const parent = await controller(first.root.config.socketPath, first.hostToken, privateKeyText());
  const args = { seat: "outer", provider: "/bin/cat", workDir: home.dir, extraArgs: [] };
  const outer = (await parent.request("pipeSpawn", args)).result;
  const leader = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  const worker = reconnectingChild();
  cleanups.add(async () => {
    await leader.stdin.end();
    await leader.exited;
  });
  if (typeof outer.token !== "string") {
    throw new Error("missing parent credential");
  }
  const started = { event: "started", seat: args.seat, token: outer.token, pid: leader.pid };
  await parent.request("pipeReport", started);
  const secret = privateKeyText();
  const inner = await controller(first.root.config.socketPath, outer.token, secret);
  const nested = { ...args, seat: "nested" };
  const plan = (await inner.request("pipeSpawn", nested)).result;
  if (typeof plan.token !== "string") {
    throw new Error("missing nested credential");
  }
  await inner.request("pipeReport", { ...started, seat: nested.seat, pid: worker.pid, token: plan.token });
  const prior = readLineage(home.rootDir);
  const adoption = { ...nested, adopt: { token: plan.token, pid: worker.pid } };
  await worker.reconnect(first, adoption);
  await first.stop();
  const second = await rig.bootOver(home, holder);
  // This is the actual registered child, before either launcher has rejoined.
  await worker.reconnect(second, adoption);
  const wrong = await controller(second.root.config.socketPath, second.hostToken, privateKeyText());
  await expect(wrong.request("pipeSpawn", adoption)).rejects.toThrow("launcher not verified");
  const restored = await controller(second.root.config.socketPath, second.hostToken, secret);
  expect((await restored.request("pipeSpawn", adoption)).result.token).toBe(plan.token);
  await worker.reconnect(second, adoption);
  expect(readLineage(home.rootDir)).toEqual(prior);
  await worker.finish();
  await restored.request("pipeReport", { seat: nested.seat, token: plan.token, event: "exited", code: 0 });

  const nextSecret = privateKeyText();
  const next = await controller(second.root.config.socketPath, second.hostToken, nextSecret);
  const fresh = (await next.request("pipeSpawn", nested)).result;
  if (typeof fresh.token !== "string") {
    throw new Error("missing replacement credential");
  }
  expect(fresh.token).not.toBe(plan.token);
  const replacement = reconnectingChild();
  const report = { seat: nested.seat, token: fresh.token, pid: replacement.pid };
  await next.request("pipeReport", { ...report, event: "started" });
  const current = { ...nested, adopt: { token: fresh.token, pid: replacement.pid } };
  await second.stop();
  const third = await rig.bootOver(home, holder);
  await replacement.reconnect(third, current);
  const stale = await controller(third.root.config.socketPath, third.hostToken, secret);
  await expect(stale.request("pipeSpawn", adoption)).rejects.toThrow("launcher not verified");
  await expect(stale.request("pipeSpawn", current)).rejects.toThrow("launcher not verified");
  const resumed = await controller(third.root.config.socketPath, third.hostToken, nextSecret);
  expect((await resumed.request("pipeSpawn", current)).result.token).toBe(fresh.token);
  await replacement.finish();
  await resumed.request("pipeReport", { seat: nested.seat, token: fresh.token, event: "exited", code: 0 });
});

async function beginSwap(owner: Controller, name: string, token: string): Promise<void> {
  const previous = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
  cleanups.add(async () => {
    await previous.stdin.end();
    await previous.exited;
  });
  await owner.request("pipeReport", { seat: name, token, pid: previous.pid, event: "started" });
  await owner.request("pipeReport", { seat: name, token, event: "replacing", replacement: 1 });
}

test.each(["started", "replaced"] as const)(
  "a new child with a host credential stays scoped before and after %s",
  async (event) => {
    const daemon = await cleanups.startDaemon();
    const { socketPath } = daemon.root.config;
    const owner = await controller(socketPath, daemon.hostToken, privateKeyText());
    const name = "early-child";
    const { result } = await owner.request("pipeSpawn", {
      seat: name,
      provider: "/bin/cat",
      workDir: daemon.home.dir,
      extraArgs: [],
    });
    const code = `
    import {createSeatdClient} from "@seatd/client/seatd-client";
    const client=await createSeatdClient({socketPath:process.argv[1],token:process.env.TEST_OWNER});
    if(!client.ok){throw new Error("no connection");}
    for await (const chunk of Bun.stdin.stream()){
      const reply=await client.value.call("isolationStatus",{args:{},read:()=>({ok:true,value:true})});
      console.log(reply.ok?"ok":reply.error.error);
    }
    client.value.close();
  `;
    const generation = Number(event === "replaced");
    if (event === "replaced") {
      if (typeof result.token !== "string") {
        throw new Error("missing plan token");
      }
      await beginSwap(owner, name, result.token);
    }
    const worker = Bun.spawn([process.execPath, "-e", code, socketPath], {
      cwd: import.meta.dir,
      env: Object.fromEntries([["TEST_OWNER", daemon.hostToken]]),
      stdin: "pipe",
      stdout: "pipe",
    });
    const reader = worker.stdout.getReader();
    cleanups.add(async () => {
      await worker.stdin.end();
      await worker.exited;
    });
    const query = async (): Promise<string> => {
      worker.stdin.write("query");
      await worker.stdin.flush();
      return new TextDecoder().decode((await reader.read()).value).trim();
    };
    expect(await query()).toBe("PRINCIPAL_DENIED");
    await owner.request(
      "pipeReport",
      {
        seat: name,
        token: result.token ?? "",
        pid: worker.pid,
        event,
        replacement: generation,
      },
      { generation },
    );
    expect(await query()).toBe("PRINCIPAL_DENIED");
    expect(
      (await daemon.host.call("isolationStatus", { args: {}, read: () => ({ ok: true, value: true }) })).ok,
    ).toBe(true);
    await owner.request(
      "pipeReport",
      { seat: name, token: result.token ?? "", event: "exited", code: 0 },
      { generation },
    );
  },
);

test("a new PTY using a former pipe name does not confer the former launcher's realm", async () => {
  const daemon = await cleanups.startDaemon({ storage: "sqlite-file" });
  const { socketPath } = daemon.root.config;
  const original = await controller(socketPath, daemon.hostToken, privateKeyText());
  const args = { seat: "reused", provider: "/bin/cat", workDir: daemon.home.dir, extraArgs: [] };
  const { result } = await original.request("pipeSpawn", args);
  await original.request("pipeReport", {
    seat: args.seat,
    token: result.token ?? "",
    event: "failed",
    reason: "not started",
  });
  const pty = await daemon.host.spawn({ seat: args.seat, provider: "claude" });
  if (!pty.ok) {
    throw new Error(pty.error.reason);
  }
  const next = await controller(socketPath, pty.value.token, privateKeyText());
  const nested = { ...args, seat: "new-nested" };
  const plan = await next.request("pipeSpawn", nested);
  using opened = openSeatdDatabase({ path: `${daemon.home.rootDir}/seatd.db` });
  const launches = sqliteLaunchers(opened.database);
  expect(launches.get(nested.seat)?.lineage?.parent).toBeNull();
  await next.request("pipeReport", {
    seat: nested.seat,
    token: plan.result.token ?? "",
    event: "failed",
    reason: "not started",
  });
});
