export type ProcessLifecycle = Readonly<{
  markInert(): void;
  terminate(force?: boolean): Promise<void>;
  release(): void;
}>;

export function createProcessLifecycle(
  runTermination: (force: boolean) => Promise<void>,
  releaseCustody: () => void,
): ProcessLifecycle {
  let inert = false;
  let termination: Promise<void> | undefined;
  return {
    markInert(): void {
      inert = true;
    },
    terminate(force = false): Promise<void> {
      if (inert) return Promise.resolve();
      termination ??= runTermination(force).finally(() => {
        inert = true;
      });
      return termination;
    },
    release(): void {
      if (inert) return;
      inert = true;
      releaseCustody();
    },
  };
}
