import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, type FileEntry, type SessionHeader, type SessionInfo } from "@earendil-works/pi-coding-agent";
import type { ListProgress } from "./picker.ts";

const INDEX_VERSION = 1;

interface CachedSession {
  revision: string;
  info: SessionInfo | null;
}

interface Directory {
  path: string;
  indexFile: string;
  previous: Map<string, CachedSession>;
  next: Map<string, CachedSession>;
}

export async function listSessionDirectories(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => join(root, entry.name));
  } catch { return []; }
}

async function mapConcurrent<T, R>(items: T[], limit: number, signal: AbortSignal, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      signal.throwIfAborted();
      const index = next++;
      results[index] = await map(items[index]!);
    }
  }));
  signal.throwIfAborted();
  return results;
}

async function fileState(path: string) {
  const stats = await stat(path, { bigint: true });
  if (!stats.isFile()) return undefined;
  return {
    revision: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    size: Number(stats.size),
    mtime: Number(stats.mtimeMs),
  };
}

// Match the fields Pi's session list derives from the full log, including
// inactive branches, without opening a SessionManager that could repair it.
async function readSession(path: string, size: number, mtime: number, signal: AbortSignal): Promise<SessionInfo | null> {
  if (!size) return null;
  const stream = createReadStream(path, { encoding: "utf8", end: size - 1, signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let header: SessionHeader | undefined;
  let name: string | undefined;
  let firstMessage = "";
  let messageCount = 0;
  let lastActivity = 0;
  const texts: string[] = [];
  try {
    for await (const line of lines) {
      let entry: FileEntry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry) continue;
      if (!header) {
        if (entry.type !== "session" || typeof entry.id !== "string") return null;
        header = entry;
        continue;
      }
      if (entry.type === "session_info") name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
      if (entry.type !== "message") continue;
      messageCount++;
      const message = entry.message;
      if (!message || !("content" in message) || (message.role !== "user" && message.role !== "assistant")) continue;
      const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp);
      if (!Number.isNaN(timestamp)) lastActivity = Math.max(lastActivity, timestamp);
      const text = typeof message.content === "string" ? message.content
        : Array.isArray(message.content) ? message.content.filter(block => block?.type === "text").map(block => block.text).join(" ")
        : "";
      if (!text) continue;
      texts.push(text);
      if (!firstMessage && message.role === "user") firstMessage = text;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (!header) return null;
  const created = new Date(header.timestamp);
  return {
    path, id: header.id, name,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
    created,
    modified: new Date(lastActivity || (Number.isNaN(created.getTime()) ? mtime : created.getTime())),
    messageCount, firstMessage: firstMessage || "(no messages)", allMessagesText: texts.join(" "),
  };
}

async function readIndex(file: string): Promise<Map<string, CachedSession>> {
  try {
    const index = JSON.parse(await readFile(file, "utf8"));
    if (index.version !== INDEX_VERSION || !Array.isArray(index.sessions)) return new Map();
    const entries = new Map<string, { revision: string; info: Omit<SessionInfo, "created" | "modified"> & { created: string | null; modified: string } | null }>(index.sessions);
    const cached = new Map<string, CachedSession>();
    for (const [name, entry] of entries) {
      const info = entry?.info;
      if (typeof entry?.revision !== "string" || (info !== null && (
        typeof info?.path !== "string" || typeof info.id !== "string" || typeof info.cwd !== "string" ||
        (info.created !== null && typeof info.created !== "string") ||
        typeof info.modified !== "string" || !Number.isFinite(Date.parse(info.modified)) ||
        typeof info.firstMessage !== "string" || typeof info.allMessagesText !== "string" || typeof info.messageCount !== "number" ||
        (info.name !== undefined && typeof info.name !== "string") ||
        (info.parentSessionPath !== undefined && typeof info.parentSessionPath !== "string")
      ))) continue;
      cached.set(name, { revision: entry.revision, info: info && {
        ...info, name: info.name, parentSessionPath: info.parentSessionPath,
        created: new Date(info.created ?? NaN), modified: new Date(info.modified),
      } });
    }
    return cached;
  } catch { return new Map(); }
}

export class SessionIndex {
  private readonly cacheDir = join(getAgentDir(), "cache", "session-picker");
  private readonly cache = new Map<string, Map<string, CachedSession>>();

  private async save(directory: Directory): Promise<void> {
    const temporary = join(this.cacheDir, `${randomUUID()}.tmp`);
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ version: INDEX_VERSION, sessions: [...directory.next] }), { mode: 0o600 });
      await rename(temporary, directory.indexFile);
    } catch {
      await unlink(temporary).catch(() => {});
      // A missing or unwritable cache does not prevent using the picker.
    }
  }

  async list(paths: string[], include: (session: SessionInfo) => boolean, progress: ListProgress, signal: AbortSignal): Promise<SessionInfo[]> {
    const directories: Directory[] = [];
    const files = (await mapConcurrent(paths, 16, signal, async path => {
      const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
      const names = entries.filter(entry => entry.name.endsWith(".jsonl") && (entry.isFile() || entry.isSymbolicLink()));
      const indexFile = join(this.cacheDir, `${createHash("sha256").update(path).digest("hex")}.json`);
      const previous = this.cache.get(path) ?? await readIndex(indexFile);
      const directory: Directory = { path, indexFile, previous, next: new Map() };
      directories.push(directory);
      return names.map(({ name }) => ({ name, path: join(path, name), directory }));
    })).flat();
    const sessions: SessionInfo[] = [];
    const add = (info: SessionInfo | null) => { if (info && include(info)) sessions.push(info); };
    const changed = (await mapConcurrent(files, 32, signal, async file => {
      const state = await fileState(file.path).catch(() => undefined);
      if (!state) return undefined;
      const cached = file.directory.previous.get(file.name);
      if (cached?.revision !== state.revision || (cached.info && cached.info.path !== file.path)) return { ...file, ...state };
      file.directory.next.set(file.name, cached);
      add(cached.info);
      return undefined;
    })).filter(file => file !== undefined).sort((a, b) => b.mtime - a.mtime);

    let loaded = files.length - changed.length;
    let lastPublish = performance.now();
    if (changed.length && sessions.length) progress(loaded, files.length, [...sessions]);
    await mapConcurrent(changed, 8, signal, async file => {
      try {
        const info = await readSession(file.path, file.size, file.mtime, signal);
        const after = await fileState(file.path);
        if (after?.revision === file.revision) file.directory.next.set(file.name, { revision: file.revision, info });
        if (after) add(info);
      } catch { signal.throwIfAborted(); }
      loaded++;
      if (performance.now() - lastPublish >= 80 && loaded < files.length) {
        progress(loaded, files.length, [...sessions]);
        lastPublish = performance.now();
      }
    });
    await mapConcurrent(directories, 4, signal, async directory => {
      this.cache.set(directory.path, directory.next);
      if (directory.previous.size !== directory.next.size || [...directory.next].some(([name, entry]) => directory.previous.get(name) !== entry)) {
        await this.save(directory);
      }
    });
    return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime() || basename(b.path).localeCompare(basename(a.path)));
  }
}
