// Minimal AWS Signature Version 4 for S3 on Web Crypto. Hand-rolled instead
// of pulling in the AWS SDK: bundle size is what keeps this a pure web
// extension. Header-based auth only (query-string presigning is not needed).

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SigV4Request {
  method: string;
  url: URL;
  /** Test-only: AWS doc vectors sign extra headers (e.g. Range). */
  headers?: Record<string, string>;
  /** The request body; omitted means UNSIGNED-PAYLOAD. */
  payload?: Uint8Array;
  credentials: S3Credentials;
  region: string;
  /** Test seam; defaults to the current UTC time. */
  now?: Date;
}

const encoder = new TextEncoder();

const hex = (buf: ArrayBuffer): string =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );

const sha256 = async (data: Uint8Array): Promise<ArrayBuffer> =>
  crypto.subtle.digest("SHA-256", data as BufferSource);

const hmac = async (
  key: Uint8Array | ArrayBuffer,
  data: string | Uint8Array,
): Promise<ArrayBuffer> => {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return crypto.subtle.sign("HMAC", cryptoKey, bytes as BufferSource);
};

// RFC 3986 requires every reserved char escaped; encodeURIComponent leaves
// !'()* bare, so those get the %XX treatment explicitly.
const escapeReserved = (value: string): string =>
  value.replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// Exported so request URLs are built with the exact encoding the canonical
// query uses.
export const awsUriEncode = (value: string): string =>
  escapeReserved(encodeURIComponent(value));

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Headers that must be attached to the request for it to match the signature. */
export async function signRequest(
  req: SigV4Request,
): Promise<Record<string, string>> {
  const { url, credentials, region } = req;
  const now = req.now ?? new Date();
  // toISOString is already UTC: "2026-12-20T01:02:03.456Z" -> "20261220T010203Z".
  const amzDate = `${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
  const date = amzDate.slice(0, 8);
  const payloadHash = req.payload
    ? hex(await sha256(req.payload))
    : "UNSIGNED-PAYLOAD";

  const headers = new Map<string, string>([
    ["host", url.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ]);
  if (credentials.sessionToken)
    headers.set("x-amz-security-token", credentials.sessionToken);
  for (const [name, value] of Object.entries(req.headers ?? {}))
    headers.set(name.toLowerCase(), value.trim());

  const sorted = [...headers.entries()].sort(([a], [b]) => byString(a, b));
  const canonicalHeaders = sorted.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = sorted.map(([k]) => k).join(";");

  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [awsUriEncode(k), awsUriEncode(v)] as const)
    .sort(([a], [b]) => byString(a, b))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const scope = `${date}/${region}/s3/aws4_request`;
  const canonicalRequest = [
    req.method.toUpperCase(),
    url.pathname,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    hex(await sha256(encoder.encode(canonicalRequest))),
  ].join("\n");

  const kDate = await hmac(
    encoder.encode(`AWS4${credentials.secretAccessKey}`),
    date,
  );
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, "s3");
  const kSigning = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSigning, stringToSign));

  const result: Record<string, string> = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (credentials.sessionToken)
    result["x-amz-security-token"] = credentials.sessionToken;
  return result;
}
