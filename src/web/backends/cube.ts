import * as vscode from "vscode";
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
import { networkFetch, readBody, requestXhr } from "./http";
const { t } = vscode.l10n;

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
    const resp = onUploadProgress
      ? await requestXhr(url, init, headers, signal, onUploadProgress)
      : await networkFetch(url, { ...init, headers, signal }, false);
    let wrap: CommonRespWrap<T> | undefined;
    try {
      wrap = JSON.parse(await resp.text()) as CommonRespWrap<T>;
    } catch {}
    if (!wrap)
      throw new ApiError(
        t("Request failed (code {0})", resp.status),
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

  fileUrl(bucket: string, objectKey: string): string {
    return `${this.publicBase()}files/${encodeURIComponent(bucket)}/${this.encodedPath(objectKey)}`;
  }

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
    const resp = await networkFetch(url, { signal }, true);
    if (!resp.ok)
      throw new ApiError(
        t("Download failed (HTTP {0})", resp.status),
        resp.status,
      );
    return readBody(resp, onProgress, fallbackTotal, limitBytes);
  }
}
