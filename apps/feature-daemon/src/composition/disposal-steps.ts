/*
 * The root's disposal is a stack of steps, each undone in the reverse of the order it was made. Each step is
 * made here, with the name the daemon reports it by, so that a disposal that does not finish in time says which step it
 * was in and which it never reached. A step made on the stack by any other call has no name to report.
 */

type StepState = "waiting" | "running" | "done";

interface Step {
  readonly name: string;
  state: StepState;
}

const stepsOf = new WeakMap<AsyncDisposableStack, Step[]>();

function listOf(stack: AsyncDisposableStack): Step[] {
  const known = stepsOf.get(stack);
  if (known !== undefined) {
    return known;
  }
  const made: Step[] = [];
  stepsOf.set(stack, made);
  return made;
}

/** Adds a step to the stack, which runs `dispose` when the stack is disposed, after the steps added later. */
function deferStep(stack: AsyncDisposableStack, name: string, dispose: () => unknown): void {
  const step: Step = { name, state: "waiting" };
  listOf(stack).push(step);
  stack.defer(async (): Promise<void> => {
    step.state = "running";
    try {
      await dispose();
    } finally {
      step.state = "done";
    }
  });
}

/** Adds a resource to the stack as a step that disposes it, and answers the resource. */
function adoptStep<Resource extends AsyncDisposable | Disposable>(
  stack: AsyncDisposableStack,
  name: string,
  resource: Resource,
): Resource {
  deferStep(stack, name, (): unknown => {
    if (Symbol.asyncDispose in resource) {
      return resource[Symbol.asyncDispose]();
    }
    return resource[Symbol.dispose]();
  });
  return resource;
}

/** A named group that can also be closed synchronously before the root shuts down. */
function synchronousStep(
  stack: AsyncDisposableStack,
  name: string,
): {
  hold<Resource extends Disposable>(resource: Resource): Resource;
  dispose(): void;
} {
  const resources = adoptStep(stack, name, new DisposableStack());
  return {
    hold<Resource extends Disposable>(resource: Resource): Resource {
      return resources.use(resource);
    },
    dispose(): void {
      resources.dispose();
    },
  };
}

/** The steps a disposal had not finished, each list in the order the disposal takes them. */
interface UnfinishedSteps {
  /** The step it is in. */
  readonly running: readonly string[];
  /** The steps it has not reached. */
  readonly waiting: readonly string[];
}

/** What the disposal had not finished. Both lists are empty once every step is done. */
function unfinishedSteps(stack: AsyncDisposableStack): UnfinishedSteps {
  const steps = [...listOf(stack)].reverse();
  return {
    running: steps.filter((step) => step.state === "running").map((step) => step.name),
    waiting: steps.filter((step) => step.state === "waiting").map((step) => step.name),
  };
}

export type { UnfinishedSteps };
export { adoptStep, deferStep, synchronousStep, unfinishedSteps };
