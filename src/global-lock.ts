// FILE: src/global-lock.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: FIFO mutex that serializes critical sections (tool calls vs QR login) against the single Telegram client.
//   SCOPE: In-process async mutex — acquire/release, lock-state introspection. No I/O, no external state.
//   DEPENDS: none
//   LINKS: M-GLOBAL-LOCK
//   ROLE: RUNTIME
//   MAP_MODE: EXPORTS
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   GlobalLock - FIFO async mutex: acquire() -> release fn, isLocked(), waitingCount()
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.0.0 - GRACE markup added (Phase 1 graph adoption); no behaviour change.
// END_CHANGE_SUMMARY

/** FIFO mutex — ensures only one critical section runs at a time.
 * Used in master to serialize tool calls with QR login flow:
 * login holds the lock for up to minutes; tool calls queue behind it. */
export class GlobalLock {
  private locked = false;
  private waiters: Array<() => void> = [];

  // START_CONTRACT: acquire
  //   PURPOSE: Wait until the lock is free, take it, and return a one-shot release function.
  //   INPUTS: { none }
  //   OUTPUTS: { Promise<() => void> - idempotent release callback }
  //   SIDE_EFFECTS: Mutates internal locked flag and waiter queue.
  //   LINKS: M-GLOBAL-LOCK
  // END_CONTRACT: acquire
  async acquire(): Promise<() => void> {
    if (this.locked) {
      // START_BLOCK_ENQUEUE
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      // END_BLOCK_ENQUEUE
    }
    this.locked = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.locked = false;
      const next = this.waiters.shift();
      if (next) next();
    };
  }

  isLocked(): boolean {
    return this.locked;
  }

  waitingCount(): number {
    return this.waiters.length;
  }
}
