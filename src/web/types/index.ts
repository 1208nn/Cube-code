export type FileMetaType = "dir" | "text" | "json" | "image" | "binary";

/** Every backend normalizes its listing to this. */
export interface FileMeta {
  name: string;
  type: FileMetaType;
  size: number;
  last_modified: string;
  object_key: string;
}

export interface FileListPage {
  metas: FileMeta[];
  nextToken?: string;
}

export type BackendType = "cube" | "s3";

export interface BackendConfig {
  id: string;
  name: string;
  url: string;
  type: BackendType;
  /** S3-compatible endpoints only: SigV4 signing region. */
  region?: string;
  /** CDN origin for public file URLs; differs from `url` only by domain. */
  cdn?: string;
}

/** `backend` is the backend name, not id. */
export interface BucketRef {
  backend?: string;
  bucket: string;
}

/** Refreshes cached tree + FS listings after a mutation. */
export type Invalidate = (
  backendId: string,
  bucket: string,
  location: string,
) => void;

export interface StorageBackend {
  readonly id: string;
  listBuckets(): Promise<string[]>;
  listFiles(bucket: string, location: string): Promise<FileMeta[]>;
  listFilesPage?(
    bucket: string,
    location: string,
    token?: string,
  ): Promise<FileListPage>;
  /** Final object key when the backend reports it (Cube may rename to
   *  UUID/WebP), undefined otherwise (S3). */
  upload(
    bucket: string,
    location: string,
    fileName: string,
    data: Uint8Array,
    opts?: { convertWebp?: boolean; useUuid?: boolean },
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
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
    /** Stop at this many bytes; `truncated` reports whether the body had more. */
    limitBytes?: number,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }>;
}
