import * as vscode from "vscode";
import { isAbortError } from "./util";

export interface FileMeta {
  name: string;
  type?: "dir" | "image";
  size?: number;
  last_modified?: string;
  object_key?: string;
}

interface CommonRespWrap<T> {
  code: number;
  msg: string;
  data: T;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class AuthError extends Error {
  constructor(message = vscode.l10n.t("Invalid or missing API key")) {
    super(message);
    this.name = "AuthError";
  }
}

export class ConfigError extends Error {
  constructor(
    message = vscode.l10n.t("Cube OSS backend URL is not configured"),
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

const abortError = () => new DOMException("Aborted", "AbortError");

/** One configured storage connection; 0.7.0 adds non-Cube implementations. */
export interface StorageBackend {
  readonly id: string;
  listBuckets(): Promise<string[]>;
  listFiles(bucket: string, location: string): Promise<FileMeta[]>;
  upload(
    bucket: string,
    location: string,
    fileName: string,
    data: Uint8Array,
    opts?: { convertWebp?: boolean; useUuid?: boolean },
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  delete(bucket: string, objectKey: string): Promise<void>;
  /** Public (unauthenticated) file URL. */
  fileUrl(bucket: string, objectKey: string): string;
  /** Public (unauthenticated) image thumbnail URL. */
  thumbnailUrl(bucket: string, objectKey: string): string;
  download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal?: number,
    /** Stop reading past this many bytes; callers detect truncation by length. */
    limitBytes?: number,
  ): Promise<Uint8Array>;
}

export class CubeClient implements StorageBackend {
  constructor(
    private readonly getApiUrl: () => string,
    private readonly getKey: () => Promise<string | undefined>,
    readonly id = "",
  ) {}

  private baseUrl(): string {
    const url = this.getApiUrl().trim();
    if (!url) throw new ConfigError();
    return url.endsWith("/") ? url : `${url}/`;
  }

  // XHR is the only browser API that reports upload progress; fetch cannot.
  private requestXhr(
    url: URL,
    init: RequestInit | undefined,
    headers: Headers,
    signal: AbortSignal | undefined,
    onProgress: (loaded: number, total: number) => void,
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      // Stall watchdog instead of a hard total timeout: slow-but-flowing
      // uploads survive, a connection that stops sending bytes doesn't.
      const STALL_MS = 60_000;
      const RESPONSE_MS = 300_000;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      let stalled = false;
      const arm = (ms: number) => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          stalled = true;
          xhr.abort();
        }, ms);
      };
      xhr.open(init?.method ?? "POST", url.toString());
      headers.forEach((value, name) => xhr.setRequestHeader(name, value));
      if (signal?.aborted) return reject(abortError());
      arm(STALL_MS);
      xhr.upload.onprogress = (e) => {
        arm(STALL_MS);
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
      xhr.upload.onloadend = () => arm(RESPONSE_MS);
      const onAbort = () => xhr.abort();
      xhr.onloadend = () => {
        signal?.removeEventListener("abort", onAbort);
        clearTimeout(watchdog);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      // The watchdog aborts through the same path as user cancellation,
      // but must surface as a plain failure, not a cancel.
      xhr.onabort = () =>
        reject(stalled ? new Error("Request timed out") : abortError());
      xhr.onerror = () => reject(new Error("Network error"));
      xhr.onload = () => {
        if (!xhr.status) return reject(new Error("Network error"));
        resolve(new Response(xhr.responseText || null, { status: xhr.status }));
      };
      xhr.send((init?.body ?? null) as XMLHttpRequestBodyInit | null);
    });
  }

  private async request<T>(
    path: string,
    init?: RequestInit,
    onUploadProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const key = await this.getKey();
    if (!key) throw new AuthError();

    const url = new URL(path, this.baseUrl());
    const headers = new Headers(init?.headers);
    headers.set("Key", key);
    let resp: Response;
    try {
      resp = onUploadProgress
        ? await this.requestXhr(url, init, headers, signal, onUploadProgress)
        : await fetch(url, { ...init, headers, signal });
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw new Error(
        vscode.l10n.t(
          "Network error: {0}",
          e instanceof Error ? e.message : String(e),
        ),
      );
    }
    if (resp.status === 401 || resp.status === 403) throw new AuthError();
    const text = await resp.text();
    let wrap: CommonRespWrap<T> | undefined;
    if (text)
      try {
        wrap = JSON.parse(text) as CommonRespWrap<T>;
      } catch {
        throw new ApiError(
          vscode.l10n.t("Request failed (code {0})", resp.status),
          resp.status,
        );
      }

    // Any JSON that isn't the server's wrap is not success — HTTP 200 from a
    // proxy/gateway error page would otherwise read as a fake upload.
    if (wrap && wrap.code !== 200)
      throw new ApiError(
        wrap.msg || vscode.l10n.t("Request failed (code {0})", wrap.code),
        wrap.code,
      );

    if (!resp.ok)
      throw new ApiError(
        vscode.l10n.t("Request failed (code {0})", resp.status),
        resp.status,
      );

    return wrap?.data;
  }

  async listBuckets(): Promise<string[]> {
    const data = await this.request<{ bucket_list: string[] }>("api/buckets");
    return data?.bucket_list ?? [];
  }

  async listFiles(bucket: string, location: string): Promise<FileMeta[]> {
    const params = new URLSearchParams({ bucket, location });
    const data = await this.request<{ file_list: FileMeta[] }>(
      `api/files?${params}`,
    );
    return data?.file_list ?? [];
  }

  async upload(
    bucket: string,
    location: string,
    fileName: string,
    data: Uint8Array,
    opts: { convertWebp?: boolean; useUuid?: boolean } = {},
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const form = new FormData();
    form.append("file", new Blob([data as BlobPart]), fileName);
    form.append("bucket", bucket);
    form.append("location", location);
    form.append("convert_webp", opts.convertWebp ? "true" : "false");
    form.append("use_uuid", opts.useUuid ? "true" : "false");
    await this.request<unknown>(
      "api/upload",
      { method: "POST", body: form },
      onProgress,
      signal,
    );
  }

  async delete(bucket: string, objectKey: string): Promise<void> {
    const form = new FormData();
    form.append("bucket", bucket);
    form.append("object_key", objectKey);
    await this.request<unknown>("api/delete", { method: "DELETE", body: form });
  }

  private encodedPath(objectKey: string): string {
    return objectKey.split("/").map(encodeURIComponent).join("/");
  }

  /** Public (unauthenticated) file URL. */
  fileUrl(bucket: string, objectKey: string): string {
    return `${this.baseUrl()}files/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  /** Public (unauthenticated) image thumbnail URL. */
  thumbnailUrl(bucket: string, objectKey: string): string {
    return `${this.baseUrl()}thumbnails/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  async download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal = 0,
    limitBytes?: number,
  ): Promise<Uint8Array> {
    const url = this.fileUrl(bucket, objectKey);
    let resp: Response;
    try {
      resp = await fetch(url, { signal });
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw new Error(
        vscode.l10n.t(
          "Network error while downloading: {0}",
          e instanceof Error ? e.message : String(e),
        ),
      );
    }
    if (!resp.ok)
      throw new ApiError(
        vscode.l10n.t("Download failed (HTTP {0})", resp.status),
        resp.status,
      );

    // Stream when progress is wanted or the read is capped; arrayBuffer would
    // load the whole file into memory before the limit is applied.
    if (!resp.body || (!onProgress && limitBytes === undefined)) {
      const buf = await resp.arrayBuffer();
      // +1 lets callers detect truncation via length.
      return new Uint8Array(
        limitBytes === undefined ? buf : buf.slice(0, limitBytes + 1),
      );
    }

    // total 0 = unknown size; onProgress still reports received bytes.
    const total = Number(resp.headers.get("content-length")) || fallbackTotal;
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(loaded, total);
      // Bound memory for read-only consumers; no progress past the limit.
      // `>` (not `>=`) keeps the limit+1 truncation-marker contract of the
      // non-streaming path even when a chunk lands exactly on the limit.
      if (limitBytes !== undefined && loaded > limitBytes) {
        truncated = true;
        break;
      }
    }
    if (truncated) await reader.cancel().catch(() => {});
    const capped =
      limitBytes === undefined ? loaded : Math.min(loaded, limitBytes + 1);
    const bytes = new Uint8Array(capped);
    let offset = 0;
    for (const chunk of chunks) {
      if (offset >= capped) break;
      const part = chunk.subarray(0, capped - offset);
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return bytes;
  }
}
