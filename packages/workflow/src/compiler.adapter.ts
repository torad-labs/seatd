import {
  buildProgram as programBuildProgram,
  buildSource as programBuildSource,
} from "@seatd/program/compiler";

const buildProgram: typeof programBuildProgram = programBuildProgram;
const buildSource: typeof programBuildSource = programBuildSource;

export type { AuthorModule, BuildProgramOptions } from "@seatd/program/compiler";
export { buildProgram, buildSource };
