import { AthenaClient, QueryExecutionState } from '@aws-sdk/client-athena';
import {
  AthenaQueryExecutionWaiter,
  AthenaQueryExecutionWaiterAbortedError,
  AthenaQueryExecutionWaiterMissingStateError,
  AthenaQueryExecutionWaiterStateError,
  AthenaQueryExecutionWaiterTimeoutError,
  AthenaQueryExecutionWaiterUnsupportedStateError,
  AthenaQueryExecutionWaiterValidateError,
} from '../src/index';

/**
 * AthenaClient is a class. Tests only call `send`, so the double is asserted
 * at that boundary instead of using `any`.
 */
const asClient = (send: unknown): AthenaClient => ({ send } as unknown as AthenaClient);

describe('AthenaQueryExecutionWaiter', () => {
  const queryExecutionId = 'test-query-id';

  describe('wait', () => {
    it('should return "SUCCEEDED" when state is SUCCEEDED', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.SUCCEEDED },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      const result = await waiter.wait(queryExecutionId);

      expect(result).toBe(QueryExecutionState.SUCCEEDED);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterStateError with reason when state is FAILED', async () => {
      const reason = 'Table not found';
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.FAILED, StateChangeReason: reason },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterStateError);
      expect((err as Error).message).toBe(
        `Athena query execution failed with state ${QueryExecutionState.FAILED}: ${reason}`,
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterStateError with reason when state is CANCELLED', async () => {
      const reason = 'User cancelled';
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.CANCELLED, StateChangeReason: reason },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterStateError);
      expect((err as Error).message).toBe(
        `Athena query execution was cancelled with state ${QueryExecutionState.CANCELLED}: ${reason}`,
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterMissingStateError when QueryExecution is missing', async () => {
      const mockSend = jest.fn().mockResolvedValue({});
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(waiter.wait(queryExecutionId)).rejects.toBeInstanceOf(
        AthenaQueryExecutionWaiterMissingStateError,
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterMissingStateError when State is missing', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: { Status: {} },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(waiter.wait(queryExecutionId)).rejects.toBeInstanceOf(
        AthenaQueryExecutionWaiterMissingStateError,
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterUnsupportedStateError for unknown state', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: { Status: { State: 'FUTURE_STATE' } },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(waiter.wait(queryExecutionId)).rejects.toBeInstanceOf(
        AthenaQueryExecutionWaiterUnsupportedStateError,
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should propagate GetQueryExecution errors from the client', async () => {
      const cause = new Error('AccessDeniedException');
      const mockSend = jest.fn().mockRejectedValue(cause);
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(waiter.wait(queryExecutionId)).rejects.toBe(cause);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should return "SUCCEEDED" after RUNNING then SUCCEEDED', async () => {
      const mockSend = jest
        .fn()
        .mockResolvedValueOnce({
          QueryExecution: {
            Status: { State: QueryExecutionState.RUNNING },
          },
        })
        .mockResolvedValueOnce({
          QueryExecution: {
            Status: { State: QueryExecutionState.SUCCEEDED },
          },
        });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      const result = await waiter.wait(queryExecutionId);

      expect(result).toBe(QueryExecutionState.SUCCEEDED);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should throw AthenaQueryExecutionWaiterTimeoutError when timeout is exceeded', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.RUNNING },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);
      const timeoutMs = 100;

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId, { timeoutMs, waitIntervalMs: 10 });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterTimeoutError);
      const timeoutErr = err as AthenaQueryExecutionWaiterTimeoutError;
      expect(timeoutErr.queryExecutionId).toBe(queryExecutionId);
      expect(timeoutErr.timeoutMs).toBe(timeoutMs);
      expect(timeoutErr.elapsedTime).toBeGreaterThanOrEqual(timeoutMs);
      const timedOutMessage = `Athena query execution ${queryExecutionId} timed out after `
        + `${timeoutErr.elapsedTime}ms (timeoutMs: ${timeoutMs})`;
      expect(timeoutErr.message).toBe(timedOutMessage);
      expect(mockSend).toHaveBeenCalled();
    });

    it('should cap the wait interval at the time remaining in the overall timeout', async () => {
      const timeoutMs = 1000;
      const waitIntervalMs = 30_000;
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.RUNNING },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      jest.useFakeTimers();
      try {
        const pending = waiter.wait(queryExecutionId, {
          timeoutMs,
          waitIntervalMs,
        }).catch((error: unknown) => error);

        await jest.advanceTimersByTimeAsync(0);
        expect(mockSend).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(timeoutMs);

        const err = await pending;
        expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterTimeoutError);
        const timeoutErr = err as AthenaQueryExecutionWaiterTimeoutError;
        expect(timeoutErr.queryExecutionId).toBe(queryExecutionId);
        expect(timeoutErr.timeoutMs).toBe(timeoutMs);
        expect(timeoutErr.elapsedTime).toBeGreaterThanOrEqual(timeoutMs);
        expect(timeoutErr.elapsedTime).toBeLessThan(waitIntervalMs);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should use waitOptions.timeoutMs when provided', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.RUNNING },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client, { waitIntervalMs: 10 });

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId, { timeoutMs: 120 });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterTimeoutError);
      const timeoutErr = err as AthenaQueryExecutionWaiterTimeoutError;
      expect(timeoutErr.queryExecutionId).toBe(queryExecutionId);
      expect(timeoutErr.timeoutMs).toBe(120);
      expect(timeoutErr.elapsedTime).toBeGreaterThanOrEqual(120);
      expect(mockSend).toHaveBeenCalled();
    });

    it('should throw AthenaQueryExecutionWaiterTimeoutError when GetQueryExecution does not return before the overall timeout', async () => {
      const timeoutMs = 5_000;
      const controller = new AbortController();
      const mockSend = jest.fn<Promise<never>, [unknown, { abortSignal?: AbortSignal }?]>(
        () => new Promise<never>(() => {
          // Stays pending so only the overall timeout can settle wait().
        }),
      );
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      jest.useFakeTimers();
      try {
        const pending = waiter.wait(queryExecutionId, {
          timeoutMs,
          signal: controller.signal,
        }).catch((error: unknown) => error);
        const abortSignal = mockSend.mock.calls[0]?.[1]?.abortSignal;

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(abortSignal).toBeInstanceOf(AbortSignal);
        expect(abortSignal).not.toBe(controller.signal);

        await jest.advanceTimersByTimeAsync(timeoutMs);

        const err = await pending;
        expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterTimeoutError);
        const timeoutErr = err as AthenaQueryExecutionWaiterTimeoutError;
        expect(timeoutErr.queryExecutionId).toBe(queryExecutionId);
        expect(timeoutErr.timeoutMs).toBe(timeoutMs);
        expect(timeoutErr.elapsedTime).toBeGreaterThanOrEqual(timeoutMs);
        expect(abortSignal?.aborted).toBe(true);
        expect(controller.signal.aborted).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should use waitIntervalMs from constructor options', async () => {
      const waitIntervalMs = 200;
      const mockSend = jest
        .fn()
        .mockResolvedValueOnce({
          QueryExecution: { Status: { State: QueryExecutionState.RUNNING } },
        })
        .mockResolvedValueOnce({
          QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } },
        });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client, { waitIntervalMs });

      jest.useFakeTimers();
      try {
        const p = waiter.wait(queryExecutionId);
        // Yield so the in-flight status check settles and the wait interval is armed.
        await jest.advanceTimersByTimeAsync(0);
        expect(mockSend).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(waitIntervalMs);
        const result = await p;

        expect(result).toBe(QueryExecutionState.SUCCEEDED);
        expect(mockSend).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should use waitIntervalMs from wait() options and override constructor default', async () => {
      const mockSend = jest
        .fn()
        .mockResolvedValueOnce({
          QueryExecution: { Status: { State: QueryExecutionState.RUNNING } },
        })
        .mockResolvedValueOnce({
          QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } },
        });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client, { waitIntervalMs: 5000 });
      const callWaitIntervalMs = 150;

      jest.useFakeTimers();
      try {
        const p = waiter.wait(queryExecutionId, {
          timeoutMs: 10000,
          waitIntervalMs: callWaitIntervalMs,
        });
        // Yield so the in-flight status check settles and the wait interval is armed.
        await jest.advanceTimersByTimeAsync(0);
        expect(mockSend).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(callWaitIntervalMs);
        const result = await p;

        expect(result).toBe(QueryExecutionState.SUCCEEDED);
        expect(mockSend).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should throw AthenaQueryExecutionWaiterAbortedError when signal is already aborted', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.RUNNING },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);
      const controller = new AbortController();
      controller.abort();

      await expect(
        waiter.wait(queryExecutionId, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(AthenaQueryExecutionWaiterAbortedError);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should throw AthenaQueryExecutionWaiterAbortedError when signal is aborted during wait interval', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.RUNNING },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);
      const controller = new AbortController();
      const waitIntervalMs = 200;

      jest.useFakeTimers();
      try {
        const p = waiter.wait(queryExecutionId, {
          waitIntervalMs,
          signal: controller.signal,
        });
        // Yield so the in-flight status check settles and the wait interval is armed.
        await jest.advanceTimersByTimeAsync(0);
        expect(mockSend).toHaveBeenCalledTimes(1);

        controller.abort();
        jest.advanceTimersByTime(waitIntervalMs);

        await expect(p).rejects.toBeInstanceOf(AthenaQueryExecutionWaiterAbortedError);
        expect(mockSend).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should throw AthenaQueryExecutionWaiterAbortedError when signal is aborted after API response', async () => {
      const controller = new AbortController();
      const mockSend = jest
        .fn()
        .mockImplementation(async () => {
          controller.abort();
          return {
            QueryExecution: {
              Status: { State: QueryExecutionState.RUNNING },
            },
          };
        });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(
        waiter.wait(queryExecutionId, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(AthenaQueryExecutionWaiterAbortedError);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should return SUCCEEDED when the signal is aborted after a successful status', async () => {
      const controller = new AbortController();
      const mockSend = jest.fn().mockImplementation(async () => {
        controller.abort();
        return {
          QueryExecution: {
            Status: { State: QueryExecutionState.SUCCEEDED },
          },
        };
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      const result = await waiter.wait(queryExecutionId, { signal: controller.signal });

      expect(result).toBe(QueryExecutionState.SUCCEEDED);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        QueryExecutionState.FAILED,
        'Table not found',
        `Athena query execution failed with state ${QueryExecutionState.FAILED}: Table not found`,
      ],
      [
        QueryExecutionState.CANCELLED,
        'User cancelled',
        `Athena query execution was cancelled with state ${QueryExecutionState.CANCELLED}: User cancelled`,
      ],
    ] as const)(
      'should throw AthenaQueryExecutionWaiterStateError when the signal is aborted after %s',
      async (state, reason, message) => {
        const controller = new AbortController();
        const mockSend = jest.fn().mockImplementation(async () => {
          controller.abort();
          return {
            QueryExecution: {
              Status: { State: state, StateChangeReason: reason },
            },
          };
        });
        const client = asClient(mockSend);
        const waiter = new AthenaQueryExecutionWaiter(client);

        let err: unknown;
        try {
          await waiter.wait(queryExecutionId, { signal: controller.signal });
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterStateError);
        expect((err as Error).message).toBe(message);
        expect(mockSend).toHaveBeenCalledTimes(1);
      },
    );

    it('should throw AthenaQueryExecutionWaiterMissingStateError when the signal is aborted and QueryExecution is missing', async () => {
      const controller = new AbortController();
      const mockSend = jest.fn().mockImplementation(async () => {
        controller.abort();
        return {};
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(
        waiter.wait(queryExecutionId, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(AthenaQueryExecutionWaiterMissingStateError);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterUnsupportedStateError when the signal is aborted after an unknown state', async () => {
      const controller = new AbortController();
      const mockSend = jest.fn().mockImplementation(async () => {
        controller.abort();
        return {
          QueryExecution: {
            Status: { State: 'FUTURE_STATE' },
          },
        };
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      await expect(
        waiter.wait(queryExecutionId, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(AthenaQueryExecutionWaiterUnsupportedStateError);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should throw AthenaQueryExecutionWaiterAbortedError when signal is aborted during GetQueryExecution', async () => {
      const controller = new AbortController();
      const mockSend = jest.fn<Promise<never>, [unknown, { abortSignal?: AbortSignal }?]>(
        (_command, options) => new Promise<never>((_resolve, reject) => {
          options?.abortSignal?.addEventListener('abort', () => {
            reject(new Error('GetQueryExecution aborted'));
          });
        }),
      );
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);
      const pending = waiter.wait(queryExecutionId, {
        signal: controller.signal,
        timeoutMs: 60_000,
      });
      const abortSignal = mockSend.mock.calls[0]?.[1]?.abortSignal;

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(abortSignal).toBeInstanceOf(AbortSignal);
      expect(abortSignal).not.toBe(controller.signal);

      controller.abort();

      await expect(pending).rejects.toBeInstanceOf(AthenaQueryExecutionWaiterAbortedError);
      expect(abortSignal?.aborted).toBe(true);
    });

    const nonPositiveOrNonFiniteMs = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
    ];

    it.each(nonPositiveOrNonFiniteMs)(
      'should throw AthenaQueryExecutionWaiterValidateError when timeoutMs is %p',
      async (timeoutMs) => {
        const mockSend = jest.fn();
        const client = asClient(mockSend);
        const waiter = new AthenaQueryExecutionWaiter(client);

        let err: unknown;
        try {
          await waiter.wait(queryExecutionId, { timeoutMs });
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterValidateError);
        expect((err as Error).message).toBe('timeoutMs must be a finite number greater than 0');
        expect(mockSend).not.toHaveBeenCalled();
      },
    );

    it.each(nonPositiveOrNonFiniteMs)(
      'should throw AthenaQueryExecutionWaiterValidateError when waitIntervalMs is %p',
      async (waitIntervalMs) => {
        const mockSend = jest.fn();
        const client = asClient(mockSend);
        const waiter = new AthenaQueryExecutionWaiter(client);

        let err: unknown;
        try {
          await waiter.wait(queryExecutionId, { waitIntervalMs });
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterValidateError);
        expect((err as Error).message).toBe('waitIntervalMs must be a finite number greater than 0');
        expect(mockSend).not.toHaveBeenCalled();
      },
    );

    it('should reject a non-finite constructor waitIntervalMs when wait() does not override it', async () => {
      const mockSend = jest.fn();
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client, { waitIntervalMs: Number.NaN });

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterValidateError);
      expect((err as Error).message).toBe('waitIntervalMs must be a finite number greater than 0');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should use a positive per-call waitIntervalMs when the constructor default is invalid', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.SUCCEEDED },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client, { waitIntervalMs: -1 });

      const result = await waiter.wait(queryExecutionId, { waitIntervalMs: 10 });

      expect(result).toBe(QueryExecutionState.SUCCEEDED);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should name timeoutMs when timeoutMs and waitIntervalMs are both invalid', async () => {
      const mockSend = jest.fn();
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId, { timeoutMs: Number.NaN, waitIntervalMs: -5 });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterValidateError);
      expect((err as Error).message).toBe('timeoutMs must be a finite number greater than 0');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should reject an invalid timeoutMs before an already aborted signal', async () => {
      const mockSend = jest.fn();
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);
      const controller = new AbortController();
      controller.abort();

      let err: unknown;
      try {
        await waiter.wait(queryExecutionId, { timeoutMs: Number.NaN, signal: controller.signal });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AthenaQueryExecutionWaiterValidateError);
      expect((err as Error).message).toBe('timeoutMs must be a finite number greater than 0');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should accept a fractional timeoutMs and waitIntervalMs', async () => {
      const mockSend = jest.fn().mockResolvedValue({
        QueryExecution: {
          Status: { State: QueryExecutionState.SUCCEEDED },
        },
      });
      const client = asClient(mockSend);
      const waiter = new AthenaQueryExecutionWaiter(client);

      const result = await waiter.wait(queryExecutionId, { timeoutMs: 0.5, waitIntervalMs: 0.5 });

      expect(result).toBe(QueryExecutionState.SUCCEEDED);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });
});
