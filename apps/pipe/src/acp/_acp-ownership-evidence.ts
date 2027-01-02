/*
 * The evidence a Stop is decided on, as it lies in a runtime folder, for the tests of who
 * owns a launch: which files are evidence, found by
 * listing the folder and never from a list written here, and the faults a test makes of one of them. A fault is made
 * the way a damaged or foreign record looks to the translator, and is undone by putting back only what it changed, so
 * what the translator itself wrote to the record meanwhile stays.
 */

/** The name record a launch announced as `name` is bound in, as the witness names it. */
function nameRecordOf(dir: string, name: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(name).digest("hex");
  if (name.includes("/")) {
    return `${dir}/names/task.${digest}`;
  }
  return `${dir}/names/call.${digest}`;
}

export { nameRecordOf };
