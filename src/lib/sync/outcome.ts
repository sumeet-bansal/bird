/** How a `bird sync` invocation ended. The values are the `outcome` field it prints. */
export enum SyncOutcome {
  /** Everything due was done. */
  Complete = "complete",
  /** The run stopped at its request cap; the next run continues. */
  Budget = "budget",
  /** Another sync run holds the store. */
  Busy = "busy",
  /** The halt is in force, or this run set it. */
  Halted = "halted",
  /** `--dry-run`: the plan was printed and nothing was requested. */
  DryRun = "dry_run",
  Error = "error",
}

/** Each outcome's own exit code, so a scheduler tells them apart without reading stdout. */
export function exitCodeOf(outcome: SyncOutcome): number {
  switch (outcome) {
    case SyncOutcome.Complete:
      return 0;
    case SyncOutcome.Error:
      return 1;
    case SyncOutcome.Budget:
      return 3;
    case SyncOutcome.Busy:
      return 4;
    case SyncOutcome.Halted:
      return 5;
    case SyncOutcome.DryRun:
      return 6;
  }
}
