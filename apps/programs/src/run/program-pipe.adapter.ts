import {
  type PipedLaunch,
  type PipedProgram,
  type PipeLauncher,
  pipedLaunch,
} from "@seatd/host/piped-launch";
import { pipeLauncher } from "@seatd/protocol/pipe-launcher";

/* Every program a workflow starts for itself goes through the pipe: this is where the coordinator finds it. */

/** The journals of what a program root's workflows started, beside the workflows' own. */
const JOURNALS = "workflows.pipes";

function absolute(folder: string): string {
  if (folder.startsWith("/")) {
    return folder;
  }
  return `${process.cwd()}/${folder}`;
}

/** The pipe for the workflows of `root`. Without a root there, the journals go where every other launch's do. */
function programPipe(root: string | undefined): PipeLauncher {
  return {
    ...pipeLauncher({ execPath: process.execPath, env: Bun.env, uid: process.getuid?.() }),
    ...(root !== undefined && { journals: `${absolute(root)}/${JOURNALS}` }),
  };
}

/** How `program` is started through that pipe. Its folder is the coordinator's own unless it names one. */
function throughPipe(
  root: string | undefined,
  program: Omit<PipedProgram, "cwd"> & { readonly cwd: string | undefined },
): PipedLaunch {
  return pipedLaunch(programPipe(root), { ...program, cwd: absolute(program.cwd ?? process.cwd()) });
}

export { programPipe, throughPipe };
