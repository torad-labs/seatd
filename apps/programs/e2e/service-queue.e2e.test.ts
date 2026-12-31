import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { becomes } from "../../daemon/e2e/_real-daemon.ts";
import { PEER } from "./_native-binding-cli.ts";
import { cli, invoke, isolated, LIMIT_MS } from "./_program-session.ts";

type Place = Parameters<typeof cli>[0];

function source(home: string, namespace: string): string {
  return `
import {awakeable,cap,cluster,on,port,scope,stop} from "@seatd/program";
const pool=cap.service("build",{
  access:"shared",lease:"run",revision:"r1",capacity:1,queue:1,cwd:${JSON.stringify(home)},io:"jsonl",
  cmd:${JSON.stringify([process.execPath, PEER, "lines", `${home}/calls`])},
  actions:{compile:{input:{},outcomes:{Built:{serial:"number",pid:"number"},Error:{}}}}
});
const worker=pool.client("worker",{use:["compile"],namespace:${JSON.stringify(namespace)}});
const Done=port("done",{key:"string"});
export default cluster("builds",{
  seats:{},clients:{worker},wires:[],budget:{maxActions:6,maxWallMs:90000},
  scopes:[scope.keyed("request",{keyField:"key",policy:"replace-by-key",events:["done"]})],
  rules:[
    on({when:"program.started",requests:[worker.actions.compile]},()=>worker.actions.compile({})),
    on({when:"Built",wakes:[Done],stops:["failure"]},()=>awakeable(Done,{deadlineMs:60000,onExpire:stop("failure")})),
    on({when:Done,stops:["success"]},()=>stop("success")),
    on({when:"Error",stops:["failure"]},()=>stop("failure"))
  ]
});`;
}

async function start(place: Place, id: string): Promise<unknown> {
  await Bun.write(`${place.home}/${id}.ts`, source(place.home, id));
  return cli(place, "run", `${id}.ts`, "--id", id);
}

function queued(place: Place, id: string): Promise<unknown> {
  return becomes(`${id} waiting for service capacity`, async () => {
    const ps = await cli(place, "ps");
    const roster: { result: { programs: string[] } } = JSON.parse(JSON.stringify(ps));
    if (!roster.result.programs.includes(id)) {
      return;
    }
    const view = await cli(place, "inspect", id);
    if (view !== null && typeof view === "object" && "status" in view && view.status === "queued") {
      return view;
    }
  });
}

test(
  "service capacity waits survive daemon loss, remain stoppable and never expose the ticket",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { place } = session.daemon;
    const ledger = Bun.file(`${place.home}/calls`);
    await Bun.write(ledger, "");
    await start(place, "first");
    const before = await ledger.text();
    expect(before).toContain('"namespace":"first"');
    const pending = Promise.allSettled([start(place, "second")]);
    const wait = await queued(place, "second");
    expect(wait).toEqual({
      id: "second",
      phase: "admitting",
      status: "queued",
      deadline: expect.any(Number),
      waits: [{ kind: "service-capacity", client: "worker" }],
      cancel: true,
    });
    const token = (await Bun.file(`${place.root}/operator.token`).text()).trim();
    const role = { [SEATD_VARIABLE.seatToken.current]: token };
    expect(await invoke(place, role, ["ps"])).toMatchObject({ result: { programs: ["first", "second"] } });
    await expect(invoke(place, role, ["inspect", "second"])).rejects.toThrow();

    await session.restart();
    expect(await pending).toMatchObject([{ status: "rejected" }]);
    expect(await queued(place, "second")).toEqual(wait);
    const fresh = (await Bun.file(`${place.root}/operator.token`).text()).trim();
    await invoke(place, { [SEATD_VARIABLE.seatToken.current]: fresh }, ["stop", "second"]);
    expect(await cli(place, "inspect", "second")).toMatchObject({
      status: "closed",
      disposition: "cancelled",
      waits: [],
    });
    expect(await cli(place, "inspect", "first")).toMatchObject({ phase: "waiting" });
    expect(await ledger.text()).toBe(before);

    const next = start(place, "third");
    await Promise.race([
      queued(place, "third"),
      next.then((): never => {
        throw new Error("The third client ran before capacity was released");
      }),
    ]);
    await cli(place, "stop", "first");
    await next;
    expect(await cli(place, "inspect", "third")).toMatchObject({ phase: "waiting" });
    expect(await cli(place, "ps")).toMatchObject({ result: { programs: ["first", "second", "third"] } });
    const calls = (await ledger.text())
      .trim()
      .split("\n")
      .map((line): { namespace: string } => JSON.parse(line));
    expect(calls.map(({ namespace }) => namespace)).toEqual(["first", "third"]);
    await cli(place, "stop", "third");
  },
  LIMIT_MS,
);
