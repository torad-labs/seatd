import { expect, test } from "bun:test";
import { cap } from "@seatd/program";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { isolateChecker } from "../src/run/isolate-endpoint.adapter.ts";
import { createHostFixture, type HostFixture } from "./_confined-k3.ts";

const NOTE = "PRINT_NOTE";
const PRINTED = "Printed";
const FAILED = "Failed";
const LIMIT_MS = 20_000;

async function probeAt(
  fixture: HostFixture,
): Promise<{ path: string; endpoint: Parameters<typeof isolateChecker>[0]["endpoint"] }> {
  const path = `${fixture.workspace}/probe.ts`;
  await Bun.write(
    path,
    `
      const body = await Bun.stdin.text();
      const result = [Bun.argv.at(-1), process.env.PRINT_NOTE, body, process.env.SEATD_BROKER_FD ?? null];
      await Bun.stdout.write(JSON.stringify(result));
    `,
  );
  const probe = cap.program("probe", {
    cmd: [process.execPath, path],
    cwd: fixture.workspace,
    sandbox: { profile: "worker", deniedPaths: [fixture.graderDir] },
    actions: {
      print: {
        input: { note: "string", body: "string" },
        stdio: { stdin: { field: "body" }, argv: ["note"], env: { [NOTE]: "note" } },
        outcomes: { [PRINTED]: { stdout: "string" }, [FAILED]: {} },
      },
    },
  });
  const { endpoint } = probe.declaration;
  if (!endpoint) {
    throw new Error("Missing endpoint");
  }
  return { path, endpoint };
}

test(
  "an isolated invocation maps literal argv, environment and raw stdin; lookup returns the host artifact",
  async () => {
    const fixture = await createHostFixture();
    try {
      using store = new WorkflowStore(`${fixture.seatdRoot}/workflows.sqlite`);
      const broker = new Broker(store.db);
      const { path, endpoint } = await probeAt(fixture);
      const run = "isolated";
      const binding = {
        launch: "print",
        realm: { run, id: "probe", revision: 1 },
        child: "probe",
        generation: 1,
      };
      const options = {
        root: fixture.seatdRoot,
        endpoint,
        broker,
        live: { kind: "isolate", launchKey: "print", profile: "worker", epoch: 1, binding },
        deadline: Date.now() + LIMIT_MS,
        signal: new AbortController().signal,
      } as const;
      const note = "quoted ' $(false)";
      const body = "one\ntwo";
      const request = {
        run,
        binding,
        operation: "print-1",
        action: "probe.print",
        family: "print",
        inputVersion: 1,
        payload: JSON.stringify({ arguments: { note, body } }),
        fingerprint: "mapped",
      };
      const result = await isolateChecker(options).send(request);
      const stdout = JSON.stringify([note, note, body, null]);
      expect(result).toMatchObject({
        outcome: "Printed",
        fields: { stdout, exitCode: 0, outputDigest: Bun.CryptoHasher.hash("sha256", stdout, "hex") },
      });
      await Bun.file(path).delete();
      expect(await isolateChecker(options).lookup(request)).toEqual(result);
    } finally {
      fixture.cleanup();
    }
  },
  LIMIT_MS,
);
