import * as vscode from "vscode";
import { isAbortError } from "../util";
import type { FileMeta, StorageBackend } from "../types";
import type {
  BucketListResp,
  CommonRespWrap,
  DeleteForm,
  FileListQuery,
  FileListResp,
  UploadForm,
  UploadResp,
} from "../types/cube";
import { ApiCode } from "../types/cube";
import { ApiError, AuthError, ConfigError } from "./errors";

const abortError = () => new DOMException("Aborted", "AbortError");

const toForm = (body: object): FormData => {
  const form = new FormData();
  for (const [name, value] of Object.entries(body))
    form.append(name, value as FormDataEntryValue);
  return form;
};

/** Client for a Cube-go backend: Key header auth + `{code,msg,data}` wrap. */
export class CubeClient implements StorageBackend {
  constructor(
    private readonly getBackend: () =>
      { url: string; cdn?: string } | undefined,
    private readonly getKey: () => Promise<string | undefined>,
    readonly id = "",
  ) {}

  private normalized(origin: string | undefined): string {
    const base = origin?.trim();
    if (!base) throw new ConfigError();
    return base.endsWith("/") ? base : `${base}/`;
  }

  private baseUrl(): string {
    return this.normalized(this.getBackend()?.url);
  }

  private publicBase(): string {
    // cdn is trimmed non-empty or undefined by construction (state.ts).
    const backend = this.getBackend();
    return this.normalized(backend?.cdn ?? backend?.url);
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
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      let stalled = false;
      const arm = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          stalled = true;
          xhr.abort();
        }, STALL_MS);
      };
      xhr.open(init?.method ?? "POST", url.toString());
      headers.forEach((value, name) => xhr.setRequestHeader(name, value));
      if (signal?.aborted) return reject(abortError());
      arm();
      xhr.upload.onprogress = (e) => {
        arm();
        if (e.lengthComputable) onProgress(e.loaded, e.total);
      };
      xhr.upload.onloadend = () => arm();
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
  ): Promise<T> {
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
    let wrap: CommonRespWrap<T> | undefined;
    try {
      wrap = JSON.parse(await resp.text()) as CommonRespWrap<T>;
    } catch {}
    if (!wrap)
      throw new ApiError(
        vscode.l10n.t("Request failed (code {0})", resp.status),
        resp.status,
      );
    if (wrap.code !== 200) {
      if (wrap.code === ApiCode.NoPermission) throw new AuthError();
      throw new ApiError(wrap.msg, wrap.code);
    }

    return wrap.data;
  }

  async listBuckets(): Promise<string[]> {
    const data = await this.request<BucketListResp>("api/buckets");
    return data.bucket_list;
  }

  async listFiles(bucket: string, location: string): Promise<FileMeta[]> {
    const params = new URLSearchParams({
      bucket,
      location,
    } satisfies FileListQuery);
    const data = await this.request<FileListResp>(`api/files?${params}`);
    return data.file_list;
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
    const body: UploadForm = {
      file: new File([data as BlobPart], fileName),
      bucket,
      location,
      convert_webp: opts.convertWebp ? "true" : "false",
      use_uuid: opts.useUuid ? "true" : "false",
    };
    await this.request<UploadResp>(
      "api/upload",
      { method: "POST", body: toForm(body) },
      onProgress,
      signal,
    );
  }

  async delete(bucket: string, objectKey: string): Promise<void> {
    const body: DeleteForm = { bucket, object_key: objectKey };
    await this.request<null>("api/delete", {
      method: "DELETE",
      body: toForm(body),
    });
  }

  private encodedPath(objectKey: string): string {
    return objectKey.split("/").map(encodeURIComponent).join("/");
  }

  /** Public (unauthenticated) file URL. */
  fileUrl(bucket: string, objectKey: string): string {
    return `${this.publicBase()}files/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  /** Public (unauthenticated) image thumbnail URL. */
  thumbnailUrl(bucket: string, objectKey: string): string {
    return `${this.publicBase()}thumbnails/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

  async download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal = 0,
    limitBytes?: number,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> {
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
      const buf = new Uint8Array(await resp.arrayBuffer());
      const truncated = limitBytes !== undefined && buf.length > limitBytes;
      return { bytes: truncated ? buf.slice(0, limitBytes) : buf, truncated };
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
      // A chunk that crosses the cap proves the body has more; a chunk that
      // ends exactly on it must not — keep reading for the done verdict.
      if (limitBytes !== undefined && loaded > limitBytes) {
        truncated = true;
        break;
      }
    }
    if (truncated) await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(truncated ? limitBytes! : loaded);
    let offset = 0;
    for (const chunk of chunks) {
      if (offset >= bytes.length) break;
      const part = chunk.subarray(0, bytes.length - offset);
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return { bytes, truncated };
  }
}
