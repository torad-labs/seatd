import { err, ok, type Result } from "../result.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const OWNER_ONLY_SOCKET_MODE = 0o600;

/** Only the app's host-files adapter imports the filesystem. */
interface RootAccess<Failure> {
  mkdirSync(path: string, options: { recursive: true; mode: number }): void;
  lstatSync(path: string): { uid: number; isSymbolicLink(): boolean; isDirectory(): boolean };
  statSync(path: string): { isFile(): boolean };
  chmodSync(path: string, mode: number): void;
  userId(): number | undefined;
  findingOfLookFailure(error: unknown): Failure;
  detailOf(error: unknown): string;
}

type Proof<Failure> = { kind: "file" } | { kind: "none" } | Failure;
type SealResult = Result<void, { reason: string }>;

interface RootFiles<Path, Failure> {
  ensureRootFolder(root: Path): void;
  prepareRootFolder(root: Path): void;
  findLegacyProof(path: string): Proof<Failure>;
  sealSocketFile(path: string): SealResult;
}

export function rootFiles<Path extends string, Failure>(
  access: RootAccess<Failure>,
): RootFiles<Path, Failure> {
  // The daemon must be able to check an existing root before taking its lease without changing its mode.
  function ensureRootFolder(root: Path): void {
    access.mkdirSync(root, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
    const stat = access.lstatSync(root);
    const uid = access.userId();
    if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
      throw new Error(`the root folder ${root} must be an owner-owned directory, not a symlink`);
    }
  }

  return {
    ensureRootFolder,
    prepareRootFolder(root: Path): void {
      ensureRootFolder(root);
      access.chmodSync(root, OWNER_ONLY_DIRECTORY_MODE);
    },
    // Unlike the root itself, a legacy host token may be a link to a regular file.
    findLegacyProof(path: string): Proof<Failure> {
      try {
        if (access.statSync(path).isFile()) {
          return { kind: "file" };
        }
        return { kind: "none" };
      } catch (error) {
        return access.findingOfLookFailure(error);
      }
    },
    sealSocketFile(path: string): SealResult {
      try {
        access.chmodSync(path, OWNER_ONLY_SOCKET_MODE);
        return ok();
      } catch (error) {
        return err({ reason: `cannot seal the socket at ${path}: ${access.detailOf(error)}` });
      }
    },
  };
}
