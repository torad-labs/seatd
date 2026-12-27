import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { becomes } from "../../feature-daemon/e2e/_real-daemon.ts";
import { cli, invoke, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const attended = `
import { cap, choose, on, program, stop } from "@seatd/program";
const echo=cap.program("echo",{cmd:["cat"],io:"stdio",actions:{read:{input:{},outcomes:{Ready:{},Failed:{}}}}});
export default program({name:"decision",mode:"attended",limit:2,caps:[echo],rules:[
  on({when:"program.started",requests:[echo.actions.read]},()=>echo.actions.read({})),
  on({when:"Ready",chooses:["answer"],stops:["success","failure"]},()=>choose("answer",{
    context:[],options:{accept:stop("success"),reject:stop("failure")}
  })),
  on({when:"Failed",stops:["failure"]},()=>stop("failure"))
]});`;

test(
  "an attended menu without a policy parks across restart until one matching selection",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { place } = session.daemon;
    await Bun.write(`${place.home}/decision.ts`, attended);
    const id = "approval";
    expect(await cli(place, "run", "--program", "decision.ts", "--id", id)).toMatchObject({
      status: "parked",
    });
    const menu = await cli(place, "choose", id);
    expect(menu).toMatchObject({ run: id, options: ["accept", "reject"] });
    const reopened = await session.restart();
    expect(await cli(place, "choose", id)).toEqual(menu);
    const { choice } = (await snapshot(reopened, id)).cut;
    if (!choice) {
      throw new Error("Lost pending menu");
    }
    const { run, decision, checkpoint, revision } = choice;
    const select = { run, decision, checkpoint, revision, option: "reject" };
    await Bun.write(`${place.home}/pick.json`, JSON.stringify(select));
    expect(await cli(place, "choose", id, "pick.json")).toEqual({ accepted: true, revision });
    expect(await cli(place, "choose", id, "pick.json")).toEqual({ accepted: true, revision });
    await Bun.write(`${place.home}/pick.json`, JSON.stringify({ ...select, option: "accept" }));
    await expect(cli(place, "choose", id, "pick.json")).rejects.toThrow("Conflicting");
    expect(await reopened.host.replayProgram({ id })).toMatchObject({
      phase: "closed",
      disposition: "failure",
    });
  },
  LIMIT_MS,
);

test(
  "an unscoped role can list and stop without receiving history or administrative rights",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    const token = (await Bun.file(`${place.root}/operator.token`).text()).trim();
    const role = { [SEATD_VARIABLE.seatToken.current]: token };
    await Bun.write(`${place.home}/approval.ts`, attended);
    await cli(place, "run", "approval.ts", "--id", "review");
    expect(await invoke(place, role, ["ps"])).toMatchObject({ result: { programs: ["review"] } });
    await expect(invoke(place, role, ["inspect", "review"])).rejects.toThrow();
    await expect(invoke(place, role, ["tap", "revoke", "review", "gauge", "1"])).rejects.toThrow();
    await invoke(place, role, ["stop", "review"]);
    expect((await snapshot(daemon, "review")).cut).toMatchObject({
      phase: "closed",
      disposition: "invalidated",
    });
  },
  LIMIT_MS,
);

test(
  "a bound terminal retry needs neither a new executable nor another launch",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { host, place } = daemon;
    const path = `${place.home}/launch`;
    await Bun.write(path, "#!/bin/sh\n: > started\nexec cat\n");
    expect(await Bun.spawn(["chmod", "700", path]).exited).toBe(0);
    const request = { id: "bound", cwd: place.home, argv: [path] };
    await host.runProgram(request);
    await becomes("the script to open before unlink", async () => {
      if (await Bun.file(`${place.home}/started`).exists()) {
        return true;
      }
    });
    const original = await host.result({ seat: request.id });
    await Bun.file(path).unlink();
    await host.runProgram(request);
    expect(await host.result({ seat: request.id })).toEqual(original);
    await expect(host.runProgram({ ...request, id: "new" })).rejects.toThrow("Missing executable");
    await host.stopProgram({ id: request.id });
  },
  LIMIT_MS,
);
