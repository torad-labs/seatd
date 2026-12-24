import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { launch, message, registration, request } from "../../actions-v2/_actions.ts";
import { ledgerContract } from "../../actions-v2/action-ledger.contract.ts";
import type { ActionLedger } from "../../actions-v2/action-ledger.port.ts";
import { ActionServer } from "../../actions-v2/action-server.service.ts";
import { managedLaunch, reportLaunch, type Supervisor } from "../../actions-v2/managed-launch.service.ts";
import { actionJournal, launchJournal } from "./pipe-action-ledger.adapter.ts";

function fixture(): Disposable & { directory: string; open(): ActionLedger } {
  const directory = realpathSync(mkdtempSync("/tmp/action-"));
  return {
    directory,
    open: () => actionJournal(directory),
    [Symbol.dispose](): void {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
ledgerContract(fixture);
test("recover a reserved launch by observation, retain its receipt across exit", async () => {
  using place = fixture();
  const journal = launchJournal(place.directory);
  const supervisor: Supervisor = {
    start: () => Promise.reject(new Error("reply lost")),
    recover: () => Promise.resolve({ kind: "registered", registration }),
  };
  await expect(managedLaunch(request, { journal, supervisor })).rejects.toThrow("reply lost");
  expect(journal.load()?.value.status).toBe("reserved");
  const reopened = launchJournal(place.directory);
  expect(await managedLaunch(request, { journal: reopened, supervisor })).toEqual(launch);
  const edge = { episode: registration.episode, generation: 1 } as const;
  expect(reportLaunch(reopened, { ...edge, kind: "ready", episode: "old" })).toEqual(launch);
  expect(reportLaunch(reopened, { ...edge, kind: "ready" }).status).toBe("ready");
  const exited = reportLaunch(reopened, { ...edge, kind: "exited" });
  expect(exited.status).toBe("exited");
  expect(reportLaunch(reopened, { ...edge, kind: "ready" })).toEqual(exited);
  expect(await managedLaunch(request, { journal: launchJournal(place.directory), supervisor })).toEqual(
    exited,
  );
  await expect(managedLaunch({ ...request, argv: ["other"] }, { journal, supervisor })).rejects.toThrow(
    "conflict",
  );
});
test("files a power cut left empty at the end count as never written, and one before a whole file as damage", () => {
  using place = fixture();
  const journal = launchJournal(place.directory);
  journal.commit(0, launch);
  journal.commit(1, { ...launch, status: "ready" });
  journal.commit(2, { ...launch, status: "exited" });
  const load = (): string | undefined => launchJournal(place.directory).load()?.value.status;
  writeFileSync(`${place.directory}/launch-3`, "");
  expect(load()).toBe("ready");
  writeFileSync(`${place.directory}/launch-1`, "");
  expect(load).toThrow("damaged");
  writeFileSync(`${place.directory}/launch-2`, "");
  expect(load()).toBeUndefined();
});
test("a missing scope never registers or falls back to a standalone launch", async () => {
  using place = fixture();
  const journal = launchJournal(place.directory);
  const supervisor: Supervisor = {
    start: () => Promise.resolve({ kind: "registered", registration: { ...registration, scope: "" } }),
    recover: () => Promise.resolve(undefined),
  };
  expect((await managedLaunch(request, { journal, supervisor })).status).toBe("reserved");
  expect((await managedLaunch(request, { journal, supervisor })).status).toBe("reserved");
  expect(
    () =>
      new ActionServer(
        { ...launch, status: "failed" },
        {
          journal: place.open(),
          driver: {
            entity: () => undefined,
            activity: () => ({ generation: 1, active: [] }),
            actuate: () => Promise.reject(new Error("unseated")),
          },
          publish: () => undefined,
          fault: () => undefined,
        },
      ),
  ).toThrow("registered");
});

const CRASH = 73;
// Kill the process that owns the journal. A pipe write has a visible witness
// on stdout, independent of the persisted outcome.
const CHILD = `
import {ActionServer} from "./actions-v2/action-server.service.ts";
import {message,launch} from "./actions-v2/_actions.ts";
import {actionJournal} from "./adapters/host-files/pipe-action-ledger.adapter.ts";
const [folder,point]=process.argv.slice(1);
function boundary(name){if(point===name)process.exit(73)}
const server=new ActionServer({...launch,status:"ready"},{
 journal:actionJournal(folder),
 driver:{entity:()=>undefined,activity:()=>({generation:1,active:[]}),
 actuate(){console.log("wrote");boundary("write");return Promise.resolve({outcome:"applied"})}},
 publish(receipt){boundary(receipt.outcome)},
 fault(cause){throw cause}
});
boundary("before");
server.daemon.pipeInput({token:server.ownerToken,action:message});
`;
function recoveredServer(journal: ActionLedger, witnessed: string[]): ActionServer {
  return new ActionServer(
    { ...launch, status: "ready" },
    {
      journal,
      driver: {
        entity: () => undefined,
        activity: () => ({ generation: 1, active: [] }),
        actuate(): Promise<{ outcome: "applied" }> {
          witnessed.push("wrote");
          return Promise.resolve({ outcome: "applied" });
        },
      },
      publish: () => undefined,
      fault(cause: unknown): never {
        throw cause;
      },
    },
  );
}

test("a crash can replay an admission but never a fenced write, even after late evidence", async () => {
  for (const [point, receipt, beforeRestart, afterRetry] of [
    ["before", { error: "missing" }, [], ["wrote"]],
    ["accepted", { outcome: "uncertain" }, [], ["wrote"]],
    ["uncertain", { outcome: "uncertain" }, [], []],
    ["write", { outcome: "uncertain" }, ["wrote"], ["wrote"]],
    ["applied", { outcome: "applied" }, ["wrote"], ["wrote"]],
  ] as const) {
    using place = fixture();
    const child = Bun.spawn([process.execPath, "-e", CHILD, place.directory, point], {
      cwd: `${import.meta.dir}/../..`,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(errors, point).toBe("");
    expect(exit, point).toBe(CRASH);
    const witnessed = output.trim().split("\n").filter(Boolean);
    expect(witnessed, point).toEqual([...beforeRestart]);
    const server = recoveredServer(place.open(), witnessed);
    const token = server.ownerToken;
    const initial = server.socket({ token, lookup: message });
    expect(initial, point).toMatchObject(receipt);
    server.daemon.pipeInput({ token, action: message });
    await Promise.resolve();
    expect(witnessed, point).toEqual([...afterRetry]);
    server.evidence({ ...message, generation: 1, outcome: "applied" });
    server.daemon.pipeInput({ token, action: message });
    expect(witnessed, point).toEqual([...afterRetry]);
    expect(server.socket({ token, lookup: message }), point).toMatchObject({ outcome: "applied" });
  }
});

test("a corrupt transaction fails closed", () => {
  using place = fixture();
  writeFileSync(`${place.directory}/ledger-1`, "torn", { mode: 0o600 });
  expect(() => place.open().load()).toThrow("damaged");
});

test("a failed admission commit stops the writer before acknowledging or actuating", () => {
  using place = fixture();
  const writes: string[] = [];
  const server = recoveredServer(place.open(), writes);
  // Simulate a competing commit at the next exclusive link.
  writeFileSync(`${place.directory}/ledger-2`, "unavailable", { mode: 0o600 });
  const body = { token: server.ownerToken, action: message };
  expect(() => server.socket(body)).toThrow();
  expect(server.daemon.pipeInput(body)).toEqual({ error: "unavailable" });
  expect(writes).toEqual([]);
});
