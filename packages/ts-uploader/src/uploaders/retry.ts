import {
  extractApiErrorMessage,
  isApiError,
} from "@thunderstore/thunderstore-api";

export const DEFAULT_MAX_ATTEMPTS = 10;
export const DEFAULT_RETRY_DELAY_MS = 1000;
export const MAX_RETRY_DELAY_MS = 15_000;

export class UploadAttemptError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, code: string, retryable: boolean) {
    super(message);
    this.name = "UploadAttemptError";
    this.code = code;
    this.retryable = retryable;
  }
}

export type RetryOptions = {
  maxAttempts?: number;
  retryDelayMs?: number;
  shouldRetry?: (error: unknown) => boolean;
  shouldAbort?: () => boolean;
  aborted?: Promise<void>;
  sleep?: (ms: number, aborted?: Promise<void>) => Promise<void>;
  random?: () => number;
};

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isRetryableAttempt(error: unknown): boolean {
  return error instanceof UploadAttemptError && error.retryable;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof UploadAttemptError && error.code === "ABORTED";
}

export function isTransientError(error: unknown): boolean {
  if (error instanceof UploadAttemptError) {
    return error.retryable;
  }
  if (isApiError(error)) {
    return isTransientHttpStatus(error.response.status);
  }
  // fetch() rejects with TypeError when the connection fails before a response.
  return error instanceof TypeError;
}

export function errorIndicatesUploadComplete(error: unknown): boolean {
  return errorText(error).includes("found: upload_complete");
}

export function formatFailureMessage(error: unknown): string {
  if (isApiError(error)) {
    return extractApiErrorMessage(error);
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return "Upload failed";
}

export function computeRetryDelayMs(
  attempt: number,
  retryDelayMs: number,
  random: number
): number {
  const exponential = retryDelayMs * 2 ** (attempt - 1);
  const capped = Math.min(exponential, MAX_RETRY_DELAY_MS);
  return Math.floor(Math.max(0, random) * capped);
}

export function sleep(ms: number, aborted?: Promise<void>): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!aborted) {
      return;
    }
    aborted.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      }
    );
  });
}

export async function retryAsync<T>(
  operation: (attempt: number, maxAttempts: number) => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const shouldRetry = options.shouldRetry ?? isTransientError;
  const shouldAbort = options.shouldAbort ?? (() => false);
  const sleepFn = options.sleep ?? sleep;
  const random = options.random ?? Math.random;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (shouldAbort()) {
      throw abortError(lastError);
    }
    try {
      return await operation(attempt, maxAttempts);
    } catch (error) {
      lastError = error;
      const retrying =
        attempt < maxAttempts && shouldRetry(error) && !shouldAbort();
      if (!retrying) {
        throw error;
      }
      const delay = computeRetryDelayMs(attempt, retryDelayMs, random());
      await sleepFn(delay, options.aborted);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Upload failed");
}

function abortError(lastError: unknown): Error {
  if (isAbortError(lastError)) {
    return lastError as UploadAttemptError;
  }
  return new UploadAttemptError("Upload was aborted", "ABORTED", false);
}

function errorText(error: unknown): string {
  if (isApiError(error)) {
    return `${error.message} ${extractApiErrorMessage(error)} ${JSON.stringify(
      error.responseJson ?? ""
    )}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
