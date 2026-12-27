import { type History, replay } from "../src/run/reactions.policy.ts";

const history: History = await Bun.stdin.json();
await Bun.stdout.write(JSON.stringify(replay(history)));
