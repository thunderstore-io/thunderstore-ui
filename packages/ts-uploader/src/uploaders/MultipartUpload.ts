import { GraphExecutor, GraphNode } from "@thunderstore/graph-system";
import {
  type RequestConfig,
  postUsermediaAbort,
  postUsermediaFinish,
  postUsermediaInitiate,
} from "@thunderstore/thunderstore-api";
import { TypedEventEmitter } from "@thunderstore/typed-event-emitter";

import { getMD5WorkerManager } from "../workers";
import { BaseUpload } from "./BaseUpload";
import { Semaphore } from "./concurrency";
import {
  DEFAULT_MAX_ATTEMPTS,
  UploadAttemptError,
  errorIndicatesUploadComplete,
  formatFailureMessage,
  isAbortError,
  isRetryableAttempt,
  isTransientError,
  isTransientHttpStatus,
  retryAsync,
} from "./retry";
import type {
  CompletePartState,
  CompleteUpload,
  FinalizedUpload,
  MultiPartUploadOptions,
  PartState,
  PreparedUpload,
  UploadConfig,
  UploadPartStatus,
  UploadPartUrl,
  UploadProgress,
  UploadStatus,
  UserMedia,
} from "./types";
import { slicePart } from "./utls";

export interface UploadPart {
  payload: Blob;
  meta: {
    part_number: number;
    url: string;
  };
  etag?: string;
}

export interface PartState {
  part: UploadPart;
  uniqueId: string;
  state: UploadPartStatus;
  etag: string | undefined;
  error: string | undefined;
  checksum: string | undefined;
}

export interface PreparedPartState extends Omit<PartState, "checksum"> {
  checksum: string;
}

export interface CompletePartState extends Omit<PreparedPartState, "etag"> {
  etag: string;
}

export type PartStates = {
  [key: string]: PartState;
};

export interface IUploadHandle {
  get progress(): UploadProgress;
  onProgress: TypedEventEmitter<UploadProgress>;
}

type UploadInputs = {
  file: File;
  requestConfig: () => RequestConfig;
  MPU: MultipartUpload;
};

type CreatedUpload = UploadInputs & {
  uploadUrls: UploadPartUrl[];
  usermedia: UserMedia;
};

type PartsReady = {
  upload: PreparedUpload;
  MPU: MultipartUpload;
};

type UploadedParts = {
  tuples: [PreparedUpload, CompletePartState][];
  MPU: MultipartUpload;
};

type ConfirmedUpload = {
  upload: CompleteUpload;
  MPU: MultipartUpload;
};

export class MultipartUpload extends BaseUpload {
  private file: File;
  private _handle?: UserMedia;
  private requestConfig: () => RequestConfig;
  private executor?: GraphExecutor<ConfirmedUpload, FinalizedUpload>;
  private graphCompleteListener?: () => void;
  private activeRequests = new Set<XMLHttpRequest>();
  private _terminalError?: Error;
  private serverAbort?: Promise<void>;
  private resolveStop: () => void = () => {};
  private stopPromise: Promise<void>;

  constructor(
    options: MultiPartUploadOptions,
    requestConfig: () => RequestConfig,
    config?: UploadConfig
  ) {
    super({
      maxRetries: DEFAULT_MAX_ATTEMPTS,
      maxConcurrentUploads: options.maxConcurrentUploads ?? 3,
      ...config,
    });
    this.file = options.file;
    this.metrics.totalBytes = this.file.size;
    this._handle = undefined;
    this.requestConfig = requestConfig;
    this.executor = undefined;
    this.graphCompleteListener = undefined;
    this.stopPromise = new Promise((resolve) => {
      this.resolveStop = resolve;
    });
  }

  get handle(): UserMedia {
    if (this._handle === undefined) {
      throw new Error("MultipartUpload.handle accessed before set");
    }

    return this._handle;
  }

  set handle(handle: UserMedia) {
    this._handle = handle;
  }

  get currentStatus(): UploadStatus {
    return this.status;
  }

  get concurrencyLimit(): number {
    return this.config.maxConcurrentUploads ?? 3;
  }

  get terminalError(): Error | undefined {
    return this._terminalError;
  }

  isStopped(): boolean {
    return (
      this.status === "failed" ||
      this.status === "aborted" ||
      this.status === "paused"
    );
  }

  runWithRetry<T>(
    operation: (attempt: number, maxAttempts: number) => Promise<T>,
    shouldRetry: (error: unknown) => boolean = isRetryableAttempt
  ): Promise<T> {
    return this.retryOperation(operation, shouldRetry);
  }

  noteRetry(): void {
    this.metrics.retryCount += 1;
  }

  resetPartProgress(uniqueId: string, total: number): void {
    this.updateProgress(uniqueId, {
      total,
      complete: 0,
      status: "pending",
    });
  }

  trackRequest(xhr: XMLHttpRequest): void {
    this.activeRequests.add(xhr);
  }

  untrackRequest(xhr: XMLHttpRequest): void {
    this.activeRequests.delete(xhr);
  }

  claimFailure(error: Error): boolean {
    if (
      this._terminalError ||
      this.status === "failed" ||
      this.status === "aborted"
    ) {
      this.abortActiveRequests();
      return false;
    }
    this._terminalError = error;
    this.setError({
      code: "UPLOAD_FAILED",
      message: error.message,
      retryable: false,
    });
    this.setStatus("failed");
    this.abortActiveRequests();
    this.signalStop();
    return true;
  }

  abortOnServer(): Promise<void> {
    if (!this.serverAbort) {
      this.serverAbort = this.postAbort();
    }
    return this.serverAbort;
  }

  async start(): Promise<void> {
    if (this.status === "running") {
      this.setError({
        code: "UPLOAD_ALREADY_RUNNING",
        message: "Upload already running",
        retryable: false,
        details: undefined,
      });
      return;
    }

    this._terminalError = undefined;
    this.serverAbort = undefined;
    this.activeRequests.clear();
    this.partsProgress = {};
    this.metrics.uploadedBytes = 0;
    this.metrics.retryCount = 0;
    this.metrics.speedMatrix = [];
    this.metrics.bytesPerSecond = 0;
    this.setError(undefined);
    this.stopPromise = new Promise((resolve) => {
      this.resolveStop = resolve;
    });
    this.setStatus("running");

    const uploadInputsNode = new GraphNode<unknown, UploadInputs>(async () => {
      return {
        file: this.file,
        requestConfig: this.requestConfig,
        MPU: this,
      };
    });

    const createUploadNode = new GraphNode<UploadInputs, CreatedUpload>(
      createUpload
    );
    const createPartsNode = new GraphNode<CreatedUpload, PartsReady>(
      createParts
    );
    const doPartUploadsNode = new GraphNode<PartsReady, UploadedParts>(
      doPartUploads
    );
    const confirmPartsUploadedNode = new GraphNode<
      UploadedParts,
      ConfirmedUpload
    >(confirmPartsAreUploaded);
    const outputNode = new GraphNode<ConfirmedUpload, FinalizedUpload>(
      finalizeUpload
    );

    GraphNode.soloLink(uploadInputsNode, createUploadNode);
    GraphNode.soloLink(createUploadNode, createPartsNode);
    GraphNode.soloLink(createPartsNode, doPartUploadsNode);
    GraphNode.soloLink(doPartUploadsNode, confirmPartsUploadedNode);
    GraphNode.soloLink(confirmPartsUploadedNode, outputNode);

    this.executor = new GraphExecutor(outputNode);
    this.graphCompleteListener = this.executor.onGraphComplete.addListener(
      (output) => {
        this.handle = output.usermedia;
        this.setStatus("complete");
      }
    );

    try {
      await this.executor.executeGraph();
    } catch (error) {
      if (this.status !== "failed" && this.status !== "aborted") {
        const message = formatFailureMessage(error);
        this.setError({
          code: "UPLOAD_FAILED",
          message,
          retryable: false,
        });
        this.setStatus("failed");
      }
      if (error instanceof Error) {
        throw error;
      }
      throw new Error(formatFailureMessage(error));
    } finally {
      this.removeGraphListener();
    }
  }

  async pause() {
    if (this.executor) {
      this.abortActiveRequests();
      this.signalStop();
      await this.executor.stopExecution();
      this.setStatus("paused");
    } else {
      this.setError({
        code: "EXECUTOR_NOT_INITIALIZED",
        message: "Executor not initialized, cannot pause upload",
        retryable: false,
        details: undefined,
      });
      this.setStatus("failed");
    }
  }

  async resume() {
    if (this.executor) {
      await this.executor.resumeExecution();
      this.setStatus("running");
    } else {
      this.setError({
        code: "EXECUTOR_NOT_INITIALIZED",
        message: "Executor not initialized, cannot pause upload",
        retryable: false,
        details: undefined,
      });
      this.setStatus("failed");
    }
  }

  async abort() {
    this.abortActiveRequests();
    this.signalStop();
    if (this.status === "complete") {
      return;
    }
    if (!this.executor) {
      this.setError({
        code: "EXECUTOR_NOT_INITIALIZED",
        message: "Executor not initialized, cannot pause upload",
        retryable: false,
        details: undefined,
      });
      this.setStatus("failed");
      return;
    }

    this.setStatus("aborted");
    await this.executor.stopExecution();
    this.removeGraphListener();
    this.executor = undefined;
    await this.abortOnServer();
  }

  async retry() {
    if (this.executor) {
      await this.executor.resumeExecution();
      this.setStatus("running");
    } else {
      this.setError({
        code: "EXECUTOR_NOT_INITIALIZED",
        message: "Executor not initialized, cannot pause upload",
        retryable: false,
        details: undefined,
      });
      this.setStatus("failed");
    }
  }

  private retryOperation<T>(
    operation: (attempt: number, maxAttempts: number) => Promise<T>,
    shouldRetry: (error: unknown) => boolean
  ): Promise<T> {
    return retryAsync(operation, {
      maxAttempts: this.config.maxRetries ?? DEFAULT_MAX_ATTEMPTS,
      retryDelayMs: this.config.retryDelay ?? 1000,
      shouldRetry,
      shouldAbort: () => this.isStopped(),
      aborted: this.stopPromise,
    });
  }

  private abortActiveRequests() {
    const requests = [...this.activeRequests];
    this.activeRequests.clear();
    for (const xhr of requests) {
      try {
        xhr.abort();
      } catch {
        // Keep the original upload error if a request is already finished.
      }
    }
  }

  private signalStop() {
    this.resolveStop();
  }

  private removeGraphListener() {
    if (this.graphCompleteListener) {
      this.graphCompleteListener();
      this.graphCompleteListener = undefined;
    }
  }

  private async postAbort(): Promise<void> {
    if (!this._handle || this._handle.status === "upload_complete") {
      return;
    }
    try {
      this._handle = await postUsermediaAbort({
        config: this.requestConfig,
        params: {
          uuid: this._handle.uuid,
        },
        data: {},
        queryParams: {},
        useSession: true,
      });
    } catch {
      // The part or finish error is the one the user should see.
    }
  }
}

async function createUpload(props: UploadInputs): Promise<CreatedUpload> {
  let initiated: Awaited<ReturnType<typeof postUsermediaInitiate>>;
  try {
    initiated = await props.MPU.runWithRetry(
      () =>
        postUsermediaInitiate({
          config: props.requestConfig,
          params: {},
          data: {
            filename: props.file.name,
            file_size_bytes: props.file.size,
          },
          queryParams: {},
          useSession: true,
        }),
      isTransientError
    );
  } catch (error) {
    if (props.MPU.isStopped()) {
      throw error instanceof Error ? error : new Error("Upload was aborted");
    }
    throw new Error(formatFailureMessage(error));
  }

  props.MPU.handle = initiated.user_media;
  return {
    file: props.file,
    uploadUrls: initiated.upload_urls,
    usermedia: initiated.user_media,
    requestConfig: props.requestConfig,
    MPU: props.MPU,
  };
}

async function createParts(props: CreatedUpload): Promise<PartsReady> {
  const uploadParts = props.uploadUrls.map((partUrl) => ({
    payload: slicePart(props.file, partUrl.offset, partUrl.length),
    meta: {
      part_number: partUrl.part_number,
      url: partUrl.url,
    },
  }));

  const partStates: PartStates = {};
  for (let i = 0; i < uploadParts.length; i += 1) {
    const uniqueId = `${props.usermedia.uuid}-${uploadParts[i].meta.part_number}`;
    props.MPU.updateProgress(uniqueId, {
      total: uploadParts[i].payload.size,
      complete: 0,
      status: "prepared",
    });
    partStates[uniqueId] = {
      part: uploadParts[i],
      uniqueId,
      state: "prepared",
      etag: undefined,
      error: undefined,
      checksum: undefined,
    };
  }

  return {
    upload: {
      requestConfig: props.requestConfig,
      usermedia: props.usermedia,
      partStates: Object.values(partStates),
    },
    MPU: props.MPU,
  };
}

async function uploadPartOnce(
  partState: PartState,
  MPU: MultipartUpload
): Promise<CompletePartState> {
  if (MPU.isStopped()) {
    throw new UploadAttemptError("Upload was aborted", "ABORTED", false);
  }

  let checksum: string;
  try {
    checksum = await getMD5WorkerManager().calculateMD5(
      partState.uniqueId,
      partState.part.payload
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    partState.error = message;
    partState.state = "failed";
    throw new UploadAttemptError(message, "CHECKSUM_FAILED", true);
  }

  if (MPU.isStopped()) {
    throw new UploadAttemptError("Upload was aborted", "ABORTED", false);
  }
  partState.checksum = checksum;

  return await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      MPU.untrackRequest(xhr);
      settle();
    };

    const fail = (error: UploadAttemptError) => {
      partState.error = error.message;
      partState.state = error.code === "ABORTED" ? "aborted" : "failed";
      finish(() => reject(error));
    };

    xhr.upload.onprogress = (event) => {
      if (settled) {
        return;
      }
      if (MPU.isStopped()) {
        xhr.abort();
        return;
      }
      if (event.lengthComputable) {
        MPU.updateProgress(partState.uniqueId, {
          total: event.total,
          complete: event.loaded,
          status: "running",
        });
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag");
        if (!etag) {
          fail(
            new UploadAttemptError(
              `ETAG missing on part upload: ${partState.part.meta.part_number}`,
              "ETAG_MISSING",
              true
            )
          );
          return;
        }
        partState.part.etag = etag;
        partState.etag = etag;
        partState.state = "complete";
        partState.error = undefined;
        MPU.updateProgress(partState.uniqueId, {
          total: partState.part.payload.size,
          complete: partState.part.payload.size,
          status: "complete",
        });
        finish(() => resolve(partState as CompletePartState));
        return;
      }
      fail(
        new UploadAttemptError(
          `HTTP ${xhr.status}`,
          "UPLOAD_FAILED",
          isTransientHttpStatus(xhr.status)
        )
      );
    };

    xhr.onerror = () => {
      fail(new UploadAttemptError("Network error", "UPLOAD_FAILED", true));
    };

    xhr.onabort = () => {
      fail(new UploadAttemptError("Upload was aborted", "ABORTED", false));
    };

    xhr.open("PUT", partState.part.meta.url);
    xhr.setRequestHeader("Content-MD5", checksum);
    MPU.trackRequest(xhr);
    xhr.send(partState.part.payload);
  });
}

async function uploadPartWithRetry(input: {
  upload: PreparedUpload;
  partState: PartState;
  MPU: MultipartUpload;
  semaphore: Semaphore;
}): Promise<[PreparedUpload, CompletePartState]> {
  const { upload, partState, MPU, semaphore } = input;
  const partNumber = partState.part.meta.part_number;

  try {
    const completed = await MPU.runWithRetry(async (attempt, maxAttempts) => {
      await semaphore.acquire();
      try {
        if (MPU.isStopped()) {
          throw new UploadAttemptError("Upload was aborted", "ABORTED", false);
        }
        return await uploadPartOnce(partState, MPU);
      } catch (error) {
        const canRetry =
          isRetryableAttempt(error) &&
          attempt < maxAttempts &&
          !MPU.isStopped();
        if (canRetry) {
          MPU.noteRetry();
          MPU.resetPartProgress(
            partState.uniqueId,
            partState.part.payload.size
          );
        } else if (!isAbortError(error) && !MPU.isStopped()) {
          // Mark the upload failed before releasing the slot so a queued
          // part cannot start after this one has given up.
          MPU.claimFailure(formatPartFailure(partNumber, error));
        }
        throw error;
      } finally {
        semaphore.release();
      }
    }, isRetryableAttempt);
    return [upload, completed];
  } catch (error) {
    if (MPU.terminalError) {
      await MPU.abortOnServer();
      throw MPU.terminalError;
    }
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("Upload was aborted");
  }
}

async function doPartUploads(props: PartsReady): Promise<UploadedParts> {
  const semaphore = new Semaphore(props.MPU.concurrencyLimit);
  const tuples: [PreparedUpload, CompletePartState][] = new Array(
    props.upload.partStates.length
  );
  let stray: unknown;

  await Promise.all(
    props.upload.partStates.map(async (partState, index) => {
      try {
        tuples[index] = await uploadPartWithRetry({
          upload: props.upload,
          partState,
          MPU: props.MPU,
          semaphore,
        });
      } catch (error) {
        stray = stray ?? error;
      }
    })
  );

  if (props.MPU.terminalError) {
    throw props.MPU.terminalError;
  }
  if (props.MPU.isStopped()) {
    throw new Error("Upload was aborted");
  }
  if (tuples.some((tuple) => tuple === undefined)) {
    throw stray instanceof Error ? stray : new Error("Upload failed");
  }
  return {
    tuples,
    MPU: props.MPU,
  };
}

async function confirmPartsAreUploaded(
  props: UploadedParts
): Promise<ConfirmedUpload> {
  const uploadsMap = new Map<string, PreparedUpload>();
  const partStates: CompletePartState[] = [];
  for (const [preparedUpload, completePartState] of props.tuples) {
    if (!uploadsMap.has(preparedUpload.usermedia.uuid)) {
      uploadsMap.set(preparedUpload.usermedia.uuid, preparedUpload);
    }
    partStates.push(completePartState);
  }

  if (uploadsMap.size !== 1) {
    throw new Error(
      uploadsMap.size === 0
        ? "No uploads found"
        : "Uploads are not related to the same upload handle"
    );
  }
  const preparedUpload = uploadsMap.values().next().value;
  if (!preparedUpload) {
    throw new Error("No uploads found");
  }

  return {
    upload: {
      requestConfig: preparedUpload.requestConfig,
      usermedia: preparedUpload.usermedia,
      partStates,
    },
    MPU: props.MPU,
  };
}

async function finalizeUpload(
  props: ConfirmedUpload
): Promise<FinalizedUpload> {
  try {
    props.upload.usermedia = await props.MPU.runWithRetry(
      () =>
        postUsermediaFinish({
          config: props.upload.requestConfig,
          params: {
            uuid: props.upload.usermedia.uuid,
          },
          data: {
            parts: props.upload.partStates.map((partState) => ({
              ETag: partState.etag,
              PartNumber: partState.part.meta.part_number,
            })),
          },
          queryParams: {},
          useSession: true,
        }),
      isTransientError
    );
  } catch (error) {
    if (errorIndicatesUploadComplete(error)) {
      props.upload.usermedia = {
        ...props.upload.usermedia,
        status: "upload_complete",
      };
    } else if (props.MPU.isStopped()) {
      throw error instanceof Error ? error : new Error("Upload was aborted");
    } else {
      throw new Error(formatFailureMessage(error));
    }
  }

  if (props.upload.usermedia.status !== "upload_complete") {
    throw new Error("Upload failed");
  }
  return props.upload as FinalizedUpload;
}

function formatPartFailure(partNumber: number, error: unknown): Error {
  const reason =
    error instanceof Error && error.message ? error.message : "Upload failed";
  return new Error(`Part ${partNumber} failed: ${reason}`);
}
