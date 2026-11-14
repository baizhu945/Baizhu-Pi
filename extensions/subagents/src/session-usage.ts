import { createReadStream } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, SettingsManager, type AgentSession, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./types.js";
import { resolveConfiguredSessionDir } from "./saved-agent.js";
import { toReportedUsage, type LifetimeUsage } from "./usage.js";

const USAGE_KIND = "subagent";
const USAGE_PROVIDER = "Subagents";

function usageDelta(usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } }): LifetimeUsage {
  return { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, cost: usage.cost.total };
}

function entryUsage(entry: SessionEntry) {
  if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") return entry.usage;
  if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
    return entry.message.usage;
  }
}

/** Observe the whole session, including follow-up turns after the initial prompt. */
export function observeSessionUsage(session: AgentSession, onUsage: (usage: LifetimeUsage) => void): void {
  session.subscribe(event => {
    let usage;
    if (event.type === "message_end" && (event.message.role === "assistant" || event.message.role === "toolResult")) {
      usage = event.message.usage;
    } else if (event.type === "compaction_end") {
      usage = event.result?.usage;
    } else if (event.type === "entry_appended") {
      // Cache warming uses a native usage entry. Boundary compactions emit an
      // appended entry instead of a compaction_end event.
      if (event.entry.type === "message") return;
      usage = entryUsage(event.entry);
    }
    if (usage) {
      try { onUsage(usageDelta(usage)); } catch { /* accounting must not interrupt the child */ }
    }
  });
}

export function recordSubagentUsage(ctx: ExtensionContext, childSessionId: string, usage: LifetimeUsage, includeTokens: boolean): void {
  const value = toReportedUsage(includeTokens ? usage : { input: 0, output: 0, cacheWrite: 0, cost: usage.cost });
  if (!value) return;
  // Pi 1.5 exposes the same SessionManager instance to extensions, typed as
  // read-only. Use its native ledger so the stock footer and /cost agree.
  const manager = ctx.sessionManager as AgentSession["sessionManager"];
  manager.appendUsage(USAGE_KIND, USAGE_PROVIDER, "total", value, childSessionId);
  // In TUI setStatus requests a render, without adding a visible status line.
  if (ctx.hasUI) ctx.ui.setStatus("subagents:usage", undefined);
}

interface SavedChild {
  path: string;
  id: string;
  parent: string;
}

async function readChildHeader(path: string): Promise<SavedChild | undefined> {
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return;
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const { bytesRead } = await file.read(buffer);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    const header = JSON.parse(lines.shift() ?? "");
    if (header?.type !== "session" || typeof header.id !== "string" || typeof header.parentSession !== "string") return;
    // The runner names its session before the first prompt. Ordinary forks
    // also have parentSession in their header, so require the runner's name.
    for (const line of lines) {
      const entry = JSON.parse(line);
      if (entry.type === "message") return;
      if (entry.type === "session_info" && typeof entry.name === "string" &&
          /#[0-9a-f]{8}$/.test(entry.name) && entry.timestamp >= header.timestamp) {
        return { path, id: header.id, parent: resolve(header.parentSession) };
      }
    }
  } catch {
    // Ignore unreadable or malformed logs.
  } finally {
    await file.close();
  }
}

async function readSavedSessionCost(path: string): Promise<number> {
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let total = 0;
  try {
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || (entry.type === "usage" && entry.kind === USAGE_KIND)) continue;
      const cost = entryUsage(entry)?.cost?.total;
      if (typeof cost === "number" && Number.isFinite(cost)) total += cost;
    }
  } catch {
    // A missing or truncated file still contributes any complete entries read.
  } finally {
    lines.close();
    input.destroy();
  }
  return total;
}

async function listSessionFiles(directories: Set<string>): Promise<string[]> {
  const results = await Promise.all([...directories].map(async dir => {
    const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return files.filter(file => file.isFile() && file.name.endsWith(".jsonl")).map(file => join(dir, file.name));
  }));
  return [...new Set(results.flat())];
}

/**
 * Recover the costs still present in older child session files. Native parent
 * entries are the checkpoint per child. Previously attached tool usage can
 * only be recognized in aggregate, so it offsets the historical backfill.
 */
export async function backfillSubagentCost(
  ctx: ExtensionContext,
  isCurrent: () => boolean,
  agents: Map<string, AgentConfig>,
): Promise<void> {
  const manager = ctx.sessionManager;
  const parentFile = manager.getSessionFile();
  if (!parentFile || !manager.getEntries().some(e => e.type === "message")) return;

  const agentDir = getAgentDir();
  const root = join(agentDir, "sessions");
  const settings = SettingsManager.create(ctx.cwd, agentDir);
  const directories = new Set<string>([dirname(parentFile)]);
  for (const configured of [process.env.PI_CODING_AGENT_SESSION_DIR, settings.getSessionDir?.(), ...[...agents.values()].map(agent => agent.sessionDir)]) {
    const dir = resolveConfiguredSessionDir(configured, ctx.cwd);
    if (dir) directories.add(dir);
  }
  const sessionDirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const dir of sessionDirs) {
    if (dir.isDirectory() || dir.isSymbolicLink()) directories.add(join(root, dir.name));
  }
  for (const entry of manager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== "subagents:record") continue;
    const data = entry.data as { resume?: { sessionFile?: unknown } } | undefined;
    const path = data?.resume?.sessionFile;
    if (typeof path === "string" && isAbsolute(path)) directories.add(dirname(path));
  }

  const parent = await realpath(parentFile).catch(() => resolve(parentFile));
  const paths = await listSessionFiles(directories);
  const found = new Map<string, SavedChild[]>();
  // Use the header to reject unrelated logs before reading any transcript body.
  for (let offset = 0; offset < paths.length && isCurrent(); offset += 24) {
    const batch = await Promise.all(paths.slice(offset, offset + 24).map(path => readChildHeader(path)));
    for (const session of batch) {
      if (!session) continue;
      const siblings = found.get(session.parent) ?? [];
      siblings.push(session);
      found.set(session.parent, siblings);
    }
  }
  if (!isCurrent()) return;

  const visited = new Map<string, SavedChild>();
  const pending = [resolve(parentFile), parent];
  while (pending.length > 0) {
    const path = pending.pop()!;
    for (const child of found.get(path) ?? []) {
      if (visited.has(child.id)) continue;
      visited.set(child.id, child);
      pending.push(child.path);
    }
  }

  const costs = new Map<string, number>();
  for (const [id, child] of visited) {
    if (!isCurrent()) return;
    costs.set(id, await readSavedSessionCost(child.path));
  }
  if (!isCurrent()) return;

  const existing = new Map<string, number>();
  let legacy = 0;
  for (const entry of manager.getEntries()) {
    if (entry.type === "usage" && entry.kind === USAGE_KIND && entry.note) {
      existing.set(entry.note, (existing.get(entry.note) ?? 0) + entry.usage.cost.total);
    } else if (entry.type === "message" && entry.message.role === "toolResult" &&
      (entry.message.toolName === "Agent" || entry.message.toolName === "steer_subagent")) {
      legacy += entry.message.usage?.cost.total ?? 0;
    }
  }

  // Legacy tool results did not identify which child they covered. Account
  // for that amount once and persist the rest against the matching children.
  for (const [id, total] of costs) {
    const cost = total - (existing.get(id) ?? 0);
    if (cost <= 1e-12) continue;
    const covered = Math.min(cost, legacy);
    legacy -= covered;
    if (cost - covered > 1e-12) {
      recordSubagentUsage(ctx, id, { input: 0, output: 0, cacheWrite: 0, cost: cost - covered }, false);
    }
  }
}
