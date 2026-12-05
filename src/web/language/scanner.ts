/** A reference found in text; `index`/`length` are the span in the source text. */
export interface CubeRef {
  bucket: string;
  key: string;
  index: number;
  length: number;
}

export interface RefMatcher {
  regex: RegExp;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// `<apiUrl>files/<bucket>/<key>`; the char classes stop at markdown/HTML
// terminators (quotes, whitespace, parens, tags, query/fragment markers).
export function buildDefaultPattern(apiUrl: string): RefMatcher {
  const base = escapeRegExp(apiUrl.trim().replace(/\/+$/, ""));
  const source = String.raw`${base}/files/(?<bucket>[^/?#"'\\\s]+)/(?<key>[^"'\s)<>#]+)`;
  return { regex: new RegExp(source, "g") };
}

// Custom patterns use named `bucket`/`key` groups or positional $1/$2.
// Invalid regexes are skipped so one bad pattern can't disable the feature.
export function buildMatchers(
  apiUrl: string,
  patterns: string[],
): RefMatcher[] {
  // Without apiUrl the unanchored "files/..." pattern would hijack unrelated links.
  const matchers = apiUrl.trim() ? [buildDefaultPattern(apiUrl)] : [];
  for (const pattern of patterns) {
    try {
      matchers.push({ regex: new RegExp(pattern, "g") });
    } catch {
      // Invalid user pattern: skip.
    }
  }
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
