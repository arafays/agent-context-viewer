/**
 * Vendored from @earendil-works/pi-coding-agent 1.12.0 `dist/utils/paths.js` (MIT).
 * Only the helpers used by the vendored session/context code; verified line-by-line
 * against 1.12.0 dist (.js runtime + .d.ts types). See NOTE.md.
 * Not ported (unused by vendored code): getFileRevision, isLocalPath,
 * shortenHomePath, getCwdRelativePath, formatPathRelativeToCwdOrAbsolute, markPathIgnoredByCloudSync.
 */
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve as nodeResolvePath, posix, win32 } from "node:path"
import { fileURLToPath } from "node:url"

export interface PathInputOptions {
  /** Trim leading/trailing whitespace before normalization. */
  trim?: boolean
  /** Expand leading `~` to a home directory. Defaults to true. */
  expandTilde?: boolean
  /** Home directory used for `~` expansion. Defaults to `os.homedir()`. */
  homeDir?: string
}

/**
 * Resolve a path to its canonical (real) form, following symlinks.
 * Falls back to the raw path if resolution fails (e.g. the target does
 * not exist yet), so that callers never crash on missing filesystem
 * entries.
 */
export function canonicalizePath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Key for comparing filesystem paths: the resolved absolute path, case-folded
 * on Windows because Windows paths are case-insensitive.
 * Does not touch the filesystem; call `canonicalizePath` first when symlinks
 * must compare equal. Use only for comparison, never for display or
 * filesystem access.
 */
export function getPathComparisonKey(path: string): string {
  const pathApi = getPlatformPathApi()
  const resolvedPath = pathApi.resolve(path)
  return pathApi === win32 ? resolvedPath.toLowerCase() : resolvedPath
}

function getPlatformPathApi(): typeof win32 {
  return process.platform === "win32" ? win32 : posix
}

/** True when both paths name the same location (see `getPathComparisonKey`). */
export function pathsEqual(left: string, right: string): boolean {
  return getPathComparisonKey(left) === getPathComparisonKey(right)
}

/** True when `child` is `parent` or inside it (see `getPathComparisonKey`). */
export function isPathWithin(parent: string, child: string): boolean {
  const parentKey = getPathComparisonKey(parent)
  const childKey = getPathComparisonKey(child)
  if (childKey === parentKey) return true
  // Filesystem roots already end with a separator.
  const pathSep = getPlatformPathApi().sep
  return childKey.startsWith(parentKey.endsWith(pathSep) ? parentKey : `${parentKey}${pathSep}`)
}

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths to a form native Windows APIs accept. */
export function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i)
  if (!match) return filePath
  const drive = match[1]
  if (drive === undefined) return filePath
  const suffix = match[2]?.replaceAll("/", "\\")
  return `${drive.toUpperCase()}:\\${suffix ?? ""}`
}

export function normalizePath(input: string, options: PathInputOptions = {}): string {
  let normalized = options.trim ? input.trim() : input
  if (process.platform === "win32") {
    normalized = normalizeWindowsShellPath(normalized)
  }
  if (options.expandTilde ?? true) {
    const home = options.homeDir ?? homedir()
    if (normalized === "~") return home
    if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
      return join(home, normalized.slice(2))
    }
  }
  if (/^file:\/\//.test(normalized)) {
    return fileURLToPath(normalized)
  }
  return normalized
}

export function resolvePath(input: string, baseDir: string = process.cwd(), options: PathInputOptions = {}): string {
  const normalized = normalizePath(input, options)
  const normalizedBaseDir = normalizePath(baseDir)
  return isAbsolute(normalized) ? nodeResolvePath(normalized) : nodeResolvePath(normalizedBaseDir, normalized)
}
