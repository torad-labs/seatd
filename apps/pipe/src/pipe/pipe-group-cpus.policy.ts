import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * The CPUs a group's programs start on, which the machine's owner names in the installed client's `client.json`:
 * `{"groupCpus": {"checks": "12-15"}}`. A CPU quota alone caps a group's time, not what its programs see: one that
 * starts a thread for each of the machine's processors spends a small quota at once, and then every thread stops for
 * the rest of the period, ten times a second. On as many CPUs as its quota is worth, it sizes itself to them.
 *
 * The owner names the CPUs, and seatd does not work them out from the quota: sessions run in groups with quotas too,
 * and groups given the same CPUs would crowd each other while others stand idle.
 */

const GROUP_CPUS_KEY = "groupCpus";
/** What `taskset --cpu-list` takes, less its strides: numbers and ranges, with commas between them. */
const CPU_LIST = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/u;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The group and the groups it sits in, itself first: `a-b-c` is `a-b-c`, `a-b`, `a`. */
function nestingOf(group: string): readonly string[] {
  const segments = group.split("-");
  return segments.map((_segment, index) => segments.slice(0, segments.length - index).join("-"));
}

/**
 * The CPUs `config` names for `group`, or for the nearest group it sits in, whose caps hold it too; undefined where it
 * names none. What is there and is no list of CPUs is an error, in words that name it.
 */
function groupCpusIn(config: unknown, group: string): Result<string | undefined, string> {
  if (!isRecord(config) || config[GROUP_CPUS_KEY] === undefined) {
    return ok(undefined);
  }
  const byGroup = config[GROUP_CPUS_KEY];
  if (!isRecord(byGroup)) {
    return err(`${GROUP_CPUS_KEY} must be an object of CPU lists by group`);
  }
  const named = nestingOf(group).find((name) => Object.hasOwn(byGroup, name));
  if (named === undefined) {
    return ok(undefined);
  }
  const cpus = byGroup[named];
  if (typeof cpus !== "string" || !CPU_LIST.test(cpus)) {
    return err(
      `${GROUP_CPUS_KEY}.${named} must be a list of CPUs such as "12-15" (got ${JSON.stringify(cpus)})`,
    );
  }
  return ok(cpus);
}

export { groupCpusIn };
