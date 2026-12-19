import * as vscode from "vscode";
import type { LanguageDeps } from "./providers";
import {
  invalidateStatCache,
  MAX_DOCUMENT_CHARS,
  registerProviders,
  validateDocument,
} from "./providers";

const DEBOUNCE_MS = 400;

// Per-key debounce: the latest call wins; nothing fires after cancel/clear.
class Debouncer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  schedule(key: string, ms: number, fn: () => void): void {
    this.cancel(key);
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        fn();
      }, ms),
    );
  }
  cancel(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }
  clearAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

export function registerLanguageFeatures(
  deps: LanguageDeps,
): vscode.Disposable[] {
  const collection = vscode.languages.createDiagnosticCollection(
    "cube-oss-references",
  );
  // Regex scanning is language-independent; "file" excludes virtual/untitled docs.
  const selector: vscode.DocumentSelector = [{ scheme: "file" }];
  const debouncer = new Debouncer();

  function validateNow(document: vscode.TextDocument): void {
    if (document.uri.scheme !== "file") return;
    const text = document.getText();
    if (text.length > MAX_DOCUMENT_CHARS) {
      collection.delete(document.uri);
      return;
    }
    void validateDocument(deps, collection, document, text);
  }

  function revalidateAll(): void {
    invalidateStatCache();
    for (const doc of vscode.workspace.textDocuments) validateNow(doc);
  }

  function validateDebounced(document: vscode.TextDocument): void {
    debouncer.schedule(document.uri.toString(), DEBOUNCE_MS, () =>
      validateNow(document),
    );
  }

  return [
    collection,
    ...registerProviders(deps, selector),
    vscode.workspace.onDidOpenTextDocument(validateNow),
    vscode.workspace.onDidChangeTextDocument((e) =>
      validateDebounced(e.document),
    ),
    vscode.workspace.onDidSaveTextDocument(validateNow),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) validateNow(editor.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      debouncer.cancel(doc.uri.toString());
      collection.delete(doc.uri);
    }),
    // Debounced validations must not fire after deactivation.
    new vscode.Disposable(() => debouncer.clearAll()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("cube-oss.references") ||
        e.affectsConfiguration("cube-oss.backend.entries")
      )
        // Every open document, not just the focused one: its diagnostics are
        // stale too and would only refresh on the next edit.
        revalidateAll();
    }),
    deps.secrets.onDidChange((e) => {
      if (e.key.startsWith("cube.apiKey")) revalidateAll();
    }),
  ];
}
