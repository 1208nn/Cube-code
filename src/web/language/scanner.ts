import { escapeRegExp } from "../util";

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
}

export function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// `<apiUrl>files/<bucket>/<key>`; the char classes stop at markdown/HTML
// terminators (quotes, whitespace, parens, tags, query/fragment markers).
export function buildDefaultPattern(
  apiUrl: string,
  backendId?: string,
): RefMatcher {
  const base = escapeRegExp(apiUrl.trim().replace(/\/+$/, ""));
  return {
    regex: new RegExp(
      String.raw`${base}/files/(?<bucket>[^/?#"'\\\s]+)/(?<key>[^"'\s)<>#?]+)`,
      "g",
    ),
    backendId,
  };
}

// Custom patterns use named `bucket`/`key` groups or positional $1/$2.
// Invalid regexes are skipped so one bad pattern can't disable the feature.
export function buildMatchers(
  backends: { id: string; url: string; cdn?: string }[],
  patterns: string[],
): RefMatcher[] {
  // Skip empty URLs so the unanchored pattern can't hijack unrelated links;
  // longest first so overlaps favor the more specific backend (extractRefs
  // keeps the earliest matcher's span).
  const matchers = backends
    .flatMap((b) => [
      { url: b.url, id: b.id },
      ...(b.cdn?.trim() ? [{ url: b.cdn.trim(), id: b.id }] : []),
    ])
    .filter((s) => s.url.trim())
    .sort((a, b) => b.url.trim().length - a.url.trim().length)
    .map((s) => buildDefaultPattern(s.url, s.id));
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
