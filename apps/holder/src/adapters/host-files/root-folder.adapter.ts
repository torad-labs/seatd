import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { rootFiles } from "@seatd/host/files/root-files";
import { findingOfLookFailure, type ProofFinding } from "@seatd/protocol/root-folder";
import { messageOf } from "@seatd/protocol/thrown-error";

const { findLegacyProof, prepareRootFolder, sealSocketFile } = rootFiles<string, ProofFinding>({
  chmodSync,
  lstatSync,
  mkdirSync,
  statSync,
  userId: () => process.getuid?.(),
  findingOfLookFailure,
  detailOf: messageOf,
});

export { findLegacyProof, prepareRootFolder, sealSocketFile };
