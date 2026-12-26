/**
 * Codex adapter — reads sessions from ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl.
 *
 * Codex stores EVERYTHING inline per session file, so nothing needs reconstruction:
 *   - session_meta.base_instructions.text  → the exact system prompt
 *   - developer-role messages              → permissions instructions, multi-agent mode
 *   - user-role messages                   → AGENTS.md, skills, real prompts (embedded!)
 *   - response_item (message/reasoning/tool calls) + event_msg token_count → per-request usage
 *   - turn_context                          → model, effort, sandbox per turn
 *   - compacted                             → summary + the exact history that replaced the old one
 *
 * Codex compresses rollouts older than a week to `rollout-*.jsonl.zst` and moves
 * archived threads to ~/.codex/archived_sessions; both are read.
 */
import type { Dirent } from "node:fs"
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { constants, zstdDecompressSync } from "node:zlib"
import { isFresh as cacheIsFresh, type MetaCache, metaCacheKey } from "../../engine/meta-cache.ts"
import { SearchFileBuilder } from "../../engine/transcript-lines.ts"
import type {
  AgentSession,
  ContextFile,
  ContextPoint,
  NormalizedMessage,
  SessionContextInfo,
  SessionEventView,
  SessionMeta,
  Turn,
  UsageTotals
} from "../types.ts"

const SCAN_BYTES = 64 * 1024
const MAX_FIRST_LINE_BYTES = 1024 * 1024
const zeroUsage = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 })

function codexHome(): string {
  return process.env.CODEX_HOME ? process.env.CODEX_HOME : join(homedir(), ".codex")
}

export function getSessionsDir(): string {
  return join(codexHome(), "sessions")
}

/** rollout-<timestamp>-<id>.jsonl[.zst] → <timestamp>-<id> */
function idFromPath(path: string): string {
  return basename(path)
    .replace(/^rollout-/, "")
    .replace(/\.jsonl(\.zst)?$/, "")
}

type RawEvent = {
  type?: string
  timestamp?: string
  payload?: Record<string, unknown>
}

function parseLine(line: string): RawEvent | null {
  try {
    const o = JSON.parse(line) as RawEvent
    if (o && typeof o === "object") return o
  } catch {
    /* tolerate malformed lines */
  }
  return null
}

/** First line of a compressed rollout: decompress a prefix, or everything when that is not enough. */
function readFirstLineCompressed(path: string): string {
  try {
    const fd = openSync(path, "r")
    let head: Buffer
    try {
      const buf = Buffer.alloc(SCAN_BYTES)
      head = buf.subarray(0, readSync(fd, buf, 0, SCAN_BYTES, 0))
    } finally {
      closeSync(fd)
    }
    const text = zstdDecompressSync(head, { finishFlush: constants.ZSTD_e_flush }).toString("utf8")
    const nl = text.indexOf("\n")
    if (nl !== -1) return text.slice(0, nl + 1)
  } catch {
    /* truncated input rejected → full read below */
  }
  try {
    return readFileAll(path).split("\n", 1)[0] ?? ""
  } catch {
    return ""
  }
}

function readFirstLine(path: string): string {
  if (path.endsWith(".zst")) return readFirstLineCompressed(path)
  try {
    const fd = openSync(path, "r")
    try {
      // Chunk-scan for the first complete newline-terminated line: the first
      // line is session_meta, which can exceed 64KB when base_instructions
      // (system prompt) is embedded — truncating it loses cwd/id.
      const chunks: Buffer[] = []
      let total = 0
      while (total < MAX_FIRST_LINE_BYTES) {
        const buf = Buffer.alloc(SCAN_BYTES)
        const n = readSync(fd, buf, 0, SCAN_BYTES, total)
        if (n <= 0) break
        total += n
        const valid = buf.subarray(0, n)
        const nl = valid.indexOf("\n")
        if (nl !== -1) {
          return Buffer.concat([...chunks, valid.subarray(0, nl + 1)]).toString("utf8")
        }
        chunks.push(valid)
      }
      return Buffer.concat(chunks).toString("utf8")
    } finally {
      closeSync(fd)
    }
  } catch {
    return ""
  }
}

function walkSessionFiles(dir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) walkSessionFiles(full, out)
    else if (e.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(e.name)) {
      // while Codex swaps one for the other both can exist; the plain file wins
      if (e.name.endsWith(".zst") && existsSync(full.slice(0, -".zst".length))) continue
      out.push(full)
    }
  }
}

const TOOL_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output", "tool_search_output"])

function readUsage(u: Record<string, unknown> | undefined): RequestUsage | null {
  if (!u) return null
  const cacheRead = num(u.cached_input_tokens)
  return {
    // Codex input_tokens includes cached_input_tokens. Normalize uncached input.
    input: Math.max(0, num(u.input_tokens) - cacheRead),
    output: num(u.output_tokens),
    cacheRead,
    cacheWrite: num(u.cache_write_input_tokens)
  }
}

/** Structured discovery counters: serialized whitespace and long payloads are valid. */
function countKinds(text: string) {
  let messageCount = 0
  let user = 0
  let assistant = 0
  let toolResults = 0
  let compactions = 0
  let usage: RequestUsage | null = null
  let model: string | undefined
  let thinkingLevel: string | undefined
  for (const line of text.split("\n")) {
    const event = parseLine(line)
    if (!event) continue
    const payload = event.payload ?? {}
    if (event.type === "turn_context") {
      if (typeof payload.model === "string") model = payload.model
      if (typeof payload.effort === "string") thinkingLevel = payload.effort
    }
    if (event.type === "compacted") compactions++
    if (event.type === "event_msg" && payload.type === "token_count") {
      const info = payload.info as { total_token_usage?: Record<string, unknown> } | null | undefined
      usage = readUsage(info?.total_token_usage) ?? usage
    }
    if (event.type !== "response_item") continue
    messageCount++
    if (payload.type === "message" && payload.role === "user") user++
    else if (payload.type === "message" && payload.role === "assistant") assistant++
    else if (TOOL_OUTPUT_TYPES.has(String(payload.type))) toolResults++
  }
  return { messageCount, user, assistant, toolResults, compactions, usage, model, thinkingLevel }
}

function readFileAll(path: string): string {
  const fd = openSync(path, "r")
  try {
    const st = statSync(path)
    const buf = Buffer.alloc(st.size)
    let off = 0
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off)
      if (n <= 0) break
      off += n
    }
    return (path.endsWith(".zst") ? zstdDecompressSync(buf) : buf).toString("utf8")
  } finally {
    closeSync(fd)
  }
}

export function discoverSessions(cache?: MetaCache): SessionMeta[] {
  const files: string[] = []
  for (const dir of [getSessionsDir(), join(codexHome(), "archived_sessions")]) walkSessionFiles(dir, files)
  const metas: SessionMeta[] = []
  for (const path of files) {
    try {
      const st = statSync(path)
      const header = parseLine(readFirstLine(path))
      const payload = header?.payload ?? {}
      const cwd = typeof payload.cwd === "string" ? payload.cwd : ""
      const id = typeof payload.id === "string" ? payload.id : idFromPath(path)
      const project = cwd.split("/").filter(Boolean).pop() ?? "unknown"
      // Cache hit: reuse the parsed meta (counters + searchText) without
      // reading the whole file twice.
      if (cache) {
        const key = metaCacheKey({ tool: "codex", project, id })
        const entry = cache.read(key)
        if (entry && cacheIsFresh(entry, st.size, st.mtimeMs)) {
          metas.push({ ...entry.meta!, path, updatedAt: st.mtime.toISOString(), sizeBytes: st.size })
          continue
        }
      }
      const text = readFileAll(path)
      const counts = countKinds(text)
      const metaBase: SessionMeta = {
        tool: "codex",
        id,
        path,
        cwd,
        project,
        startedAt: typeof payload.timestamp === "string" ? payload.timestamp : st.mtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
        sizeBytes: st.size,
        name: project,
        model: counts.model,
        thinkingLevel: counts.thinkingLevel,
        messageCount: counts.messageCount,
        userMessages: counts.user,
        assistantMessages: counts.assistant,
        toolResults: counts.toolResults,
        tokens: counts.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compactionCount: counts.compactions,
        customTypes: counts.compactions ? [{ type: "compaction", count: counts.compactions }] : []
      }
      const searchText = buildSearchText(metaBase, text)
      const meta: SessionMeta = {
        ...metaBase,
        ...(searchText ? { searchText } : {})
      }
      if (cache) {
        cache.write(metaCacheKey({ tool: "codex", project, id }), {
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          meta
        })
      }
      metas.push(meta)
    } catch {
      /* skip unreadable */
    }
  }
  metas.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
  return metas
}

/**
 * Searchable text for the fuzzy index, in the header/content line format.
 * Codex embeds AGENTS.md + skills as user-role messages; we skip those
 * (noise for content search) and keep real prompts + assistant replies.
 * Also emits the exact system prompt from session_meta (first unit).
 */
function buildSearchText(meta: SessionMeta, text: string): string {
  const b = SearchFileBuilder.start(meta)
  let turn = 0
  for (const line of text.split("\n")) {
    const ev = parseLine(line)
    if (!ev) continue
    const p = (ev.payload ?? {}) as Record<string, unknown>
    if (ev.type === "session_meta") {
      const bi = p.base_instructions as { text?: string } | undefined
      if (bi && typeof bi.text === "string" && bi.text.trim()) {
        b.emit(-1, "system prompt", bi.text)
      }
      continue
    }
    if (ev.type !== "response_item" || p.type !== "message") continue
    const role = p.role as string | undefined
    const blocks = (p.content as Array<{ type?: string; text?: string }> | undefined) ?? []
    const t = blocks
      .map((x) => (typeof x.text === "string" ? x.text : ""))
      .join("\n")
      .trim()
    if (!t) continue
    if (role === "user" && !isInjected(t)) {
      b.emit(turn, "user", t)
    } else if (role === "assistant") {
      b.emit(turn, "assistant", t)
    } else if (role === "developer") {
      b.emit(turn, "developer", t)
    }
    if (role === "user" && !isInjected(t)) turn++
  }
  return b.toString()
}

/** User-role messages Codex writes itself (context, not something the user typed). */
const INJECTED_PREFIXES = [
  "# AGENTS.md instructions",
  "<skill>",
  "<user_instructions>",
  "<environment_context>",
  "<environments_instructions>",
  "<turn_aborted>",
  "<subagent_notification>"
]

function isInjected(text: string | undefined): boolean {
  const t = text?.trimStart() ?? ""
  return INJECTED_PREFIXES.some((prefix) => t.startsWith(prefix))
}

// ---------------------------------------------------------------------------
// full load
// ---------------------------------------------------------------------------

type ItemKind = "developer" | "user" | "assistant" | "reasoning" | "tool_call" | "tool_output" | "compaction" | "agent"

interface Item {
  line: number
  kind: ItemKind
  text?: string
  summary?: string
  toolName?: string
  toolCallId?: string
  input?: unknown
  output?: unknown
  isError?: boolean
  timestamp: number
}

interface RequestUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Text of a message content array or a tool output (string, or structured content items). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content)
  return (content as Array<{ type?: string; text?: string }>)
    .map((b) => (typeof b?.text === "string" ? b.text : b?.type ? `[${b.type}]` : ""))
    .join("\n")
    .trim()
}

/** One Responses API item (a `response_item` payload or a `replacement_history` entry). */
function toItem(p: Record<string, unknown>, line: number, timestamp: number): Item | null {
  const at = { line, timestamp }
  const callId = typeof p.call_id === "string" ? p.call_id : undefined
  switch (p.type) {
    case "message": {
      const role = p.role === "system" ? "developer" : p.role
      if (role !== "developer" && role !== "user" && role !== "assistant") return null
      return { ...at, kind: role, text: contentText(p.content) }
    }
    case "agent_message":
      return { ...at, kind: "agent", text: `${String(p.author)} → ${String(p.recipient)}\n${contentText(p.content)}` }
    case "reasoning": {
      const summary = contentText(p.summary)
      const text = contentText(p.content)
      const encrypted = !summary && !text && typeof p.encrypted_content === "string"
      return { ...at, kind: "reasoning", summary, text: encrypted ? "[reasoning encrypted]" : text }
    }
    case "function_call":
    case "custom_tool_call": {
      const name = typeof p.name === "string" ? p.name : "tool"
      const toolName = typeof p.namespace === "string" && p.namespace ? `${p.namespace}.${name}` : name
      return { ...at, kind: "tool_call", toolName, toolCallId: callId ?? `call-${line}`, input: p.input ?? p.arguments }
    }
    case "local_shell_call":
      return { ...at, kind: "tool_call", toolName: "local_shell", toolCallId: callId, input: p.action }
    case "tool_search_call":
      return { ...at, kind: "tool_call", toolName: "tool_search", toolCallId: callId, input: p.arguments }
    case "web_search_call":
      return { ...at, kind: "tool_call", toolName: "web_search", toolCallId: callId, input: p.action }
    case "image_generation_call":
      return { ...at, kind: "tool_call", toolName: "image_generation", input: p.revised_prompt }
    case "function_call_output":
    case "custom_tool_call_output":
      return {
        ...at,
        kind: "tool_output",
        toolCallId: callId,
        output: contentText(p.output),
        isError: p.is_error === true || p.isError === true
      }
    case "tool_search_output":
      return { ...at, kind: "tool_output", toolCallId: callId, output: contentText(p.tools) }
    case "compaction":
    case "compaction_summary":
    case "context_compaction":
      return { ...at, kind: "compaction", text: "[compacted history, encrypted by the provider]" }
    default:
      return null
  }
}

interface CodexParse {
  meta: SessionMeta
  items: Item[]
  turns: Array<{ index: number; startLine: number; endLine: number; turnId?: string; model?: string; effort?: string }>
  requests: Array<{
    line: number // token_count line
    usage: RequestUsage
    model: string | null
  }>
  systemPrompt: string
  basePath: string
  git: { branch?: string; repo?: string }
  contextFiles: ContextFile[]
  skills: Array<{ name: string; description: string; filePath: string }>
  modelProvider: string
  events: SessionEventView[]
  modelPerTurn: Map<number, string> // turn index -> model (from turn_context)
}

function isoToEpoch(ts: string | undefined, fallback: number): number {
  if (!ts) return fallback
  const t = Date.parse(ts)
  return Number.isNaN(t) ? fallback : t
}

export function loadSession(path: string): AgentSession {
  const st = statSync(path)
  const text = readFileAll(path)

  const events: SessionEventView[] = []
  const items: Item[] = []
  const turnSpans: Array<{
    index: number
    startLine: number
    endLine: number
    turnId?: string
    model?: string
    effort?: string
  }> = []
  const requests: CodexParse["requests"] = []
  const contextFiles: ContextFile[] = []
  const skills: CodexParse["skills"] = []
  const modelPerTurn = new Map<number, string>()
  /** each compaction with the history that replaced everything before it */
  const compactions: Array<{ line: number; timestamp: number; summary: string; tokensBefore: number; items: Item[] }> =
    []
  const advertisedTools = new Set<string>()
  let sawMeta = false

  let basePath = ""
  let systemPrompt = ""
  let git: { branch?: string; repo?: string } = {}
  let modelProvider = ""
  let id = idFromPath(path)
  let startedAt = st.mtime.toISOString()
  let model: string | null = null
  let currentTurn: number | null = null

  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const ev = parseLine(lines[i] ?? "")
    if (!ev) continue
    const lineNo = i + 1
    const ts = isoToEpoch(ev.timestamp, st.mtime.getTime())
    const p = (ev.payload ?? {}) as Record<string, unknown>

    switch (ev.type) {
      case "session_meta": {
        // a fork copies its parent's records, session_meta included; the first is its own
        if (sawMeta) break
        sawMeta = true
        id = typeof p.id === "string" ? p.id : id
        if (typeof p.cwd === "string") basePath = p.cwd
        if (typeof p.timestamp === "string") startedAt = p.timestamp
        if (typeof p.model_provider === "string") modelProvider = p.model_provider
        const bi = p.base_instructions as { text?: string } | undefined
        if (bi && typeof bi.text === "string") systemPrompt = bi.text
        const g = p.git as { branch?: string; repository_url?: string } | undefined
        if (g) {
          git = { branch: g.branch, repo: g.repository_url }
        }
        break
      }
      case "event_msg": {
        const kind = p.type as string | undefined
        if (kind === "task_started" || kind === "turn_started") {
          currentTurn = turnSpans.length
          turnSpans.push({
            index: currentTurn,
            startLine: lineNo,
            endLine: lineNo,
            turnId: typeof p.turn_id === "string" ? p.turn_id : undefined
          })
        } else if (kind === "task_complete" || kind === "turn_complete" || kind === "turn_aborted") {
          if (currentTurn !== null) turnSpans[currentTurn]!.endLine = lineNo
        } else if (kind === "token_count") {
          const info = p.info as
            | { last_token_usage?: Record<string, number>; total_token_usage?: Record<string, number> }
            | undefined
          const usage = readUsage(info?.last_token_usage ?? info?.total_token_usage)
          if (usage) requests.push({ line: lineNo, usage, model })
        } else if (kind === "thread_settings_applied") {
          events.push({ kind: "custom", timestamp: ts, detail: "thread settings applied" })
        }
        break
      }
      case "turn_context": {
        const m = typeof p.model === "string" ? p.model : null
        if (m && currentTurn !== null) {
          modelPerTurn.set(currentTurn, m)
          if (m !== model) {
            model = m
            events.push({ kind: "model_change", timestamp: ts, detail: m })
          }
        }
        if (currentTurn !== null) {
          const t = turnSpans[currentTurn]!
          if (typeof p.effort === "string") t.effort = p.effort
          if (typeof p.model === "string") t.model = p.model
        }
        break
      }
      case "response_item": {
        if (p.type === "additional_tools" && Array.isArray(p.tools)) {
          for (const tool of p.tools as Array<{ name?: unknown } | null>) {
            if (typeof tool?.name === "string") advertisedTools.add(tool.name)
          }
          break
        }
        const item = toItem(p, lineNo, ts)
        if (!item) break
        items.push(item)
        if (item.kind === "user" && item.text) collectContext(item.text, contextFiles, skills)
        if (item.kind === "developer" && item.text) collectSkillCatalog(item.text, skills)
        break
      }
      case "compacted": {
        const message = typeof p.message === "string" ? p.message.trim() : ""
        const replacement = Array.isArray(p.replacement_history)
          ? (p.replacement_history as Array<Record<string, unknown>>).flatMap(
              (entry) => toItem(entry, lineNo, ts) ?? []
            )
          : []
        const last = requests[requests.length - 1]?.usage
        compactions.push({
          line: lineNo,
          timestamp: ts,
          summary: message || "compaction (summary encrypted by the provider)",
          tokensBefore: last ? last.input + last.cacheRead : 0,
          // rollouts without a replacement history only record the summary
          items:
            replacement.length > 0 ? replacement : [{ line: lineNo, timestamp: ts, kind: "compaction", text: message }]
        })
        break
      }
      // world_state (and anything else) is intentionally ignored
      default:
        break
    }
  }

  // ---- derive turns (items within each task_started span) ----
  const turns: Turn[] = []
  const toolNames = new Set<string>(advertisedTools)
  for (const item of items) {
    if (item.kind === "tool_call" && item.toolName) toolNames.add(item.toolName)
  }

  const turnOfItem = (line: number): number => {
    let idx = -1
    for (const t of turnSpans) {
      if (line >= t.startLine && line <= t.endLine) idx = t.index
    }
    // fallback: nearest preceding task_started
    if (idx === -1) {
      for (const t of turnSpans) {
        if (line >= t.startLine) idx = t.index
      }
    }
    return idx
  }

  const itemToMessage = (item: Item): NormalizedMessage => {
    const blocks: NormalizedMessage["blocks"] = []
    if (item.kind === "tool_call") {
      blocks.push({
        kind: "tool_use",
        toolName: item.toolName,
        toolCallId: item.toolCallId,
        input: item.input
      })
    } else if (item.kind === "tool_output") {
      blocks.push({
        kind: "tool_result",
        toolCallId: item.toolCallId,
        text: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
        isError: item.isError
      })
    } else if (item.kind === "compaction") {
      /* carried by `summary` */
    } else if (item.kind === "reasoning") {
      blocks.push({ kind: "thinking", text: item.summary || item.text || "" })
    } else {
      blocks.push({ kind: "text", text: item.text ?? "" })
    }
    return {
      role: ROLE_OF[item.kind],
      ...(item.kind === "compaction" ? { summary: item.text || "compaction" } : {}),
      ...(item.kind === "agent" ? { customType: "agent_message" } : {}),
      timestamp: item.timestamp,
      blocks,
      toolCallId: item.toolCallId,
      toolName: item.toolName,
      isError: item.isError,
      entryIndex: item.line
    }
  }

  // group items per turn (for transcript)
  const perTurn: Item[][] = []
  for (const item of items) {
    const idx = turnOfItem(item.line)
    if (idx === -1) continue
    while (perTurn.length <= idx) perTurn.push([])
    perTurn[idx]!.push(item)
  }

  for (let ti = 0; ti < perTurn.length; ti++) {
    const group = perTurn[ti] ?? []
    const span = turnSpans[ti]
    const userItems = group.filter((g) => g.kind === "user")
    // pick the real prompt: last user message that isn't an AGENTS.md/skill injection
    const realPrompt = [...userItems].reverse().find((g) => !isInjected(g.text)) ?? userItems[userItems.length - 1]
    const userMessage = realPrompt ? itemToMessage(realPrompt) : null
    const turn: Turn = {
      index: ti,
      timestamp: userMessage?.timestamp ?? (span ? isoToEpoch(undefined, st.mtime.getTime()) : 0),
      userMessage,
      assistantCalls: [],
      toolResults: [],
      events: [],
      usage: zeroUsage(),
      model: span?.model ?? modelPerTurn.get(ti) ?? null,
      thinkingLevel: span?.effort ?? null,
      entryStart: span?.startLine ?? 0,
      entryEnd: span?.endLine ?? 0
    }
    for (const item of group) {
      if (item.kind === "tool_output") turn.toolResults.push(itemToMessage(item))
    }
    // AGENTS.md loaded this turn → surface as event
    for (const item of group) {
      if (item.kind === "user" && item.text?.startsWith("# AGENTS.md instructions")) {
        turn.events.push({ kind: "custom", timestamp: item.timestamp, detail: "AGENTS.md loaded (inline in session)" })
      }
      if (item.kind === "developer" && item.text?.startsWith("<permissions instructions>")) {
        turn.events.push({
          kind: "custom",
          timestamp: item.timestamp,
          detail: "permissions instructions loaded (inline)"
        })
      }
    }
    turns.push(turn)
  }
  for (const c of compactions) {
    const event: SessionEventView = {
      kind: "compaction",
      timestamp: c.timestamp,
      detail: "compaction",
      summary: c.summary,
      tokensBefore: c.tokensBefore,
      entryIndex: c.line
    }
    const turn = turns[Math.max(0, turnOfItem(c.line))]
    if (turn) turn.events.push(event)
    else events.push(event)
  }

  // ---- assistantCalls + context points (one per token_count) ----
  const assistantCalls: NormalizedMessage[] = []
  const contextPoints: ContextPoint[] = []
  const allItemsByLine = items // already in file order
  // history the request saw: everything before it, or what the latest compaction
  // replaced that with plus everything since
  const itemsBefore = (line: number): Item[] => {
    const compaction = compactions.findLast((c) => c.line < line)
    if (!compaction) return allItemsByLine.filter((it) => it.line < line)
    return [...compaction.items, ...allItemsByLine.filter((it) => it.line > compaction.line && it.line < line)]
  }
  const isOutput = (it: Item): boolean => it.kind === "reasoning" || it.kind === "assistant" || it.kind === "tool_call"

  let requestIndex = 0
  let prevRequestLine = 0
  for (const req of requests) {
    // first output item (reasoning, assistant or tool call) after the previous request,
    // within this request's span — never the next request's output
    const firstOutput = allItemsByLine.find((it) => it.line > prevRequestLine && it.line <= req.line && isOutput(it))
    if (!firstOutput) {
      prevRequestLine = req.line
      continue
    }
    const before = itemsBefore(firstOutput.line)
    const contextMessages = before.map(itemToMessage)
    const contextTokens = req.usage.input + req.usage.cacheRead
    const turnIndex = Math.max(0, turnOfItem(req.line))
    const usage: UsageTotals = {
      ...req.usage,
      total: req.usage.input + req.usage.output + req.usage.cacheRead + req.usage.cacheWrite
    }
    const modelStr = req.model ?? modelPerTurn.get(turnIndex) ?? null

    // the request's output messages (assistant text, reasoning, tool calls between firstOutput and req.line)
    const outItems = allItemsByLine.filter((it) => it.line >= firstOutput.line && it.line <= req.line && isOutput(it))
    const outBlocks: NormalizedMessage["blocks"] = []
    for (const o of outItems) {
      if (o.kind === "reasoning") outBlocks.push({ kind: "thinking", text: o.summary || o.text || "" })
      else if (o.kind === "tool_call") {
        outBlocks.push({ kind: "tool_use", toolName: o.toolName, toolCallId: o.toolCallId, input: o.input })
      } else outBlocks.push({ kind: "text", text: o.text ?? "" })
    }
    const call: NormalizedMessage = {
      role: "assistant",
      timestamp: firstOutput.timestamp,
      blocks: outBlocks,
      usage,
      model: modelStr ?? undefined,
      entryIndex: firstOutput.line
    }
    assistantCalls.push(call)
    if (turns[turnIndex]) {
      turns[turnIndex]!.assistantCalls.push(call)
      turns[turnIndex]!.usage.input += usage.input
      turns[turnIndex]!.usage.output += usage.output
      turns[turnIndex]!.usage.cacheRead += usage.cacheRead
      turns[turnIndex]!.usage.cacheWrite += usage.cacheWrite
      turns[turnIndex]!.usage.total += usage.total
    }

    contextPoints.push({
      requestIndex: requestIndex++,
      turnIndex,
      timestamp: firstOutput.timestamp,
      model: modelStr,
      thinkingLevel: turns[turnIndex]?.thinkingLevel ?? null,
      usage,
      contextTokens,
      systemPrompt,
      contextMessages
    })
    prevRequestLine = req.line
  }

  // ---- meta ----
  const project = basePath.split("/").filter(Boolean).pop() ?? "unknown"
  const meta: SessionMeta = {
    tool: "codex",
    id,
    path,
    cwd: basePath,
    project,
    startedAt,
    updatedAt: st.mtime.toISOString(),
    sizeBytes: st.size,
    name: project,
    model: (modelPerTurn.size > 0 ? [...modelPerTurn.values()][modelPerTurn.size - 1] : model) ?? undefined,
    thinkingLevel: [...turns].reverse().find((turn) => turn.thinkingLevel)?.thinkingLevel ?? undefined,
    messageCount: items.length,
    userMessages: items.filter((i) => i.kind === "user").length,
    assistantMessages: items.filter((i) => i.kind === "assistant").length,
    toolResults: items.filter((i) => i.kind === "tool_output").length,
    tokens: {
      input: assistantCalls.reduce((s, c) => s + (c.usage?.input ?? 0), 0),
      output: assistantCalls.reduce((s, c) => s + (c.usage?.output ?? 0), 0),
      cacheRead: assistantCalls.reduce((s, c) => s + (c.usage?.cacheRead ?? 0), 0),
      cacheWrite: assistantCalls.reduce((s, c) => s + (c.usage?.cacheWrite ?? 0), 0)
    },
    compactionCount: compactions.length,
    customTypes: compactions.length ? [{ type: "compaction", count: compactions.length }] : []
  }

  const notes = [
    systemPrompt
      ? "system prompt stored inline (session_meta.base_instructions) — exact"
      : "system prompt not persisted in session_meta.base_instructions",
    "AGENTS.md, skills & permissions embedded as developer/user messages — exact",
    `model provider: ${modelProvider || "unknown"}${git.branch ? ` · branch ${git.branch}` : ""}`
  ]
  if (git.repo) notes.push(`repo: ${git.repo}`)
  const contextInfo: SessionContextInfo = {
    systemPrompt,
    systemPromptSource: systemPrompt ? "stored" : "unavailable",
    contextFiles,
    skills,
    tools: [...toolNames].sort(),
    reconstructed: false,
    notes
  }

  return {
    meta,
    turns,
    events: [...events, ...turns.flatMap((t) => t.events)],
    assistantCalls,
    contextInfo,
    contextPoints,
    name: project,
    raw: { items, requests }
  } satisfies AgentSession
}

const ROLE_OF: Record<ItemKind, NormalizedMessage["role"]> = {
  developer: "developer",
  user: "user",
  assistant: "assistant",
  reasoning: "assistant",
  tool_call: "assistant",
  tool_output: "toolResult",
  compaction: "compactionSummary",
  agent: "custom"
}

/** AGENTS.md and loaded skills arrive as user-role messages. */
function collectContext(text: string, contextFiles: ContextFile[], skills: CodexParse["skills"]): void {
  const agents = text.match(/^# AGENTS\.md instructions(?: for (.+))?$/m)
  if (agents) {
    const path = agents[1] ?? "AGENTS.md"
    const content = text
      .slice(text.indexOf("\n") + 1)
      .replace(/^\s*<INSTRUCTIONS>\n?/, "")
      .replace(/\n?<\/INSTRUCTIONS>\s*$/, "")
      .trim()
    contextFiles.push({ path, content, global: path.startsWith(codexHome()) })
  }
  for (const m of text.matchAll(/<skill>\s*<name>([^<]+)<\/name>(?:[\s\S]*?<path>([^<]+)<\/path>)?/g)) {
    const name = m[1]!.trim()
    if (!skills.some((s) => s.name === name)) skills.push({ name, description: "", filePath: m[2]?.trim() ?? "" })
  }
}

/** `<skills_instructions>` developer message: `- name: description (file: path)` lines. */
function collectSkillCatalog(text: string, skills: CodexParse["skills"]): void {
  const block = text.match(
    /<skills_instructions>[\s\S]*?^### Available skills\n([\s\S]*?)(?=^###|<\/skills_instructions>)/m
  )?.[1]
  if (!block) return
  for (const m of block.matchAll(/^- ([\w.:-]+): (.*?)(?: \([\w ]+: ([^)]+)\))?$/gm)) {
    const name = m[1]!
    if (!skills.some((s) => s.name === name)) skills.push({ name, description: m[2]!, filePath: m[3] ?? "" })
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}
