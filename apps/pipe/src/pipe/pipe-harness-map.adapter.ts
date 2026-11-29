import { type DesktopHarnessMapRead, readDesktopHarnessMap } from "@seatd/pipe-plan";
import { expandHomePath } from "@seatd/pipe-plan/model-switch";

async function readHarnessMap(file: string, home: string | undefined): Promise<DesktopHarnessMapRead> {
  if (file.startsWith("~/") && home === undefined) {
    return { kind: "absent" };
  }
  try {
    return readDesktopHarnessMap(await Bun.file(expandHomePath(file, home ?? "")).text());
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { kind: "absent" };
    }
    return { kind: "unusable", reason: String(error) };
  }
}

export { readHarnessMap };
