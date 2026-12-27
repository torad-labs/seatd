import { expect, test } from "bun:test";
import { plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";

const TIMEOUT_MS = 60_000;
const DELETED = /proof|publish|objective|Measured/u;
const SUBSTITUTE = /PhaseManifest|ViewExported|objective/u;
const cli = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));

function declaration(receipt?: string): string {
  let operation = "";
  let handler = "";
  let proof = "Measured";
  if (receipt !== undefined && receipt !== "") {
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
    async function invoke(...args: string[]): Promise<string> {
      const child = Bun.spawn([process.execPath, cli, "--root", place.root, "--json", ...args], {
        cwd: place.home,
        env: Object.fromEntries([
          ["HOME", place.home],
          ["PATH", Bun.env.PATH],
        ]),
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code !== 0) {
        throw new Error(stderr + stdout);
      }
      return stdout;
    }
    try {
      for (const [id, proof] of [
        ["original", "ViewExported"],
        ["deleted", undefined],
        ["substitute", "PhaseManifest"],
      ] as const) {
        await Bun.write(`${place.home}/${id}.ts`, declaration(proof));
        await invoke("build", `${id}.ts`, "-o", `${id}.json`);
        await invoke("check", `${id}.json`);
      }
      const plan = await Bun.file(`${place.home}/original.json`).json();
      expect(plan.objective.contract.proof).toBe("ViewExported");
      await Bun.write(`${place.home}/objective.json`, JSON.stringify(plan.objective));
      const check = (file: string): Promise<string> => invoke("check", file, "--objective", "objective.json");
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
      const result = Bun.spawnSync([process.execPath, cli, "--root", place.root, "test", service, fixture], {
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
