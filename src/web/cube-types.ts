import type { FileMeta } from "./types";

export interface CommonRespWrap<T> {
  code: number;
  msg: string;
  data: T;
}

/** Business codes arrive with HTTP 200 (apiException). */
export const ApiCode = {
  ServerError: 200500,
  ParamError: 200501,
  UploadFileError: 200502,
  FileSizeExceedError: 200503,
  FileNotImageError: 200504,
  ResourceNotFound: 200505,
  NoPermission: 200506,
  FileAlreadyExists: 200507,
  BucketNotFound: 200508,
  TokenInvalid: 200509,
  TokenExpired: 200510,
  InvalidLocation: 200511,
  NotFound: 200404,
} as const;

export interface BucketListResp {
  bucket_list: string[];
}

export interface FileListQuery {
  bucket: string;
  location?: string;
}
export interface FileListResp {
  file_list: FileMeta[];
}

/** Multipart form of `POST api/upload`. */
export interface UploadForm {
  file: File;
  bucket: string;
  location?: string;
  convert_webp?: "true" | "false";
  use_uuid?: "true" | "false";
}
export interface UploadResp {
  object_key: string;
}

export interface DeleteForm {
  bucket: string;
  object_key: string;
}
