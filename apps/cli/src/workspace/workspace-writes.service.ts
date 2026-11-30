import type { WorkspaceInputTarget } from "./workspace-input.types.ts";
import type { WorkspaceViews } from "./workspace-views.service.ts";

const DRAIN_MS = 1000;
interface WorkspaceWritesOptions {
  readonly state: { readonly hasEnded: boolean };
  readonly views: WorkspaceViews;
  readonly isReadOnly: boolean;
  failed(error: unknown): Promise<void>;
}
/** Captured input is validated by its receiving view, and detach waits for admitted writes. */
class WorkspaceWrites {
  private readonly options: WorkspaceWritesOptions;
  private readonly pending = new Set<Promise<void>>();
  constructor(options: WorkspaceWritesOptions) {
    this.options = options;
  }
  send(target: WorkspaceInputTarget | undefined, bytes: Uint8Array): void {
    if (this.options.state.hasEnded || this.options.isReadOnly || target === undefined) {
      return;
    }
    const view = this.options.views.items.get(target.paneId);
    if (view === undefined) {
      return;
    }
    let pending: Promise<void>;
    pending = view
      .write(bytes, target)
      .catch((error: unknown): Promise<void> => this.options.failed(error))
      .finally((): void => {
        this.pending.delete(pending);
      });
    this.pending.add(pending);
  }
  async drained(): Promise<void> {
    await Promise.race([
      Promise.all([...this.pending]),
      new Promise<void>((resolve) => {
        setTimeout(resolve, DRAIN_MS);
      }),
    ]);
  }
}

export { WorkspaceWrites };
