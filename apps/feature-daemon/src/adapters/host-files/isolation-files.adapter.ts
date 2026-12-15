import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import type { IsolationFiles } from "#features/seats/seat-isolation.port.ts";

const OCTAL = 8;
const MAX_FILE = 1_048_576;
const WRITABLE_BY_OTHERS = /[2367].$|[2367]$/u;
function digest(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}
function checked(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || WRITABLE_BY_OTHERS.test(stat.mode.toString(OCTAL)) || stat.size > MAX_FILE) {
    throw new Error("unsafe operator file");
  }
  return readFileSync(path, "utf8");
}
export function isolationFiles(config: string): IsolationFiles {
  return {
    digest,
    read(): unknown {
      if (!config.startsWith("/")) {
        throw new Error("operator configuration path must be absolute");
      }
      if (lstatSync(config, { throwIfNoEntry: false }) === undefined) {
        return;
      }
      return JSON.parse(checked(config));
    },
    executable(path: string): void {
      const stat = lstatSync(path);
      if (!stat.isFile() || WRITABLE_BY_OTHERS.test(stat.mode.toString(OCTAL))) {
        throw new Error("unsafe OpenShell binary");
      }
      accessSync(path, constants.X_OK);
    },
    policy(path: string): { readonly parsed: unknown; readonly hash: string } {
      const text = checked(path);
      return { parsed: Bun.YAML.parse(text), hash: digest(text) };
    },
  };
}
