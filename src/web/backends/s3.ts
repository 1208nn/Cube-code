import * as vscode from "vscode";
import type {
  FileListPage,
  FileMeta,
  FileMetaType,
  StorageBackend,
} from "../types";
import { ApiError, AuthError, ConfigError } from "./errors";
import { networkFetch, readBody, requestXhr } from "./http";
import type { S3Credentials } from "./sigv4";
import { awsUriEncode, signRequest } from "./sigv4";
import { joinKey } from "../util";

const { t } = vscode.l10n;

// S3 has no server-side type info; the tree/thumbnail/insert flows only
// distinguish images from everything else.
const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "tif",
  "tiff",
  "webp",
]);

const metaType = (name: string): FileMetaType => {
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext) ? "image" : "binary";
};

// Auth-class S3 error codes; HTTP 403 maps here too. Everything else is a
// plain request failure carrying the HTTP status.
const AUTH_CODES = new Set([
  "AccessDenied",
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
]);

// #region XML extraction
// The web extension host runs in a worker: no DOMParser. S3 responses are
// flat enough (no nested elements of the same name) for targeted extraction.
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

const decodeEntities = (text: string): string =>
  text.replace(
    /&(?:amp|apos|lt|gt|quot|#\d+|#[xX][0-9a-fA-F]+);/g,
    (entity) => {
      // Numeric forms too: Go's xml encoder (MinIO) writes ' as &#39; and
      // " as &#34; instead of the named entities.
      if (entity[1] === "#") {
        const hex = entity[2] === "x" || entity[2] === "X";
        return String.fromCodePoint(
          parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10),
        );
      }
      return NAMED_ENTITIES[entity.slice(1, -1)];
    },
  );

/** Inner text of the first element with this tag; "" when absent. */
const xmlText = (xml: string, tag: string): string =>
  decodeEntities(
    new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] ?? "",
  );

/** Inner XML of every element with this tag, in document order. */
const xmlBlocks = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map(
    (m) => m[1],
  );
// #endregion

/** Map an S3 XML error body (<Error><Code>..<Message>..</Error>) to the
 *  extension's error types. */
function errorFrom(status: number, body: string): Error {
  const code = xmlText(body, "Code");
  const message = xmlText(body, "Message");
  if (status === 403 || (code && AUTH_CODES.has(code)))
    return new AuthError(
      t("S3 access was denied. Check the access keys and bucket policy."),
    );
  return new ApiError(message || code || String(status), status);
}

/** Client for any S3-compatible endpoint: SigV4 auth, path-style URLs. */
export class S3Client implements StorageBackend {
  constructor(
    private readonly getBackend: () =>
      { url: string; region?: string } | undefined,
    private readonly getCredentials: () => Promise<S3Credentials | undefined>,
    readonly id = "",
  ) {}

  private endpoint(): string {
    const base = this.getBackend()?.url.trim();
    if (!base) throw new ConfigError(t("S3 endpoint URL is not configured"));
    return base.replace(/\/+$/, "");
  }

  private region(): string {
    // us-east-1 is what most S3-compatible services expect.
    return this.getBackend()?.region ?? "us-east-1";
  }

  // awsUriEncode (not encodeURIComponent) so the wire path matches the
  // canonical URI byte-for-byte: the latter escapes !'()* which the former
  // leaves bare.
  private encodedPath(objectKey: string): string {
    return objectKey.split("/").map(awsUriEncode).join("/");
  }

  private objectUrl(bucket: string, objectKey: string): URL {
    return new URL(
      `${this.endpoint()}/${awsUriEncode(bucket)}/${this.encodedPath(objectKey)}`,
    );
  }

  private async signed(
    method: string,
    url: URL,
    payload?: Uint8Array,
  ): Promise<Record<string, string>> {
    const credentials = await this.getCredentials();
    if (!credentials)
      throw new AuthError(
        t(
          "S3 access keys are missing or invalid. Run 'Cube: Set API Key' first.",
        ),
      );
    return signRequest({
      method,
      url,
      payload,
      credentials,
      region: this.region(),
    });
  }

  private async signedFetch(method: string, url: URL): Promise<Response> {
    const headers = await this.signed(method, url);
    return networkFetch(url, { method, headers }, method === "GET");
  }

  private async assertOk(resp: Response): Promise<void> {
    if (resp.ok) return;
    throw errorFrom(resp.status, await resp.text());
  }

  async listBuckets(): Promise<string[]> {
    const resp = await this.signedFetch("GET", new URL(this.endpoint()));
    await this.assertOk(resp);
    const xml = await resp.text();
    return xmlBlocks(xml, "Bucket")
      .map((b) => xmlText(b, "Name"))
      .filter(Boolean);
  }

  async listFiles(bucket: string, location: string): Promise<FileMeta[]> {
    const metas: FileMeta[] = [];
    let token: string | undefined;
    do {
      const page = await this.listFilesPage(bucket, location, token);
      metas.push(...page.metas);
      token = page.nextToken;
    } while (token);
    return metas;
  }

  async listFilesPage(
    bucket: string,
    location: string,
    token?: string,
  ): Promise<FileListPage> {
    // The query is built with the same encoder as the SigV4 canonical query:
    // URLSearchParams would send spaces as '+', which the server would sign
    // differently than the '%20' form.
    const params: [string, string][] = [
      ["list-type", "2"],
      ["delimiter", "/"],
    ];
    if (location) params.push(["prefix", `${location}/`]);
    if (token) params.push(["continuation-token", token]);

    const search = params
      .map(([k, v]) => `${awsUriEncode(k)}=${awsUriEncode(v)}`)
      .join("&");
    const url = new URL(`${this.endpoint()}/${awsUriEncode(bucket)}?${search}`);
    const resp = await this.signedFetch("GET", url);
    await this.assertOk(resp);
    const xml = await resp.text();
    const metas: FileMeta[] = [];
    for (const block of xmlBlocks(xml, "Contents")) {
      const key = xmlText(block, "Key");
      if (!key) continue;
      const name = key.slice(key.lastIndexOf("/") + 1);
      metas.push({
        name,
        type: metaType(name),
        size: Number(xmlText(block, "Size")) || 0,
        last_modified: xmlText(block, "LastModified"),
        object_key: key,
      });
    }
    for (const block of xmlBlocks(xml, "CommonPrefixes")) {
      const key = xmlText(block, "Prefix");
      const name = key.replace(/\/$/, "");
      if (!name) continue;
      metas.push({
        name: name.slice(name.lastIndexOf("/") + 1),
        type: "dir",
        size: 0,
        last_modified: "",
        object_key: key,
      });
    }
    return {
      metas,
      nextToken: xmlText(xml, "NextContinuationToken") || undefined,
    };
  }

  async upload(
    bucket: string,
    location: string,
    fileName: string,
    data: Uint8Array,
    // convertWebp/useUuid are Cube-only features; S3 stores the object as-is.
    _opts: { convertWebp?: boolean; useUuid?: boolean } = {},
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const url = this.objectUrl(bucket, joinKey(location, fileName));
    const headers = await this.signed("PUT", url, data);
    const resp = await requestXhr(
      url,
      { method: "PUT", body: data as XMLHttpRequestBodyInit },
      new Headers(headers),
      signal,
      onProgress,
    );
    await this.assertOk(resp);
    return undefined;
  }

  async delete(bucket: string, objectKey: string): Promise<void> {
    const resp = await this.signedFetch(
      "DELETE",
      this.objectUrl(bucket, objectKey),
    );
    await this.assertOk(resp);
  }

  fileUrl(bucket: string, objectKey: string): string {
    return this.objectUrl(bucket, objectKey).toString();
  }

  // S3 has no server-side thumbnails; the full image is the best we can serve.
  thumbnailUrl(bucket: string, objectKey: string): string {
    return this.fileUrl(bucket, objectKey);
  }

  async download(
    bucket: string,
    objectKey: string,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    fallbackTotal = 0,
    limitBytes?: number,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    const url = this.objectUrl(bucket, objectKey);
    const headers = await this.signed("GET", url);
    const resp = await networkFetch(url, { headers, signal }, true);
    await this.assertOk(resp);
    return readBody(resp, onProgress, fallbackTotal, limitBytes);
  }
}
