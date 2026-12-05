import * as vscode from "vscode";
import { AuthError, ConfigError, CubeClient } from "../api";
import { formatSize } from "../tree/types";
import { buildMatchers, CubeRef, extractRefs } from "./scanner";

export interface LanguageDeps {
  client: CubeClient;
}

/**
 * Upper bound on document size for the language features. Scanning is a
 * regex pass over the whole text (O(doc)), so skip huge documents to keep
 * hover/definition/links responsive.
 */
export const MAX_DOCUMENT_CHARS = 500_000;

/**
 * Targets every file-scheme document, regardless of language: scanning is
 * regex-based (buildMatchers/extractRefs), so it is language-independent.
 * Restricting to scheme "file" means we never touch virtual/untitled
 * documents (their content isn't in the workspace and cube refs there would
 * produce diagnostics we can't meaningfully keep).
 */
export function documentSelector(): vscode.DocumentSelector {
  return [{ scheme: "file" }];
}

/**
 * URI for the cube filesystem provider. Uses Uri.from (not Uri.parse) so that
 * `#`, `?` and `/` inside keys are percent-encoded as path/fragment syntax
 * instead of being misinterpreted; the provider's parseUri decodes them back.
 */
export function cubeUri(bucket: string, key: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: "cube",
    authority: bucket,
    path: `/${key}`,
  });
}

function getMatchers() {
  const config = vscode.workspace.getConfiguration("cube-oss");
  return buildMatchers(
    config.get("apiUrl", ""),
    config.get("references.patterns", []),
  );
}

/**
 * The ref containing `position`, if any. Re-scans the whole document via
 * extractRefs and matches by span; the O(doc) cost is fine because this only
 * runs on hover/definition requests, not on every keystroke.
 */
function refAt(
  document: vscode.TextDocument,
  position: vscode.Position,
): CubeRef | undefined {
  if (document.getText().length > MAX_DOCUMENT_CHARS) {
    return undefined;
  }
  const offset = document.offsetAt(position);
  return extractRefs(document.getText(), getMatchers().matchers).find(
    (ref) => ref.index <= offset && offset <= ref.index + ref.length,
  );
}

interface RefPrefix {
  bucket: string;
  dir: string;
  partial: string;
}

/**
 * Longest in-line reference prefix ending at the cursor, e.g. for
 * "...files/photos/a b/im" -> bucket "photos", dir "a b", partial "im".
 * An empty bucket means the user is still typing the bucket name.
 */
function refPrefix(lineText: string): RefPrefix | undefined {
  const idx = lineText.lastIndexOf("files/");
  if (idx === -1) {
    return undefined;
  }
  // `fileUrl` always emits ".../files/", so a real reference has "/" (or line
  // start) right before "files/". Otherwise words like "profiles/" or
  // "my files/" would falsely trigger bucket completion.
  if (idx > 0 && lineText[idx - 1] !== "/") {
    return undefined;
  }
  const rest = lineText.slice(idx + "files/".length);
  if (/[\s"'()<>]/.test(rest)) {
    return undefined;
  }
  const slash = rest.indexOf("/");
  if (slash === -1) {
    return { bucket: "", dir: "", partial: rest };
  }
  const remainder = rest.slice(slash + 1);
  const lastSlash = remainder.lastIndexOf("/");
  return {
    bucket: rest.slice(0, slash),
    dir: lastSlash === -1 ? "" : remainder.slice(0, lastSlash),
    partial: remainder.slice(lastSlash + 1),
  };
}

export function registerCompletionProvider(
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerCompletionItemProvider(
    selector,
    {
      async provideCompletionItems(document, position) {
        const lineStart = new vscode.Position(position.line, 0);
        const parsed = refPrefix(
          document.getText(new vscode.Range(lineStart, position)),
        );
        if (!parsed) {
          return undefined;
        }
        try {
          // Two modes: no bucket typed yet -> offer buckets; bucket present ->
          // walk the provider's cached readDirectory for the current dir.
          // Cache misses trigger a one-time fetch, then serve from cache.
          const results = parsed.bucket
            ? (
                await vscode.workspace.fs.readDirectory(
                  cubeUri(parsed.bucket, parsed.dir),
                )
              ).map(([name, type]) => ({
                name,
                isDir: type === vscode.FileType.Directory,
              }))
            : (await deps.client.listBuckets()).map((name) => ({
                name,
                isDir: true,
              }));
          const range = new vscode.Range(
            position.line,
            position.character - parsed.partial.length,
            position.line,
            position.character,
          );
          return results.map(({ name, isDir }) => {
            const item = new vscode.CompletionItem(
              name,
              isDir
                ? vscode.CompletionItemKind.Folder
                : vscode.CompletionItemKind.File,
            );
            item.insertText = isDir ? `${name}/` : name;
            item.range = range;
            return item;
          });
        } catch {
          return undefined;
        }
      },
    },
    "/",
    ".",
  );
}

/**
 * DocumentLinks make Ctrl+Click open the cube editor instead of the public
 * URL in a browser: VS Code's built-in URL detection (selector {language:"*"})
 * follows links externally even when a DefinitionProvider answers, but a
 * more-specific DocumentLinkProvider's links replace overlapping built-in
 * links (LinksList._union).
 */
export function registerDocumentLinkProvider(
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerDocumentLinkProvider(selector, {
    provideDocumentLinks(document) {
      // Skip huge documents: the regex scan is O(doc) and this runs on every
      // render of the links list.
      if (document.getText().length > MAX_DOCUMENT_CHARS) {
        return undefined;
      }
      return extractRefs(document.getText(), getMatchers().matchers).map(
        (ref) =>
          new vscode.DocumentLink(
            new vscode.Range(
              document.positionAt(ref.index),
              document.positionAt(ref.index + ref.length),
            ),
            cubeUri(ref.bucket, ref.key),
          ),
      );
    },
  });
}

export function registerDefinitionProvider(
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerDefinitionProvider(selector, {
    provideDefinition(document, position) {
      const ref = refAt(document, position);
      if (!ref) {
        return undefined;
      }
      return new vscode.Location(
        cubeUri(ref.bucket, ref.key),
        new vscode.Position(0, 0),
      );
    },
  });
}

export function registerHoverProvider(
  deps: LanguageDeps,
  selector: vscode.DocumentSelector,
): vscode.Disposable {
  return vscode.languages.registerHoverProvider(selector, {
    async provideHover(document, position) {
      const ref = refAt(document, position);
      if (!ref) {
        return undefined;
      }
      const name = ref.key.split("/").pop() ?? ref.key;
      const md = new vscode.MarkdownString();
      md.appendMarkdown(`**${name}**\n\n`);
      let stat: vscode.FileStat | undefined;
      try {
        stat = await vscode.workspace.fs.stat(cubeUri(ref.bucket, ref.key));
      } catch {
        stat = undefined;
      }
      // fileUrl only throws ConfigError on an empty apiUrl; degrade to
      // name-only hover in that case.
      let url: string | undefined;
      try {
        url = deps.client.fileUrl(ref.bucket, ref.key);
      } catch {
        url = undefined;
      }
      if (url) {
        md.appendMarkdown(`[${url}](${url})\n\n`);
      }
      if (stat?.size) {
        md.appendMarkdown(
          `${vscode.l10n.t("Size: {0}", formatSize(stat.size))}\n\n`,
        );
      }
      if (stat?.mtime) {
        md.appendMarkdown(
          vscode.l10n.t("Modified: {0}", new Date(stat.mtime).toLocaleString()),
        );
      }
      return { contents: [md] };
    },
  });
}

function isSilentError(e: unknown): boolean {
  return (
    e instanceof AuthError ||
    e instanceof ConfigError ||
    (e instanceof vscode.FileSystemError && e.code === "Unavailable")
  );
}

export async function validateDocument(
  collection: vscode.DiagnosticCollection,
  document: vscode.TextDocument,
): Promise<void> {
  const refs = extractRefs(document.getText(), getMatchers().matchers);
  const diags: vscode.Diagnostic[] = [];
  // Refs are checked sequentially via the provider's cached stat; on auth/
  // config errors or backend unavailability we clear diagnostics and stop —
  // an unconfigured backend must not nag the user on every file.
  for (const ref of refs) {
    try {
      await vscode.workspace.fs.stat(cubeUri(ref.bucket, ref.key));
    } catch (e) {
      // Unconfigured backend or transient unavailability: stay silent.
      if (isSilentError(e)) {
        collection.set(document.uri, []);
        return;
      }
      const range = new vscode.Range(
        document.positionAt(ref.index),
        document.positionAt(ref.index + ref.length),
      );
      const diag = new vscode.Diagnostic(
        range,
        vscode.l10n.t(
          "Cube reference points to a missing file: {0}/{1}",
          ref.bucket,
          ref.key,
        ),
        vscode.DiagnosticSeverity.Warning,
      );
      diag.source = "cube-oss";
      diags.push(diag);
    }
  }
  collection.set(document.uri, diags);
}
