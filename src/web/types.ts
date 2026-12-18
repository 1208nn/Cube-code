export type FileMetaType = "dir" | "text" | "json" | "image" | "binary";

/** Every backend normalizes its listing to this. */
export interface FileMeta {
  name: string;
  type: FileMetaType;
  size: number;
  last_modified: string;
  object_key: string;
}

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
    /** Stop at this many bytes; `truncated` reports whether the body had more. */
    limitBytes?: number,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }>;
}
