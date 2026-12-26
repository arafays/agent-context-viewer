/**
 * Vendored from @earendil-works/pi-coding-agent 1.12.0 (MIT):
 * - `dist/core/resource-loader.js` → `loadProjectContextFiles`, `loadContextFileFromDir`, `findShadowedContextFile`
 * - `dist/core/footer-data-provider.js` → `findGitPaths`
 * - `dist/core/source-info.js` → `getResourcePathKey` (synthetic paths never reach this code)
 * - `dist/utils/paths.js` → `canonicalizePath`, `resolvePath`
 * See NOTE.md in this directory.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { canonicalizePath, getPathComparisonKey, isPathWithin, pathsEqual, resolvePath } from "./paths.ts"

export interface ContextFile {
  path: string
  content: string
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function getResourcePathKey(path: string): string {
  return getPathComparisonKey(canonicalizePath(path))
}

function loadContextFileFromDir(dir: string): ContextFile | null {
  const candidates = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]
  for (const filename of candidates) {
    const filePath = join(dir, filename)
    if (existsSync(filePath)) {
      try {
        if (!statSync(filePath).isFile()) {
          continue
        }
        return {
          path: filePath,
          content: stripBom(readFileSync(filePath, "utf-8"))
        }
      } catch {
        // unreadable file → try next candidate
      }
    }
  }
  return null
}

/**
 * Locate the git repo containing cwd. Mirrors findGitPaths from footer-data-provider.js.
 * Returns { repoDir, commonGitDir, headPath } or null.
 */
export function findGitPaths(cwd: string): { repoDir: string; commonGitDir: string; headPath: string } | null {
  let dir = cwd
  while (true) {
    const gitPath = join(dir, ".git")
    if (existsSync(gitPath)) {
      try {
        const st = statSync(gitPath)
        if (st.isFile()) {
          const content = readFileSync(gitPath, "utf8").trim()
          if (content.startsWith("gitdir: ")) {
            const gitDir = resolve(dir, content.slice(8).trim())
            const headPath = join(gitDir, "HEAD")
            if (!existsSync(headPath)) return null
            const commonDirPath = join(gitDir, "commondir")
            const commonGitDir = existsSync(commonDirPath)
              ? resolve(gitDir, readFileSync(commonDirPath, "utf8").trim())
              : gitDir
            return { repoDir: dir, commonGitDir, headPath }
          }
        } else if (st.isDirectory()) {
          const headPath = join(gitPath, "HEAD")
          if (!existsSync(headPath)) return null
          return { repoDir: dir, commonGitDir: gitPath, headPath }
        }
      } catch {
        return null
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * The main repo's context file that a nested linked worktree's own copy shadows: both
 * are the same tracked AGENTS.md/CLAUDE.md, so loading both loads it twice.
 */
function findShadowedContextFile(cwd: string): string | undefined {
  const gitPaths = findGitPaths(cwd)
  if (!gitPaths) return undefined
  const commonGitDir = canonicalizePath(gitPaths.commonGitDir)
  const worktreeRoot = canonicalizePath(gitPaths.repoDir)
  const mainRepoRoot = dirname(commonGitDir)
  if (!isPathWithin(mainRepoRoot, worktreeRoot) || pathsEqual(worktreeRoot, mainRepoRoot)) return undefined
  if (!pathsEqual(canonicalizePath(join(mainRepoRoot, ".git")), commonGitDir)) return undefined
  const worktreeContextFile = loadContextFileFromDir(worktreeRoot)
  return worktreeContextFile ? join(mainRepoRoot, basename(worktreeContextFile.path)) : undefined
}

/**
 * Load the project context files for a cwd: the global AGENTS.md in the agent dir,
 * then every AGENTS.md/CLAUDE.md walking up from cwd to the filesystem root.
 * This is the exact list Pi injects into <project_context> in the system prompt.
 */
export function loadProjectContextFiles(options: { cwd: string; agentDir: string }): ContextFile[] {
  const resolvedCwd = resolvePath(options.cwd)
  const resolvedAgentDir = resolvePath(options.agentDir)
  const contextFiles: ContextFile[] = []
  // Keyed by real path: the agent dir can name an ancestor's file through a
  // symlink, and the same file must be injected only once.
  const seenPathKeys = new Set<string>()
  const globalContext = loadContextFileFromDir(resolvedAgentDir)
  if (globalContext) {
    contextFiles.push(globalContext)
    seenPathKeys.add(getResourcePathKey(globalContext.path))
  }
  const ancestorContextFiles: ContextFile[] = []
  const shadowedContextFile = findShadowedContextFile(resolvedCwd)
  let currentDir = resolvedCwd
  while (true) {
    const contextFile = loadContextFileFromDir(currentDir)
    // Compare the directory's real path, not the file's: a worktree AGENTS.md that
    // symlinks to the main repo's file resolves to the shadowed path itself.
    const isShadowed =
      shadowedContextFile !== undefined &&
      contextFile !== null &&
      pathsEqual(join(canonicalizePath(currentDir), basename(contextFile.path)), shadowedContextFile)
    if (contextFile && !isShadowed) {
      const pathKey = getResourcePathKey(contextFile.path)
      if (!seenPathKeys.has(pathKey)) {
        ancestorContextFiles.unshift(contextFile)
        seenPathKeys.add(pathKey)
      }
    }
    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) break
    currentDir = parentDir
  }
  contextFiles.push(...ancestorContextFiles)
  return contextFiles
}
