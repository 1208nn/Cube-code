import type * as vscode from "vscode";
import { registerBucketCommands } from "./buckets";
import { registerConfigCommands, registerSettingsCommands } from "./config";
import { registerFileCommands } from "./files";
import { createContext, type CommandDeps } from "./shared";
import { registerUploadCommands } from "./uploads";

export function registerCommands(deps: CommandDeps): vscode.Disposable[] {
  const ctx = createContext(deps);
  return [
    ...registerConfigCommands(ctx),
    ...registerBucketCommands(ctx),
    ...registerSettingsCommands(ctx),
    ...registerUploadCommands(ctx),
    ...registerFileCommands(ctx),
  ];
}
