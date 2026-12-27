import { expect, test } from "bun:test";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

test(
  "ordinary grep routes matches, absent lines and malformed patterns to separate program outcomes",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    await Bun.write(
      place.home + "/match.ts",
      `
import {cap,on,program,stop} from "@seatd/program";
const search=cap.program("search",{cmd:["grep","-E","--"],cwd:${JSON.stringify(place.home)},actions:{
  find:{input:{line:"string",pattern:"string"},stdio:{stdin:{field:"line"},argv:["pattern"]},
    success:"Found",failure:"Broken",exitCodes:{"1":"Absent"},outcomes:{Found:{},Broken:{},Absent:{}}}
}});
export default program({name:"filter",caps:[search],rules:[
  on({when:"program.started",requests:[search.actions.find]},data=>search.actions.find({line:"hello",pattern:data.subject})),
  on({when:"Found",stops:["success"]},()=>stop("success")),
  on({when:"Absent",stops:["failure"]},()=>stop("failure")),
  on({when:"Broken",stops:["failure"]},()=>stop("failure"))
]});`,
    );
    for (const [id, pattern, outcome] of [
      ["yes", "hello", "Found"],
      ["no", "bye", "Absent"],
      ["bad", "[", "Broken"],
    ] as const) {
      await cli(place, "run", "match.ts", pattern, "--id", id);
      const { history } = await snapshot(daemon, id);
      expect(history.entries.filter((row) => row.input.kind === "receipt")).toMatchObject([
        { input: { receipt: { outcome } } },
      ]);
    }
  },
  LIMIT_MS,
);
