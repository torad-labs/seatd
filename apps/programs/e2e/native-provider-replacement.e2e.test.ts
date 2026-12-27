import { expect, test } from "bun:test";
import { managed } from "@seatd/client/seatd-client";
import { becomes } from "../../daemon/e2e/_real-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const conflict = /different|policy/iu;
const PEER = Bun.fileURLToPath(new URL("./_native-short-provider.ts", import.meta.url));

function program(home: string, revision: string): string {
  return `
import {cap,on,program,stop} from "@seatd/program";
const pool=cap.service("pool",{
  cmd:${JSON.stringify([process.execPath, PEER, revision, `${home}/builds`])},
  cwd:${JSON.stringify(home)},io:"jsonl",access:"shared",revision:${JSON.stringify(revision)},capacity:1,queue:1,
  actions:{build:{input:{},outcomes:{Built:{},Failed:{}}}}
});
const client=pool.client("worker",{use:["build"]});
export default program({name:"build",caps:[client],rules:[
  on({when:"program.started",requests:[client.actions.build]},()=>client.actions.build({})),
  on({when:"Built",stops:["success"]},()=>stop("success")),
  on({when:"Failed",stops:["failure"]},()=>stop("failure"))
]});`;
}

test(
  "a live provider cannot be replaced by a client; a dead one can serve a fresh revision without redispatch",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    const { home, root } = place;
    const log = `${home}/builds`;
    await Bun.write(log, "");
    let ready = Promise.withResolvers<Bun.Socket<undefined>>();
    const gate = Bun.listen<undefined>({
      unix: `${log}.gate`,
      socket: {
        data(socket: Bun.Socket<undefined>): void {
          ready.resolve(socket);
        },
      },
    });
    resources.defer(() => gate.stop(true));
    using db = new WorkflowStore(`${root}/workflows.sqlite`);
    const rows = new Endpoints(db);
    const execute = async (id: string, revision: string): Promise<unknown> => {
      const path = `${home}/${id}.ts`;
      await Bun.write(path, program(home, revision));
      return cli(place, "run", path, "build", "--id", id);
    };
    expect(await execute("original", "first")).toMatchObject({ cut: { disposition: "success" } });
    const first = rows.readServiceEndpoint("pool");
    if (!first) {
      throw new Error("No original provider");
    }
    await expect(execute("conflict", "second")).rejects.toThrow(conflict);
    expect(rows.read("conflict")?.fault).toMatch(conflict);
    expect(rows.readServiceEndpoint("pool")?.key).toBe(first.key);
    const original = await ready.promise;
    ready = Promise.withResolvers<Bun.Socket<undefined>>();
    original.write("end");
    await becomes("independent proof of provider exit", async () => {
      const found = await managed(daemon.host, { op: "inspect", launchKey: first.key });
      if (found.ok && ["exited", "settled"].includes(found.value.status)) {
        return found.value;
      }
    });
    expect(await execute("replacement", "second")).toMatchObject({ cut: { disposition: "success" } });
    const replacement = rows.readServiceEndpoint("pool");
    if (!replacement) {
      throw new Error("Missing new provider");
    }
    expect(replacement.key).not.toBe(first.key);
    expect(replacement.live.binding.launch).not.toBe(first.live.binding.launch);
    expect((await snapshot(daemon, "original")).cut.disposition).toBe("success");
    await cli(place, "replay", "original");
    const calls = (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((line): { id: string; revision: string } => JSON.parse(line));
    expect(calls.map((call) => call.revision)).toEqual(["first", "second"]);
    expect(calls[0]?.id).not.toBe(calls[1]?.id);
    (await ready.promise).write("end");
  },
  LIMIT_MS,
);
