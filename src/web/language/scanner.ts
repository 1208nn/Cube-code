import { escapeRegExp } from "../util";
import type { BackendType } from "../types";

/** A reference found in text; `index`/`length` are the span in the source text. */
export interface CubeRef {
  bucket: string;
  key: string;
  index: number;
  length: number;
  // Set for the default URL pattern; custom patterns have no owning backend.
  backendId?: string;
}

export interface RefMatcher {
  regex: RegExp;
  backendId?: string;
  /** Literal text before the bucket; completion splits the rest with it. */
  prefix?: string;
}

export function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// `<apiUrl>[/files/]<bucket>/<key>`; the char classes stop at markdown/HTML
// terminators (quotes, whitespace, parens, tags, query/fragment markers).
// Cube public URLs carry a literal `files/` segment, S3 path-style ones don't.
function buildPathPattern(
  url: string,
  pathPrefix: string,
  backendId?: string,
): RefMatcher {
  const raw = url.trim().replace(/\/+$/, "");
  const base = escapeRegExp(raw);
  return {
    regex: new RegExp(
      String.raw`${base}/${pathPrefix}(?<bucket>[^/?#"'\\\s]+)/(?<key>[^"'\s)<>#?]+)`,
      "g",
    ),
    backendId,
    prefix: `${raw}/${pathPrefix}`,
  };
}

export function buildDefaultPattern(
  apiUrl: string,
  backendId?: string,
): RefMatcher {
  return buildPathPattern(apiUrl, "files/", backendId);
}

// S3 path-style public URLs: `<endpoint>/<bucket>/<key>`; CDN mapping does
// not apply to S3 backends.
function buildS3Pattern(endpoint: string, backendId?: string): RefMatcher {
  return buildPathPattern(endpoint, "", backendId);
}

// Custom patterns use named `bucket`/`key` groups or positional $1/$2.
// Invalid regexes are skipped so one bad pattern can't disable the feature.
export function buildMatchers(
  backends: { id: string; url: string; type?: BackendType; cdn?: string }[],
  patterns: string[],
): RefMatcher[] {
  // Skip empty URLs so the unanchored pattern can't hijack unrelated links;
  // longest first so overlaps favor the more specific backend (extractRefs
  // keeps the earliest matcher's span).
  const sources = backends.flatMap((b) =>
    b.type === "s3"
      ? b.url.trim()
        ? [{ url: b.url, id: b.id, s3: true }]
        : []
      : [
          { url: b.url, id: b.id, s3: false },
          ...(b.cdn?.trim()
            ? [{ url: b.cdn.trim(), id: b.id, s3: false }]
            : []),
        ],
  );
  const matchers = sources
    .sort((a, b) => b.url.trim().length - a.url.trim().length)
    .map((s) =>
      s.s3 ? buildS3Pattern(s.url, s.id) : buildDefaultPattern(s.url, s.id),
    );
  for (const pattern of patterns)
    try {
      matchers.push({ regex: new RegExp(pattern, "g") });
    } catch {}

  return matchers;
}

// Overlaps keep the earliest matcher's span; decode failures fall back to raw.
export function extractRefs(
  text: string,
  matchers: RefMatcher[],
  max = 200,
): CubeRef[] {
  const refs: CubeRef[] = [];
  const overlaps = (ref: CubeRef) =>
    refs.some(
      (r) => r.index < ref.index + ref.length && ref.index < r.index + r.length,
    );
  for (const matcher of matchers) {
    if (refs.length >= max) break;
    matcher.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = matcher.regex.exec(text)) !== null && refs.length < max) {
      if (m[0].length === 0) {
        // Guard against zero-length matches looping forever.
        matcher.regex.lastIndex++;
        continue;
      }
      // Named groups shift positional indices, so only fall back to $1/$2
      // when the pattern has no named groups at all; a named-group pattern
      // without bucket/key is skipped rather than mis-read.
      const bucket = m.groups ? m.groups.bucket : m[1];
      const key = m.groups ? m.groups.key : m[2];
      if (!bucket || !key) continue;
      const ref: CubeRef = {
        bucket: decode(bucket),
        key: decode(key),
        index: m.index,
        length: m[0].length,
        backendId: matcher.backendId,
      };
      if (!overlaps(ref)) refs.push(ref);
    }
  }
  return refs;
}
