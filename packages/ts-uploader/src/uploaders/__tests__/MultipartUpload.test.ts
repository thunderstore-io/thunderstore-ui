import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MultipartUpload } from "../MultipartUpload";
import type { UploadPartUrl, UserMedia } from "../types";

class FakeXHR {
  static created: FakeXHR[] = [];
  static inFlight = 0;
  static peak = 0;
  static onSend: (xhr: FakeXHR) => void = () => {};

  status = 0;
  aborted = false;
  done = false;
  url = "";
  method = "";
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private responseHeaders: Record<string, string> = {};
  private counted = false;

  constructor() {
    FakeXHR.created.push(this);
  }

  static reset() {
    FakeXHR.created = [];
    FakeXHR.inFlight = 0;
    FakeXHR.peak = 0;
    FakeXHR.onSend = () => {};
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader() {}

  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }

  send() {
    this.counted = true;
    FakeXHR.inFlight += 1;
    FakeXHR.peak = Math.max(FakeXHR.peak, FakeXHR.inFlight);
    FakeXHR.onSend(this);
  }

  abort() {
    this.aborted = true;
    if (this.done) {
      return;
    }
    this.finish();
    this.onabort?.();
  }

  fail(status: number) {
    if (this.done) {
      return;
    }
    this.status = status;
    this.finish();
    this.onload?.();
  }

  succeed() {
    if (this.done) {
      return;
    }
    this.status = 200;
    this.responseHeaders.etag = `"etag-${this.url}"`;
    this.finish();
    this.onload?.();
  }

  progress(loaded: number, total: number) {
    this.upload.onprogress?.({
      lengthComputable: true,
      loaded,
      total,
    } as ProgressEvent);
  }

  private finish() {
    this.done = true;
    if (this.counted) {
      this.counted = false;
      FakeXHR.inFlight -= 1;
    }
  }
}

function userMedia(overrides: Partial<UserMedia> = {}): UserMedia {
  return {
    uuid: "uuid-1",
    datetime_created: "2020-01-01T00:00:00Z",
    expiry: "2020-01-02T00:00:00Z",
    status: "upload_created",
    filename: "pkg.zip",
    size: 100,
    ...overrides,
  };
}

function partUrls(count: number, partSize: number): UploadPartUrl[] {
  return Array.from({ length: count }, (_, index) => ({
    part_number: index + 1,
    url: `http://s3.local/part-${index + 1}`,
    offset: index * partSize,
    length: partSize,
  }));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchMock = vi.fn();

function fetchCount(fragment: string): number {
  return fetchMock.mock.calls.filter((call) =>
    String(call[0]).includes(fragment)
  ).length;
}

function installFetch(handlers?: {
  initiate?: () => Response | Promise<Response>;
  finish?: () => Response | Promise<Response>;
  abort?: () => Response | Promise<Response>;
}) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("initiate-upload")) {
      return handlers?.initiate
        ? handlers.initiate()
        : json({
            user_media: userMedia(),
            upload_urls: partUrls(1, 100),
          });
    }
    if (url.includes("finish-upload")) {
      return handlers?.finish
        ? handlers.finish()
        : json(userMedia({ status: "upload_complete" }));
    }
    if (url.includes("abort-upload")) {
      return handlers?.abort
        ? handlers.abort()
        : json(userMedia({ status: "upload_aborted" }));
    }
    throw new Error(`Unexpected request ${url}`);
  });
}

async function flush() {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for upload state");
}

describe("MultipartUpload", () => {
  const requestConfig = () => ({ apiHost: "http://thunderstore.localhost" });

  beforeEach(() => {
    FakeXHR.reset();
    vi.stubGlobal("XMLHttpRequest", FakeXHR);
    fetchMock.mockReset();
    installFetch();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    FakeXHR.reset();
  });

  it("retries a part and drops failed bytes from progress", async () => {
    const media = userMedia({ size: 200 });
    installFetch({
      initiate: () =>
        json({
          user_media: media,
          upload_urls: partUrls(2, 100),
        }),
    });
    const attempts = new Map<string, number>();
    FakeXHR.onSend = (xhr) => {
      const count = (attempts.get(xhr.url) ?? 0) + 1;
      attempts.set(xhr.url, count);
      if (xhr.url.endsWith("part-2") && count <= 2) {
        xhr.progress(40, 100);
        xhr.fail(503);
        return;
      }
      xhr.progress(100, 100);
      xhr.succeed();
    };

    const file = new File([new Uint8Array(200)], "pkg.zip");
    const upload = new MultipartUpload(
      { file, maxConcurrentUploads: 1 },
      requestConfig,
      { retryDelay: 1 }
    );
    const samples: number[] = [];
    upload.onProgress.addListener((progress) => {
      samples.push(progress.complete);
    });

    await upload.start();

    expect(attempts.get("http://s3.local/part-1")).toBe(1);
    expect(attempts.get("http://s3.local/part-2")).toBe(3);
    expect(Math.max(...samples)).toBeLessThanOrEqual(200);
    const partial = samples.indexOf(140);
    expect(partial).toBeGreaterThan(-1);
    expect(samples.slice(partial + 1)).toContain(100);
    expect(samples.at(-1)).toBe(200);
    expect(upload.progress.metrics.retryCount).toBe(2);
    expect(upload.handle.status).toBe("upload_complete");
    expect(fetchCount("abort-upload")).toBe(0);
  });

  it("stops after 10 attempts and reports the part error", async () => {
    FakeXHR.onSend = (xhr) => {
      xhr.fail(503);
    };
    const file = new File([new Uint8Array(100)], "pkg.zip");
    const upload = new MultipartUpload({ file }, requestConfig, {
      retryDelay: 1,
    });

    await expect(upload.start()).rejects.toThrow("Part 1 failed: HTTP 503");

    expect(FakeXHR.created).toHaveLength(10);
    expect(fetchCount("finish-upload")).toBe(0);
    expect(fetchCount("abort-upload")).toBe(1);
    expect(upload.currentStatus).toBe("failed");
    expect(upload.progress.error?.message).toBe("Part 1 failed: HTTP 503");

    const createdAfterFailure = FakeXHR.created.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(FakeXHR.created).toHaveLength(createdAfterFailure);
  });

  it("uploads at most 3 parts at the same time", async () => {
    installFetch({
      initiate: () =>
        json({
          user_media: userMedia({ size: 6 }),
          upload_urls: partUrls(6, 1),
        }),
    });
    const file = new File([new Uint8Array(6)], "pkg.zip");
    const upload = new MultipartUpload({ file }, requestConfig);
    let settled = false;
    const pending = upload.start().finally(() => {
      settled = true;
    });

    await waitFor(() => FakeXHR.inFlight === 3);
    expect(FakeXHR.created).toHaveLength(3);
    expect(FakeXHR.peak).toBe(3);

    for (let guard = 0; guard < 30 && !settled; guard += 1) {
      expect(FakeXHR.inFlight).toBeLessThanOrEqual(3);
      const open = FakeXHR.created.find((xhr) => !xhr.done);
      if (!open) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      const before = FakeXHR.created.length;
      open.succeed();
      if (before < 6) {
        await waitFor(() => settled || FakeXHR.created.length > before);
      }
      expect(FakeXHR.peak).toBe(3);
    }

    await pending;
    expect(FakeXHR.created).toHaveLength(6);
    expect(FakeXHR.peak).toBe(3);
  });

  it("aborts in-flight parts and does not start queued parts", async () => {
    installFetch({
      initiate: () =>
        json({
          user_media: userMedia({ size: 4 }),
          upload_urls: partUrls(4, 1),
        }),
    });
    let releaseFailure: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    FakeXHR.onSend = (xhr) => {
      if (xhr.url.endsWith("part-1")) {
        void gate.then(() => xhr.fail(400));
      }
    };

    const file = new File([new Uint8Array(4)], "pkg.zip");
    const upload = new MultipartUpload({ file }, requestConfig);
    const pending = upload.start();

    await waitFor(
      () =>
        FakeXHR.created.filter((xhr) => xhr.url.endsWith("part-1")).length ===
          1 && FakeXHR.inFlight === 3
    );
    expect(FakeXHR.created).toHaveLength(3);
    releaseFailure?.();

    await expect(pending).rejects.toThrow("Part 1 failed: HTTP 400");
    expect(FakeXHR.created).toHaveLength(3);
    expect(
      FakeXHR.created.filter((xhr) => xhr.url.endsWith("part-4"))
    ).toHaveLength(0);
    expect(
      FakeXHR.created
        .filter((xhr) => !xhr.url.endsWith("part-1"))
        .every((xhr) => xhr.aborted)
    ).toBe(true);
    expect(fetchCount("abort-upload")).toBe(1);
    expect(fetchCount("finish-upload")).toBe(0);
    await flush();
    expect(FakeXHR.created).toHaveLength(3);
  });

  it("retries finish on a server error and then completes", async () => {
    FakeXHR.onSend = (xhr) => xhr.succeed();
    let finishCalls = 0;
    installFetch({
      finish: () => {
        finishCalls += 1;
        if (finishCalls === 1) {
          return json({ detail: "unavailable" }, 503);
        }
        return json(userMedia({ status: "upload_complete" }));
      },
    });

    const upload = new MultipartUpload(
      { file: new File([new Uint8Array(100)], "pkg.zip") },
      requestConfig,
      { retryDelay: 1 }
    );
    await upload.start();

    expect(finishCalls).toBe(2);
    expect(upload.handle.status).toBe("upload_complete");
  });

  it("does not retry a client error from finish", async () => {
    FakeXHR.onSend = (xhr) => xhr.succeed();
    installFetch({
      finish: () =>
        json(
          {
            non_field_errors: [
              "Invalid upload state. Expected: upload_created; found: upload_error",
            ],
          },
          400
        ),
    });

    const upload = new MultipartUpload(
      { file: new File([new Uint8Array(100)], "pkg.zip") },
      requestConfig
    );

    await expect(upload.start()).rejects.toThrow(/found: upload_error/);
    expect(fetchCount("finish-upload")).toBe(1);
    expect(fetchCount("abort-upload")).toBe(0);
  });

  it("treats a lost finish response for a completed upload as success", async () => {
    FakeXHR.onSend = (xhr) => xhr.succeed();
    installFetch({
      finish: () =>
        json(
          {
            non_field_errors: [
              "Invalid upload state. Expected: upload_created; found: upload_complete",
            ],
          },
          400
        ),
    });

    const upload = new MultipartUpload(
      { file: new File([new Uint8Array(100)], "pkg.zip") },
      requestConfig
    );

    await upload.start();
    expect(upload.handle.status).toBe("upload_complete");
    expect(fetchCount("finish-upload")).toBe(1);
    expect(fetchCount("abort-upload")).toBe(0);
  });

  it("does not retry a client error from initiate", async () => {
    installFetch({
      initiate: () =>
        json(
          {
            non_field_errors: ["Upload size exceeds the maximum allowed size"],
          },
          400
        ),
    });

    const upload = new MultipartUpload(
      { file: new File([new Uint8Array(100)], "pkg.zip") },
      requestConfig
    );

    await expect(upload.start()).rejects.toThrow(
      /Upload size exceeds the maximum allowed size/
    );
    expect(fetchCount("initiate-upload")).toBe(1);
    expect(FakeXHR.created).toHaveLength(0);
    expect(fetchCount("finish-upload")).toBe(0);
  });

  it("retries initiate when the connection fails", async () => {
    FakeXHR.onSend = (xhr) => xhr.succeed();
    let initiateCalls = 0;
    installFetch({
      initiate: () => {
        initiateCalls += 1;
        if (initiateCalls === 1) {
          throw new TypeError("Failed to fetch");
        }
        return json({
          user_media: userMedia(),
          upload_urls: partUrls(1, 100),
        });
      },
    });

    const upload = new MultipartUpload(
      { file: new File([new Uint8Array(100)], "pkg.zip") },
      requestConfig,
      { retryDelay: 1 }
    );
    await upload.start();

    expect(initiateCalls).toBe(2);
    expect(upload.handle.status).toBe("upload_complete");
  });
});
