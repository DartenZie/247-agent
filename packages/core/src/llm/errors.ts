import { NonRetryableError } from '../actions/types.js';

/**
 * A budget refused or failed the call; retrying would only spend more. `task` is the run's
 * cap, `daily` the global daily cap, `task_daily` a task's own cap per UTC day.
 */
export class BudgetExceededError extends NonRetryableError {
  constructor(
    readonly scope: 'task' | 'daily' | 'task_daily',
    message: string,
    /** The call was made and ledgered before its cost broke the cap; else it was never sent. */
    readonly sent = false,
  ) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** The provider is not configured or this build has no adapter for its type. */
export class ProviderUnavailableError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

/** The call's cost could not be determined; the ledger row records the tokens with `usd = 0`. */
export class UnpricedModelError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'UnpricedModelError';
  }
}
