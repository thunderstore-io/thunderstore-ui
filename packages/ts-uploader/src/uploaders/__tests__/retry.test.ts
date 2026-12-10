import { describe, expect, it } from "vitest";

import { ApiError } from "@thunderstore/thunderstore-api";

import {
  MAX_RETRY_DELAY_MS,
  UploadAttemptError,
  computeRetryDelayMs,
  isTransientHttpStatus,
  retryAsync,
} from "../retry";

describe("retryAsync", () => {
  it("retries transient failures with capped backoff and keeps the last error", async () => {
    const sleeps: number[] = [];
    let attempts = 0;

    await expect(
      retryAsync(
        async () => {
          attempts += 1;
          throw new TypeError("Failed to fetch");
        },
        {
          maxAttempts: 10,
          retryDelayMs: 1000,
          random: () => 0.999,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }
      )
    ).rejects.toThrow("Failed to fetch");

    expect(attempts).toBe(10);
    expect(sleeps).toHaveLength(9);
    expect(sleeps[0]).toBe(Math.floor(0.999 * 1000));
    expect(sleeps[1]).toBe(Math.floor(0.999 * 2000));
    expect(sleeps[3]).toBe(Math.floor(0.999 * 8000));
    expect(sleeps[4]).toBe(Math.floor(0.999 * MAX_RETRY_DELAY_MS));
    expect(sleeps[8]).toBe(Math.floor(0.999 * MAX_RETRY_DELAY_MS));
  });

  it("does not retry a non-transient client error", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const error = new ApiError({
      message: "400: Bad Request",
      response: {
        status: 400,
        statusText: "Bad Request",
        headers: {},
        url: "http://thunderstore.localhost",
      },
      responseJson: { detail: "Upload size exceeds the maximum" },
    });

    await expect(
      retryAsync(
        async () => {
          attempts += 1;
          throw error;
        },
        {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }
      )
    ).rejects.toBe(error);

    expect(attempts).toBe(1);
    expect(sleeps).toHaveLength(0);
  });

  it("stops before sleeping when the upload is already aborted", async () => {
    let attempts = 0;

    await expect(
      retryAsync(
        async () => {
          attempts += 1;
          throw new TypeError("Failed to fetch");
        },
        {
          shouldAbort: () => true,
          sleep: async () => {
            throw new Error("slept after abort");
          },
        }
      )
    ).rejects.toThrow("Upload was aborted");

    expect(attempts).toBe(0);
  });

  it("does not retry an aborted part attempt", async () => {
    let attempts = 0;

    await expect(
      retryAsync(
        async () => {
          attempts += 1;
          throw new UploadAttemptError("Upload was aborted", "ABORTED", false);
        },
        {
          shouldRetry: (error) =>
            error instanceof UploadAttemptError && error.retryable,
          sleep: async () => {
            throw new Error("slept after abort");
          },
        }
      )
    ).rejects.toThrow("Upload was aborted");

    expect(attempts).toBe(1);
  });
});

describe("computeRetryDelayMs", () => {
  it("grows until the cap", () => {
    expect(computeRetryDelayMs(1, 1000, 1)).toBe(1000);
    expect(computeRetryDelayMs(2, 1000, 1)).toBe(2000);
    expect(computeRetryDelayMs(5, 1000, 1)).toBe(MAX_RETRY_DELAY_MS);
    expect(computeRetryDelayMs(10, 1000, 0)).toBe(0);
  });
});

describe("isTransientHttpStatus", () => {
  it("retries timeouts, rate limits, and server errors only", () => {
    expect(isTransientHttpStatus(408)).toBe(true);
    expect(isTransientHttpStatus(429)).toBe(true);
    expect(isTransientHttpStatus(500)).toBe(true);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(400)).toBe(false);
    expect(isTransientHttpStatus(403)).toBe(false);
    expect(isTransientHttpStatus(404)).toBe(false);
  });
});
