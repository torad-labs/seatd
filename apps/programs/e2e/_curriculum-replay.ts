import { verifyReactions } from "@seatd/program/reactions";
import { type History, replay } from "../src/run/reactions.policy.ts";

// This is the *only* entry point of the replay distribution. No authoring modules or service host.
const histories: History[] = JSON.parse(await Bun.stdin.text());
const cuts = histories.map((history) => {
  verifyReactions(history.admission.plan, history.admission.objective);
  return replay(history);
});
await Bun.stdout.write(JSON.stringify(cuts));
