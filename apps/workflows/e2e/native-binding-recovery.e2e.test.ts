import { expect, test } from "bun:test";
import { managed } from "@seatd/client/seatd-client";
import {
  bootPlainDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { becomes } from "../../feature-daemon/e2e/_real-daemon.ts";
import { readFrames } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { History } from "../src/run/reactions.policy.ts";
import { ENV, invoke, LIMIT_MS, PEER } from "./_native-binding-cli.ts";

const DISCONNECTED = /disconnected|ECONNRESET|Connection reset/iu;

function grading(home: string, ledger: string, namespace: string): string {
  return `
import {cap,program,on,port,reduce,stop} from "@seatd/program";
const scored = port<{score:number}>("Scored",{score:"number"});
const pool = cap.service("grades",{
  access:"shared",revision:"r1",capacity:2,queue:1,cwd:${JSON.stringify(home)},
  cmd:${JSON.stringify([process.execPath, PEER, "grader", ledger])},io:"jsonl",
  actions:{grade:{input:{},outcomes:{Scored:scored.schema,Failed:{}}}}
});
const client = pool.client("reader",{use:["grade"],namespace:${JSON.stringify(namespace)}});
export default program({name:"grading",caps:[client],initial:{credits:0},timeoutMs:45000,rules:[
  on({when:"program.started",requests:[client.actions.grade]},()=>client.actions.grade({})),
  reduce(scored,(state,result)=>({credits:state.credits+result.score})),
  on({when:scored,stops:["success"]},()=>stop("success")),
  on({when:"Failed",stops:["failure"]},()=>stop("failure")),
]});`;
}

function pauseAfterApplication(
  ledger: string,
): Disposable & { reached(running: Promise<void>): Promise<Bun.Socket<undefined>> } {
  const paused = Promise.withResolvers<Bun.Socket<undefined>>();
  const gate = Bun.listen<undefined>({
    unix: `${ledger}.gate`,
    socket: {
      data(socket: Bun.Socket<undefined>): void {
        paused.resolve(socket);
      },
    },
  });
  return {
    reached(running: Promise<void>): Promise<Bun.Socket<undefined>> {
      return Promise.race([
        paused.promise,
        running.then((): never => {
          throw new Error("Finished without reaching the grade boundary");
        }),
      ]);
    },
    [Symbol.dispose](): void {
      gate.stop(true);
    },
  };
}

async function applicationDirectory(daemon: PlainDaemon): Promise<string> {
  using store = new WorkflowStore(`${daemon.place.root}/workflows.sqlite`);
  const endpoint = new Endpoints(store).readServiceEndpoint("grades");
  if (!endpoint) {
    throw new Error("Missing grader provider");
  }
  const launch = await managed(daemon.host, { op: "inspect", launchKey: endpoint.key });
  if (!launch.ok) {
    throw new Error(launch.error.reason);
  }
  return launch.value.directory;
}

test(
  "daemon loss between native application and acceptance recovers one receipt and one credit",
  async () => {
    const place = await plainPlace("private");
    let daemon = await bootPlainDaemon(place, ENV);
    const { home } = place;
    const id = "recover";
    const ledger = `${home}/grades`;
    const path = `${home}/recover.ts`;
    try {
      using gate = pauseAfterApplication(ledger);
      await Bun.write(ledger, "");
      await Bun.write(path, grading(home, ledger, "pause"));
      const submit = (): Promise<void> => invoke(place, "run", path, "first", "--id", id);
      const pending = submit();
      const peer = await gate.reached(pending);
      const before = await daemon.host.programs.show({ id });
      expect(before).toMatchObject({ cut: { phase: "sent", values: { credits: 0 } } });
      const applied = await Bun.file(ledger).text();
      const operation: { id: string } = JSON.parse(applied);
      const directory = await applicationDirectory(daemon);
      // Freeze the writer so the independent launcher can persist application
      // evidence without allowing the controller to commit its receipt.
      process.kill(daemon.pid, "SIGSTOP");
      try {
        peer.write("release");
        await becomes("the original grade in the launcher journal", async () =>
          (await readFrames(directory, 0)).find(
            ({ frame }) =>
              frame.kind === "fact" && frame.fact === "application" && frame.payload.id === operation.id,
          ),
        );
      } finally {
        // Kill before the fixture resumes the child: it must never accept the receipt.
        process.kill(daemon.pid, "SIGKILL");
        await daemon.kill();
      }
      await expect(pending).rejects.toThrow(DISCONNECTED);
      daemon = await bootPlainDaemon(place, ENV);
      await submit();
      const recovered = await daemon.host.programs.show({ id });
      expect(recovered).toMatchObject({
        cut: { phase: "closed", disposition: "success", values: { credits: 1 } },
      });
      const { history }: { history: History } = JSON.parse(JSON.stringify(recovered));
      expect(history.entries.filter(({ input }) => input.kind === "receipt")).toMatchObject([
        { input: { receipt: { application: `jsonl:${operation.id}` } } },
      ]);
      await invoke(place, "replay", id);
      expect(await Bun.file(ledger).text()).toBe(applied);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

test(
  "cancel during grading fences the late result without stopping another client's provider",
  async () => {
    const place = await plainPlace("private");
    const daemon = await bootPlainDaemon(place, ENV);
    const { home } = place;
    const id = "cancel";
    const ledger = `${home}/grades`;
    try {
      using gate = pauseAfterApplication(ledger);
      const path = `${home}/pause.ts`;
      await Bun.write(ledger, "");
      await Bun.write(path, grading(home, ledger, "pause"));
      const pending = invoke(place, "run", path, "first", "--id", id);
      const peer = await gate.reached(pending);
      await daemon.host.stopProgram({ id });
      await pending;
      peer.write("late");
      const other = `${home}/next.ts`;
      await Bun.write(other, grading(home, ledger, "next"));
      await invoke(place, "run", other, "next", "--id", "next");
      expect(await daemon.host.programs.show({ id: "next" })).toMatchObject({
        cut: { phase: "closed", disposition: "success", values: { credits: 1 } },
      });
      const stopped = await daemon.host.programs.show({ id });
      expect(stopped).toMatchObject({
        endpoint: { settled: true, cancelled: true },
        cut: { invalidated: "cancelled", values: { credits: 0 } },
      });
      const { history }: { history: History } = JSON.parse(JSON.stringify(stopped));
      expect(history.entries.filter(({ input }) => input.kind === "receipt")).toEqual([]);
      const rows = (await Bun.file(ledger).text())
        .trim()
        .split("\n")
        .map((line): { pid: number; id: string } => JSON.parse(line));
      expect(rows).toHaveLength(2);
      expect(rows[0]?.pid).toBe(rows[1]?.pid);
      expect(rows[0]?.id).not.toBe(rows[1]?.id);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);
