import { readFileSync } from "node:fs";

function readLaunchProfile(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

export { readLaunchProfile };
