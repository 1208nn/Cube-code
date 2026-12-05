/** A reference found in text; `index`/`length` are the span in the source text. */
export interface CubeRef {
  bucket: string;
  key: string;
  index: number;
  length: number;
}

/** A prebuilt regex plus its original source string (for diagnostics). */
export interface RefMatcher {
  regex: RegExp;
  source: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Default matcher for public file URLs: `<apiUrl>files/<bucket>/<key>`.
 * The bucket captures up to any of /?#"'\ (so the URL stops at quotes or
 * query/fragment separators); the key stops at "'\s)<># so markdown/HTML
 * terminators (quotes, whitespace, parens, tags, anchors) end the match.
 */
export function buildDefaultPattern(apiUrl: string): RefMatcher {
  const base = escapeRegExp(apiUrl.trim().replace(/\/+$/, ""));
  const source = String.raw`${base}/files/(?<bucket>[^/?#"'\\\s]+)/(?<key>[^"'\s)<>#]+)`;
  return { regex: new RegExp(source, "g"), source };
}

/**
 * Build the matcher list: the default pattern is always first, then custom
 * patterns from `cube-oss.references.patterns` (named `bucket`/`key` groups,
 * falling back to positional $1/$2). Invalid regexes are skipped and reported
 * in `errors` — never fatal, so one bad user pattern can't disable the feature.
 */
export function buildMatchers(
  apiUrl: string,
  patterns: string[],
): { matchers: RefMatcher[]; errors: string[] } {
  // Without an apiUrl there is no public URL to recognize; the unanchored
  // "files/..." pattern would hijack unrelated links in every document.
  const matchers = apiUrl.trim() ? [buildDefaultPattern(apiUrl)] : [];
  const errors: string[] = [];
  for (const pattern of patterns) {
    try {
      matchers.push({ regex: new RegExp(pattern, "g"), source: pattern });
    } catch {
      errors.push(pattern);
    }
  }
  return { matchers, errors };
}

/**
 * Scan `text` with each matcher (single pass per matcher), up to `max` refs.
 * Overlapping spans keep the first match (from the earliest matcher); bucket
 * and key are decoded, falling back to the raw value on malformed escapes.
 */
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
    if (refs.length >= max) {
      break;
    }
    const regex = matcher.regex;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null && refs.length < max) {
      if (m[0].length === 0) {
        // Guard against zero-length matches looping forever.
        regex.lastIndex++;
        continue;
      }
      const bucket = m.groups?.bucket ?? m[1];
      const key = m.groups?.key ?? m[2];
      if (!bucket || !key) {
        continue;
      }
      const ref: CubeRef = {
        bucket: decode(bucket),
        key: decode(key),
        index: m.index,
        length: m[0].length,
      };
      if (!overlaps(ref)) {
        refs.push(ref);
      }
    }
  }
  return refs;
}
