import {
  AthenaClient,
  GetQueryExecutionCommand,
  type GetQueryExecutionCommandOutput,
  QueryExecutionState,
} from '@aws-sdk/client-athena';
import {
  AthenaQueryExecutionWaiterAbortedError,
  AthenaQueryExecutionWaiterMissingStateError,
  AthenaQueryExecutionWaiterStateError,
  AthenaQueryExecutionWaiterTimeoutError,
  AthenaQueryExecutionWaiterUnsupportedStateError,
  AthenaQueryExecutionWaiterValidateError,
} from './core/errors';
import {
  classifyQueryExecutionWait,
  shouldContinueWaiting,
  type QueryExecutionWaitOutcome,
} from './core/wait-predicates';

/** Default wait interval in milliseconds between status checks. */
const DEFAULT_WAIT_INTERVAL_MS = 1000;

/**
 * Default overall wait timeout (milliseconds) when `wait()` is called without
 * `waitOptions.timeoutMs`.
 * This caps total wall-clock time from the start of `wait()` until a terminal state
 * (or error)—it is not the delay between status checks (`waitIntervalMs`).
 *
 * **Why 2 minutes:** Athena often exceeds a few seconds (queueing, cold start, moderate
 * scans). Ten seconds fails too often as a library default; unbounded or very large
 * defaults risk hanging callers. Two minutes is a practical middle ground—tight enough
 * to surface stuck work, long enough for many interactive workloads. Use a larger
 * `wait(..., { timeoutMs })` for heavy analytics or ETL.
 */
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * Throws {@link AthenaQueryExecutionWaiterAbortedError} when `signal` is already aborted.
 *
 * @param signal Optional abort signal from `wait()` options
 * @throws AthenaQueryExecutionWaiterAbortedError When `signal.aborted` is true
 */
const ensureNotAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new AthenaQueryExecutionWaiterAbortedError(signal);
  }
};

/**
 * Rejects a duration that cannot bound a wait.
 *
 * `NaN` never compares as greater than an elapsed time, and a non-positive
 * interval makes `setTimeout` wait nothing. The message names `field` only.
 *
 * @param value Resolved `timeoutMs` or `waitIntervalMs`
 * @param field Option name included in the validation message
 * @throws AthenaQueryExecutionWaiterValidateError When `value` is not a finite number greater than 0
 */
const assertPositiveFiniteMilliseconds = (
  value: number,
  field: 'timeoutMs' | 'waitIntervalMs',
): void => {
  if (Number.isFinite(value) && value > 0) {
    return;
  }
  throw new AthenaQueryExecutionWaiterValidateError(
    `${field} must be a finite number greater than 0`,
  );
};

/**
 * Waits for `ms` milliseconds, rejecting early when `signal` is aborted.
 *
 * @param ms Delay in milliseconds
 * @param signal Optional abort signal from `wait()` options
 * @throws AthenaQueryExecutionWaiterAbortedError When `signal` is aborted before or during the delay
 */
const delay = async (ms: number, signal?: AbortSignal): Promise<void> => {
  ensureNotAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      cleanup();
      reject(new AthenaQueryExecutionWaiterAbortedError(signal));
    };
    const cleanup = (): void => {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort);
  });
};

/** Sentinel for a `GetQueryExecution` race lost to the overall wait deadline. */
const GET_QUERY_EXECUTION_TIMED_OUT: unique symbol = Symbol('getQueryExecutionTimedOut');

/**
 * Sends `GetQueryExecution` and returns when Athena responds.
 *
 * The request races the time left in the overall wait. `signal` is forwarded
 * through a per-attempt controller passed as `abortSignal`, so the deadline or
 * an abort stops the in-flight call without aborting the caller's signal.
 * Other failures from `client.send` propagate to the caller.
 *
 * @param client Athena API client used for `GetQueryExecution`
 * @param queryExecutionId Query execution ID to read
 * @param signal Optional abort signal from `wait()` options
 * @param startTime Wall-clock time in milliseconds when `wait()` started
 * @param timeoutMs Effective overall timeout in milliseconds
 * @returns `GetQueryExecution` response
 * @throws AthenaQueryExecutionWaiterTimeoutError When the call does not return before the overall deadline
 * @throws AthenaQueryExecutionWaiterAbortedError When `signal` is aborted while the call is in flight
 */
const getQueryExecutionBeforeDeadline = async (
  client: AthenaClient,
  queryExecutionId: string,
  signal: AbortSignal | undefined,
  startTime: number,
  timeoutMs: number,
): Promise<GetQueryExecutionCommandOutput> => {
  const attempt = new AbortController();
  const onCallerAbort = (): void => {
    attempt.abort();
  };
  signal?.addEventListener('abort', onCallerAbort);

  const timeoutError = (): AthenaQueryExecutionWaiterTimeoutError => {
    const elapsedTime = Date.now() - startTime;
    return new AthenaQueryExecutionWaiterTimeoutError(queryExecutionId, elapsedTime, timeoutMs);
  };

  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startTime));
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    // `setTimeout(0)` loses to an already settled `send` in `Promise.race`, so a
    // zero budget has to time out before the call. Otherwise the loop never ends.
    if (remainingMs === 0) {
      throw timeoutError();
    }

    const sendPromise = client.send(new GetQueryExecutionCommand({
      QueryExecutionId: queryExecutionId,
    }), {
      abortSignal: attempt.signal,
    });
    // Aborting the attempt can reject `send` after the deadline already won the race.
    // Handle that rejection so it is not reported as unhandled.
    void sendPromise.catch(() => undefined);

    const timeoutPromise = new Promise<typeof GET_QUERY_EXECUTION_TIMED_OUT>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        attempt.abort();
        resolve(GET_QUERY_EXECUTION_TIMED_OUT);
      }, remainingMs);
    });

    const winner = await Promise.race([sendPromise, timeoutPromise]);
    if (winner === GET_QUERY_EXECUTION_TIMED_OUT) {
      throw timeoutError();
    }

    return winner;
  } catch (error: unknown) {
    ensureNotAborted(signal);
    if (timedOut) {
      throw timeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onCallerAbort);
  }
};

/**
 * Maps a status check that is no longer in progress to success or a waiter error.
 *
 * @param outcome Classification other than `continue`
 * @returns `QueryExecutionState.SUCCEEDED` when the execution succeeded
 * @throws AthenaQueryExecutionWaiterStateError When the state is `FAILED` or `CANCELLED`
 * @throws AthenaQueryExecutionWaiterMissingStateError When required status fields are missing
 * @throws AthenaQueryExecutionWaiterUnsupportedStateError When `State` is not a known {@link QueryExecutionState}
 */
const resolveTerminalOutcome = (
  outcome: Exclude<QueryExecutionWaitOutcome, { readonly kind: 'continue' }>,
): QueryExecutionState => {
  if (outcome.kind === 'succeeded') {
    return QueryExecutionState.SUCCEEDED;
  }
  if (outcome.kind === 'failed') {
    throw new AthenaQueryExecutionWaiterStateError(outcome.state, outcome.reason);
  }
  if (outcome.kind === 'missing') {
    throw new AthenaQueryExecutionWaiterMissingStateError(outcome.detail);
  }

  throw new AthenaQueryExecutionWaiterUnsupportedStateError(outcome.state);
};

/** Constructor options for {@link AthenaQueryExecutionWaiter}. */
export interface AthenaQueryExecutionWaiterOptions {
  /**
   * Default wait interval in milliseconds between status checks for `wait()` calls
   * that omit `waitIntervalMs`.
   * Increase for long-running queries to reduce API calls.
   * Each sleep is capped at the time remaining in the overall timeout.
   * Must be a finite number greater than 0. When `wait()` uses this default, an
   * invalid value throws {@link AthenaQueryExecutionWaiterValidateError} before
   * the first status check.
   * Defaults to `1000` when omitted.
   */
  waitIntervalMs?: number;
}

/** Per-call options for {@link AthenaQueryExecutionWaiter.wait}. */
export interface AthenaQueryExecutionWaitOptions {
  /**
   * Overall wall-clock timeout in milliseconds for this wait (from the start of `wait()`
   * until a terminal state). Not the delay between status checks.
   * An in-flight `GetQueryExecution` is aborted when this limit is reached.
   * Must be a finite number greater than 0. Otherwise `wait()` throws
   * {@link AthenaQueryExecutionWaiterValidateError} before the first status check.
   * Defaults to {@link DEFAULT_TIMEOUT_MS} when omitted.
   */
  timeoutMs?: number;
  /**
   * Wait interval in milliseconds between status checks for this wait.
   * Overrides the waiter's default wait interval when specified.
   * Each sleep is capped at the time remaining in the overall timeout.
   * Must be a finite number greater than 0. Otherwise `wait()` throws
   * {@link AthenaQueryExecutionWaiterValidateError} before the first status check.
   */
  waitIntervalMs?: number;
  /**
   * Optional abort signal. When aborted, waiting stops and
   * {@link AthenaQueryExecutionWaiterAbortedError} is thrown—before the next status
   * check, while `GetQueryExecution` is in flight, after a status check that is still
   * `QUEUED` or `RUNNING`, or during the wait interval.
   * A returned terminal state, missing status, or unsupported state is reported instead.
   */
  signal?: AbortSignal;
}

/**
 * Waits for an Athena query execution to reach a terminal state.
 *
 * Repeatedly calls `GetQueryExecution` until the execution becomes
 * `SUCCEEDED`, `FAILED`, or `CANCELLED`. Overall wall-clock time is bounded by
 * `waitOptions.timeoutMs` (or {@link DEFAULT_TIMEOUT_MS}); spacing between status
 * checks is controlled separately by `waitIntervalMs`. Each sleep is capped at
 * the time remaining in that timeout. An in-flight `GetQueryExecution` is
 * aborted when that deadline is reached or when `signal` aborts.
 */
export class AthenaQueryExecutionWaiter {

  /** Default wait interval used when `wait()` omits `waitIntervalMs`. */
  private readonly defaultWaitIntervalMs: number;

  /**
   * Creates a waiter that checks query execution status via `client`.
   *
   * @param client Athena API client used for `GetQueryExecution`
   * @param options Optional settings. `waitIntervalMs` sets the default delay between status checks
   */
  constructor(
    private readonly client: AthenaClient,
    options?: AthenaQueryExecutionWaiterOptions,
  ) {
    this.defaultWaitIntervalMs = options?.waitIntervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
  }

  /**
   * Waits until the given query execution completes, fails, or is cancelled.
   *
   * `GetQueryExecution` errors that the Athena client does not absorb propagate to the caller.
   *
   * @param queryExecutionId Query execution ID returned by `StartQueryExecution`
   * @param waitOptions Optional per-call settings (`timeoutMs`, `waitIntervalMs`, `signal`)
   * @returns `QueryExecutionState.SUCCEEDED` when the query completes successfully
   * @throws AthenaQueryExecutionWaiterValidateError When the resolved `timeoutMs` or `waitIntervalMs`
   * is not a finite number greater than 0. When both are invalid, the message names `timeoutMs`.
   * @throws AthenaQueryExecutionWaiterTimeoutError When the overall wait exceeds the effective timeout,
   * including when `GetQueryExecution` does not return before that deadline.
   * The error includes `queryExecutionId`, `elapsedTime`, and `timeoutMs`
   * @throws AthenaQueryExecutionWaiterAbortedError When `waitOptions.signal` is aborted
   * while the execution is still in progress, including during an in-flight `GetQueryExecution`.
   * A returned terminal state, missing status, or unsupported state is reported instead.
   * @throws AthenaQueryExecutionWaiterStateError When the final state is `FAILED` or `CANCELLED`
   * @throws AthenaQueryExecutionWaiterMissingStateError When `QueryExecution`, `Status`, or `State` is missing
   * @throws AthenaQueryExecutionWaiterUnsupportedStateError When `State` is not a known {@link QueryExecutionState}
   */
  async wait(
    queryExecutionId: string,
    waitOptions?: AthenaQueryExecutionWaitOptions,
  ): Promise<QueryExecutionState> {
    const effectiveTimeoutMs = waitOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const waitIntervalMs = waitOptions?.waitIntervalMs ?? this.defaultWaitIntervalMs;
    assertPositiveFiniteMilliseconds(effectiveTimeoutMs, 'timeoutMs');
    assertPositiveFiniteMilliseconds(waitIntervalMs, 'waitIntervalMs');
    const signal = waitOptions?.signal;
    const startTime = Date.now();

    // Check at least once. Further iterations happen only while Athena still reports QUEUED or RUNNING.
    let outcome: QueryExecutionWaitOutcome;
    do {
      ensureNotAborted(signal);

      const elapsedTime = Date.now() - startTime;
      if (elapsedTime > effectiveTimeoutMs) {
        throw new AthenaQueryExecutionWaiterTimeoutError(
          queryExecutionId,
          elapsedTime,
          effectiveTimeoutMs,
        );
      }

      const res = await getQueryExecutionBeforeDeadline(
        this.client,
        queryExecutionId,
        signal,
        startTime,
        effectiveTimeoutMs,
      );
      outcome = classifyQueryExecutionWait(res);
      if (shouldContinueWaiting(outcome)) {
        // Keep a terminal, missing, or unsupported status. Abort only while Athena
        // still reports QUEUED or RUNNING.
        ensureNotAborted(signal);
        // Do not sleep a full `waitIntervalMs` when less than that remains before
        // the overall deadline. A long interval would otherwise end about one
        // interval after `timeoutMs`.
        const remainingMs = Math.max(0, effectiveTimeoutMs - (Date.now() - startTime));
        await delay(Math.min(waitIntervalMs, remainingMs), signal);
      }
    } while (shouldContinueWaiting(outcome));

    return resolveTerminalOutcome(outcome);
  }
}
