import { TypedEventEmitter } from "@thunderstore/typed-event-emitter";

import { DEFAULT_MAX_ATTEMPTS, DEFAULT_RETRY_DELAY_MS } from "./retry";
import type {
  IBaseUploadHandle,
  UploadConfig,
  UploadError,
  UploadMetrics,
  UploadPartProgress,
  UploadProgress,
  UploadStatus,
} from "./types";

const MAX_SPEED_SAMPLES = 50;

export abstract class BaseUpload implements IBaseUploadHandle {
  protected status: UploadStatus = "not_started";
  protected metrics: UploadMetrics = {
    speedMatrix: [],
    bytesPerSecond: 0,
    totalBytes: 0,
    uploadedBytes: 0,
    startTime: 0,
    lastUpdateTime: 0,
    retryCount: 0,
  };
  protected error?: UploadError;
  protected partsProgress: { [key: string]: UploadPartProgress } = {};
  protected config: UploadConfig;
  protected isAborted = false;

  readonly onProgress = new TypedEventEmitter<UploadProgress>();
  readonly onStatusChange = new TypedEventEmitter<UploadStatus>();
  readonly onError = new TypedEventEmitter<UploadError | undefined>();

  constructor(config: UploadConfig = {}) {
    this.config = {
      maxRetries: DEFAULT_MAX_ATTEMPTS,
      retryDelay: DEFAULT_RETRY_DELAY_MS,
      maxConcurrentUploads: 3,
      checksumAlgorithm: "md5",
      timeout: 30000,
      ...config,
    };
    this.partsProgress = {};
  }

  protected updateBytesPerSecond() {
    const samples = this.metrics.speedMatrix.slice(-10);
    if (samples.length === 0) {
      this.metrics.bytesPerSecond = 0;
      return;
    }
    const window = samples.reduce(
      (acc, val, _currentIndex, arr) => ({
        time: acc.time + (val[0] - arr[0][0]),
        value: acc.value + val[1],
      }),
      { time: 0, value: 0 }
    );
    if (window.time <= 0) {
      this.metrics.bytesPerSecond = 0;
      return;
    }
    this.metrics.bytesPerSecond = window.value / (window.time / 1000);
  }

  get progress(): UploadProgress {
    this.updateBytesPerSecond();
    return {
      total: this.metrics.totalBytes,
      complete: this.metrics.uploadedBytes,
      status: this.status,
      metrics: this.metrics,
      error: this.error,
      partsProgress: this.partsProgress,
    };
  }

  protected updateTotalBytes() {
    this.metrics.totalBytes = Object.values(this.partsProgress).reduce(
      (acc, part) => acc + part.total,
      0
    );
  }

  protected updateUploadedBytes() {
    this.metrics.uploadedBytes = Object.values(this.partsProgress).reduce(
      (acc, part) => acc + part.complete,
      0
    );
  }

  addPart(uniqueId: string, partProgress: UploadPartProgress) {
    this.partsProgress[uniqueId] = partProgress;
    this.updateTotalBytes();
  }

  updateProgress(uniqueId: string, partProgress: UploadPartProgress) {
    const now = Date.now();
    this.partsProgress[uniqueId] = partProgress;
    const previousUploadedBytes = this.metrics.uploadedBytes;
    this.updateUploadedBytes();
    const delta = this.metrics.uploadedBytes - previousUploadedBytes;
    if (delta > 0) {
      if (this.metrics.speedMatrix.length === 0) {
        this.metrics.startTime = now;
      }
      this.metrics.speedMatrix.push([now, delta]);
      const overflow = this.metrics.speedMatrix.length - MAX_SPEED_SAMPLES;
      if (overflow > 0) {
        this.metrics.speedMatrix.splice(0, overflow);
      }
    }

    this.onProgress.emit(this.progress);
  }

  protected setStatus(newStatus: UploadStatus) {
    if (this.status !== newStatus) {
      this.status = newStatus;
      this.onStatusChange.emit(newStatus);
    }
  }

  protected setError(error?: UploadError) {
    this.error = error;
    this.onError.emit(error);
  }

  abstract start(): Promise<void>;
  abstract pause(): Promise<void>;
  abstract resume(): Promise<void>;
  abstract abort(): Promise<void>;
  abstract retry(): Promise<void>;
}
