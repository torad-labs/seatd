import { chatHistory } from "./direct-history.adapter.ts";

// One pipe's life, as far as a chat's history goes: started in the chat's folder, told once for each turn that ended.
const [profile = "", earlier = "", conversation = "", turns = "1"] = Bun.argv.slice(2);
let from: string | undefined;
if (earlier !== "") {
  from = earlier;
}
const history = chatHistory({
  profile,
  version: "2.1.358",
  from,
  log: (line: string): void => {
    process.stderr.write(`${line}\n`);
  },
});
await Promise.all(Array.from({ length: Number(turns) }, async () => await history(conversation)));
