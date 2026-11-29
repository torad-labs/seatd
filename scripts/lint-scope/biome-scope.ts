// Prints, as JSON, what Biome lints in the tree this script sits in (lint-scope.ts). The check runs it as a process
// of its own after its install step, so the TypeScript the scope reads files with is the one the lock file pins,
// never one Bun installs underneath the check because node_modules is missing. Its one argument, when given, is the
// folder its scratch files go in, which the check removes after the run.

import { biomeScope } from "./lint-scope.ts";

const root = Bun.fileURLToPath(new URL("../..", import.meta.url));
console.log(JSON.stringify(await biomeScope(root, Bun.argv[2])));
