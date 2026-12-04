import type { AsyncLocalStorage } from "node:async_hooks";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const messageType = "changed-files";
const childSessionPolicyKey = Symbol.for("pi-subagents:child-session-policy");
type ToolEvents = Pick<ExtensionAPI, "on">;

function resolveToolPath(input: unknown, cwd: string): string | undefined {
  if (typeof input !== "string") return;
  // Match the normalization Pi applies to edit/write paths.
  const path = input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (path === "~" || path.startsWith("~/")) return resolve(join(homedir(), path.slice(2)));
  try {
    return resolve(cwd, path.startsWith("file://") ? fileURLToPath(path) : path);
  } catch {
    // Pi will reject malformed file URLs when it runs the tool.
  }
}

async function fileRevision(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    if (info.isFile()) return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    // The file may be new, inaccessible, or already removed.
  }
}

function formatPath(path: string): string {
  // Keep each filename on one display line and keep terminal control bytes inert.
  return path.replace(/[\u0000-\u001f\u007f-\u009f]/g, char => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function trackFileTools(events: ToolEvents, report: (path: string) => void) {
  const pending = new Map<string, { path: string; revision: string | undefined }>();

  events.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const path = resolveToolPath(event.input.path, ctx.cwd);
    if (path) pending.set(event.toolCallId, { path, revision: await fileRevision(path) });
  });

  events.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const before = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    const path = resolveToolPath(event.input.path, ctx.cwd);
    if (!path) return;
    const after = await fileRevision(path);
    // A later tool_call handler can rewrite the path. In that case only a
    // successful result identifies the write, since there is no matching baseline.
    const changed = before?.path === path ? after !== undefined && after !== before.revision : !event.isError;
    if (changed) report(await realpath(path).catch(() => path));
  });

  events.on("agent_settled", () => { pending.clear(); });
}

export default function changedFiles(pi: ExtensionAPI) {
  // The subagent runner binds its own tool observer even in isolated sessions.
  const state = globalThis as typeof globalThis & { [childSessionPolicyKey]?: AsyncLocalStorage<unknown> };
  if (state[childSessionPolicyKey]?.getStore() !== undefined) return;

  const paths = new Set<string>();
  let sessionGeneration = 0;
  let printFooter: string | undefined;

  trackFileTools(pi, path => paths.add(path));
  const unsubscribeChild = pi.events.on("subagents:observe-file-tools", data => {
    if (typeof (data as Partial<ToolEvents> | null)?.on !== "function") return;
    const generation = sessionGeneration;
    trackFileTools(data as ToolEvents, path => {
      if (generation === sessionGeneration) paths.add(path);
    });
  });

  pi.registerMessageRenderer(messageType, message => new Text(String(message.content), 1, 1));
  pi.on("context", event => ({
    messages: event.messages.filter(message => message.role !== "custom" || message.customType !== messageType),
  }));

  pi.on("session_start", () => {
    sessionGeneration++;
    paths.clear();
    printFooter = undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    const lines = ["本轮修改的文件", ...(paths.size ? [...paths].sort().map(formatPath) : ["无"])];
    paths.clear();
    const content = lines.join("\n");
    if (ctx.mode === "print") {
      printFooter = content;
    } else {
      pi.sendMessage({ customType: messageType, content, display: true }, { triggerTurn: false });
    }
  });

  pi.on("session_shutdown", (event, ctx) => {
    sessionGeneration++;
    paths.clear();
    unsubscribeChild();
    const footer = printFooter;
    printFooter = undefined;
    if (event.reason === "quit" && ctx.mode === "print" && footer) {
      // Print mode flushes the final assistant reply and restores stdout after shutdown.
      process.once("beforeExit", () => process.stdout.write(`\n${footer}\n`));
    }
  });
}
