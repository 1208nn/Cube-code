import * as vscode from "vscode";
import {
  getDefaultBucketRef,
  setDefaultBucketRef,
  setShowAllBuckets,
} from "../state";
import type { BucketRef } from "../types";
import type { CubeNode } from "../tree";
import type { CommandContext } from "./shared";

export function registerBucketCommands(
  ctx: CommandContext,
): vscode.Disposable[] {
  const { reg, registry, backendFor, tree } = ctx;

  const setShowAll = (show: boolean): void => {
    setShowAllBuckets(show);
    void vscode.commands.executeCommand(
      "setContext",
      "cube-oss.showAllBuckets",
      show,
    );
    tree.refresh();
  };

  return [
    reg("cube.setDefaultBucket", async () => {
      const current = getDefaultBucketRef();
      const currentRef = current && registry.resolveBucketRef(current);
      const multi = registry.list().length > 1;
      const items: (vscode.QuickPickItem & { ref?: BucketRef })[] = [];
      for (const b of registry.list())
        try {
          for (const bucket of await backendFor(b.id).listBuckets())
            items.push({
              label: bucket,
              description:
                currentRef?.backendId === b.id && currentRef.bucket === bucket
                  ? vscode.l10n.t("Current default")
                  : multi
                    ? b.name
                    : undefined,
              ref: { backend: b.name, bucket },
            });
        } catch {
          // Skipping an unreachable backend beats failing the whole picker.
        }
      if (current)
        items.push({
          label: vscode.l10n.t("Clear default bucket"),
          description: current.bucket,
        });
      const pick = await vscode.window.showQuickPick(items, {
        title: vscode.l10n.t("Cube: Set the default bucket for this workspace"),
      });
      if (!pick) return;
      await setDefaultBucketRef(pick.ref);
      await vscode.window.showInformationMessage(
        pick.ref
          ? vscode.l10n.t(
              "Cube: {0} set as the default bucket for this workspace.",
              pick.ref.bucket,
            )
          : vscode.l10n.t("Cube: Default bucket cleared for this workspace."),
      );
    }),

    reg("cube.clearDefaultBucket", async () => {
      await setDefaultBucketRef(undefined);
      await vscode.window.showInformationMessage(
        vscode.l10n.t("Cube: Default bucket cleared for this workspace."),
      );
    }),

    reg("cube.setBucketAsDefault", async (node?: CubeNode) => {
      if (node?.kind !== "bucket") return;
      const backend = registry
        .list()
        .find((b) => b.id === node.backendId)?.name;
      if (!backend) return;
      await setDefaultBucketRef({ backend, bucket: node.bucket });
      await vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Cube: {0} set as the default bucket for this workspace.",
          node.bucket,
        ),
      );
    }),

    // Session-only toggle: the flag resets on reload, and the menu swaps
    // entries the same way the filename/WebP toggles do.
    reg("cube.showAllBuckets", () => setShowAll(true)),
    reg("cube.showDefaultBucketOnly", () => setShowAll(false)),
  ];
}
