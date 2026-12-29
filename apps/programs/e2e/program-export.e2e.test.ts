import { expect, test } from "bun:test";
import { plainPlace, removePlace } from "../../daemon/e2e/_plain-daemon.ts";
import { CLI, cli } from "./_program-session.ts";

const TIMEOUT_MS = 60_000;
const DELETED = /proof|publish|objective|Measured/u;
const SUBSTITUTE = /PhaseManifest|ViewExported|objective/u;

function declaration(receipt?: string): string {
  let operation = "";
  let handler = "";
  let proof = "Measured";
  if (receipt !== undefined) {
    proof = receipt;
    operation = `, publish:{input:{},outcomes:{${receipt}:{},Rejected:{}}}`;
    handler = 'on({when:"Measured",requests:[tool.actions.publish]},()=>tool.actions.publish({})),';
  }
  return `
import {cap,program,on,stop} from "@seatd/program";
const tool=cap.program("tool",{cmd:["cat"],actions:{
  measure:{input:{},outcomes:{Measured:{},Rejected:{}}}${operation}
}});
export default program({name:"publish",caps:[tool],rules:[
  on({when:"program.started",requests:[tool.actions.measure]},()=>tool.actions.measure({})),
  ${handler}
  on({when:"${proof}",stops:["success"]},()=>stop("success")),
  on({when:"Rejected",stops:["failure"]},()=>stop("failure"))
]});`;
}

test(
  "CLI rejects rebuilding away the required view export and substituting a phase manifest",
  async () => {
    const place = await plainPlace("private");
    try {
      for (const [id, proof] of [
        ["original", "ViewExported"],
        ["deleted", undefined],
        ["substitute", "PhaseManifest"],
      ] as const) {
        await Bun.write(`${place.home}/${id}.ts`, declaration(proof));
        await cli(place, "build", `${id}.ts`, "-o", `${id}.json`);
        await cli(place, "check", `${id}.json`);
      }
      const plan = await Bun.file(`${place.home}/original.json`).json();
      expect(plan.objective.contract.proof).toBe("ViewExported");
      await Bun.write(`${place.home}/objective.json`, JSON.stringify(plan.objective));
      const check = (file: string): Promise<unknown> =>
        cli(place, "check", file, "--objective", "objective.json");
      await check("original.json");
      await expect(check("deleted.json")).rejects.toThrow(DELETED);
      await expect(check("substitute.json")).rejects.toThrow(SUBSTITUTE);
    } finally {
      await removePlace(place);
    }
  },
  TIMEOUT_MS,
);

test("offline service reports must answer the admitted client revision", async () => {
  const place = await plainPlace("private");
  try {
    const service = Bun.fileURLToPath(new URL("../../../examples/programs/service.ts", import.meta.url));
    const fixture = `${place.home}/simulation.json`;
    for (const served of ["1", "wrong"]) {
      await Bun.write(
        fixture,
        JSON.stringify({
          subject: "missing",
          reports: [{ application: "lookup", served, outcome: "Missing", fields: {} }],
        }),
      );
      const result = Bun.spawnSync([process.execPath, CLI, "--root", place.root, "test", service, fixture], {
        cwd: place.home,
        env: Object.fromEntries([
          ["HOME", place.home],
          ["PATH", Bun.env.PATH],
        ]),
      });
      expect(result.success).toBe(served === "1");
    }
  } finally {
    await removePlace(place);
  }
});
