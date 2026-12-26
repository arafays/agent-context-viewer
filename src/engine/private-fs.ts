/**
 * Owner-only files for derived session data.
 *
 * Transcripts are private (the agents store them 0600), so everything acv
 * derives from them — search text, metadata sidecars, database copies — must
 * not be readable by other users either.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"

/** acv's cache dir: XDG_CACHE_HOME/acv → ~/.cache/acv. */
export function cacheRoot(): string {
  const base = process.env.XDG_CACHE_HOME?.trim() ? process.env.XDG_CACHE_HOME : join(homedir(), ".cache")
  return join(base, "acv")
}

/** Create the cache root owner-only, tightening one an older version left open. */
export function ensureCacheRoot(): string {
  const root = cacheRoot()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    chmodSync(root, 0o700)
  } catch {
    /* not ours to change (e.g. a shared XDG_CACHE_HOME) */
  }
  return root
}

/** Owner-only directory below the cache root. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/** Atomic owner-only write (temp sibling + rename). */
export function writePrivateFile(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, file)
}

/** One path segment from untrusted text: never empty, "." or "..". */
export function safeSegment(value: string, fallback: string): string {
  const segment = value.replace(/[^\w.-]+/g, "_")
  return segment === "" || /^\.+$/.test(segment) ? fallback : segment
}

/**
 * Copy a SQLite database (with its -wal/-shm) into a fresh owner-only directory
 * that is deleted on exit. Used when a live WAL database rejects a read-only
 * connection; the copy can hold credentials, so it never goes to a shared path.
 */
export function copyDatabasePrivately(path: string): { path: string; remove(): void } {
  const dir = mkdtempSync(join(ensureCacheRoot(), "db-"))
  const remove = (): void => rmSync(dir, { recursive: true, force: true })
  process.once("exit", remove)
  const copy = join(dir, basename(path))
  copyFileSync(path, copy)
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix)
  }
  return { path: copy, remove }
}
