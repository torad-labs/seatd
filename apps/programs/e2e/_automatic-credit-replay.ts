import { verifyReactions } from "@seatd/program/reactions";
import { type History, replay } from "../src/run/reactions.policy.ts";

const history: History = await Bun.stdin.json();
const { plan, objective }: History["admission"] = history.admission;
verifyReactions(plan, objective);
await Bun.stdout.write(JSON.stringify(replay(history)));
