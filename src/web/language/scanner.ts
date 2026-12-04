export interface CubeRef {
  bucket: string;
  key: string;
  index: number;
  length: number;
}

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

/** Default matcher for public file URLs: `<apiUrl>files/<bucket>/<key>`. */
export function buildDefaultPattern(apiUrl: string): RefMatcher {
  const base = escapeRegExp(apiUrl.trim().replace(/\/+$/, ""));
  const source = String.raw`${base}/files/(?<bucket>[^/?#"'\\\s]+)/(?<key>[^"'\s)<>#]+)`;
  return { regex: new RegExp(source, "g"), source };
}

/**
 * Default pattern first, then custom patterns (named groups bucket/key,
 * falling back to positional $1/$2). Invalid regexes are skipped and reported.
 */
export function buildMatchers(
  apiUrl: string,
  patterns: string[],
): { matchers: RefMatcher[]; errors: string[] } {
  const matchers = [buildDefaultPattern(apiUrl)];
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

/** One pass per matcher, dropping refs that overlap an already-kept span. */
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
