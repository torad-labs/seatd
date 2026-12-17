/**
 * A program the benchmark daemon's tests start in the daemon's place, to make what the benchmark waits for never come.
 * `deaf` publishes its host token and then ignores TERM, `silent` never publishes one, `stuck` never publishes one and
 * ignores TERM too, `dies` exits at once.
 */
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";

const DIED_CODE = 3;
const KEEP_ALIVE_MS = 60_000;
const [behavior] = Bun.argv.slice(2);

if (behavior === "dies") {
  process.exit(DIED_CODE);
}
if (behavior === "deaf" || behavior === "stuck") {
  process.on("SIGTERM", () => undefined);
}
if (behavior === "deaf") {
  await Bun.write(`${Bun.env[SEATD_VARIABLE.root.current]}/host.token`, "token\n");
}
setInterval(() => undefined, KEEP_ALIVE_MS);
