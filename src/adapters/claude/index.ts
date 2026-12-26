/**
 * Claude Code adapter — reads sessions from ~/.claude/projects/<slug>/*.jsonl.
 *
 * Per-request data is exact (stored inline):
 *   - assistant.message.usage → input/cache_read/cache_creation/output tokens
 *   - assistant.message.model/provider
 *   - user messages (content string or blocks; tool results are user messages
 *     with tool_result blocks)
 *   - mode entries → plan/code mode changes, ai-title → session name
 *
 * Compaction: a `system`/`compact_boundary` record, then re-injected context,
 * then the summary (`isCompactSummary` user record), after which the messages
 * named in `compactMetadata.preservedMessages` stay in context.
 *
 * Subagents write their own files (`<session>/subagents/…/agent-*.jsonl`) whose
 * records are all `isSidechain` and carry the parent's sessionId; each is listed
 * as a session of its own, identified by its file name.
 *
 * Prompt context (see ./context.ts): newer sessions record the EXACT system
 * prompt in `prompt_snapshot` attachments (text blocks + cliPrefix + tool
 * list), plus exact `instructions` (CLAUDE.md/AGENTS.md contents),
 * `skill_listing`, and `agent_listing_delta` attachments. Older sessions have
 * none of these — the proprietary base prompt is then NOT reconstructed;
 * only recoverable context (context-file hierarchy, skills/agents/commands on
 * disk) is composed, each section labeled with its source in `notes`.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, sep } from "node:path"
import { isFresh as cacheIsFresh, type MetaCache, metaCacheKey } from "../../engine/meta-cache.ts"
import { SearchFileBuilder } from "../../engine/transcript-lines.ts"
import type {
  AgentSession,
  ContentBlockView,
  ContextPoint,
  NormalizedMessage,
  SessionContextInfo,
  SessionEventView,
  SessionMeta,
  Turn,
  UsageTotals
} from "../types.ts"
import {
  buildClaudeContextInfo,
  captureAttachment,
  emptyEvidence,
  normalizeSnapshots,
  type SessionEvidence,
  snapshotPromptAt
} from "./context.ts"

const SCAN_BYTES = 64 * 1024
const zeroUsage = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 })

/** Claude Code config dir: CLAUDE_CONFIG_DIR → ~/.claude. */
export function getConfigDir(): string {
  const env = process.env.CLAUDE_CONFIG_DIR
  return env ? env : join(homedir(), ".claude")
}

export function getProjectsDir(): string {
  return join(getConfigDir(), "projects")
}

type RawLine = {
  type?: string
  sessionId?: string
  cwd?: string
  timestamp?: string
  isMeta?: boolean
  isSidechain?: boolean
  /** nested call recorded for display only; never part of a model request */
  isVirtual?: boolean
  isCompactSummary?: boolean
  message?: {
    role?: string
    content?: unknown
    usage?: Record<string, number>
    model?: string
    provider?: string
    stop_reason?: string
    id?: string
  }
  mode?: string
  permissionMode?: string
  aiTitle?: string
  customTitle?: string
  effort?: string
  uuid?: string
  parentUuid?: string
  userType?: string
  [k: string]: unknown
}

function parseLine(line: string): RawLine | null {
  try {
    const o = JSON.parse(line) as RawLine
    if (o && typeof o === "object") return o
  } catch {
    /* tolerate malformed lines */
  }
  return null
}

function isSubagentFile(path: string): boolean {
  return path.includes(`${sep}subagents${sep}`)
}

/** Subagent label from the `agent-*.meta.json` written next to its transcript. */
function subagentName(path: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8")) as Record<string, unknown>
    const label = [meta.agentType, meta.description].filter((v) => typeof v === "string" && v.trim()).join(": ")
    return label ? `↳ ${label}` : undefined
  } catch {
    return undefined
  }
}

/** Records that belong to this file's own conversation (in a subagent file, the sidechain is that conversation). */
function isOwnRecord(o: RawLine, subagent: boolean): boolean {
  return !o.isVirtual && (subagent || !o.isSidechain)
}

/** Placeholder replies Claude Code writes itself (API errors, interruptions) — no request behind them. */
function isSyntheticReply(o: RawLine): boolean {
  return o.message?.model === "<synthetic>"
}

/** One API response is written as one record per content block, all sharing the message id. */
function requestKey(o: RawLine, lineNo: number): string {
  if (o.message?.id) return o.message.id
  const u = o.message?.usage
  return u
    ? `${num(u.input_tokens)}|${num(u.cache_read_input_tokens)}|${num(u.cache_creation_input_tokens)}|${num(u.output_tokens)}`
    : `n/a|${lineNo}`
}

function readHeaderLines(path: string): string[] {
  try {
    const fd = openSync(path, "r")
    try {
      const buf = Buffer.alloc(SCAN_BYTES)
      const n = readSync(fd, buf, 0, SCAN_BYTES, 0)
      const text = buf.subarray(0, n).toString("utf8")
      const lines = text.split("\n").slice(0, 40)
      return lines.filter((l) => l.trim().length > 0)
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}

function headerInfo(path: string): { id: string; cwd: string; timestamp: string } {
  let id = basename(path).replace(/\.jsonl$/, "")
  let cwd = ""
  let timestamp = ""
  for (const line of readHeaderLines(path)) {
    const o = parseLine(line)
    if (!o) continue
    if (typeof o.cwd === "string" && o.cwd) cwd = o.cwd
    if (typeof o.timestamp === "string" && o.timestamp && !timestamp) timestamp = o.timestamp
    if (id && cwd && timestamp) break
  }
  return { id, cwd, timestamp }
}

function readAll(path: string): string {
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
    return buf.toString("utf8")
  } finally {
    closeSync(fd)
  }
}

function walkSessionFiles(dir: string, out: string[]): void {
  let entries: import("node:fs").Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) walkSessionFiles(full, out)
    // workflow runs keep a progress journal next to their agents' transcripts
    else if (e.isFile() && e.name.endsWith(".jsonl") && e.name !== "journal.jsonl") out.push(full)
  }
}

/** Discovery: header parse + cheap full-pass counters (no message tree). */
export function discoverSessions(cache?: MetaCache): SessionMeta[] {
  const dir = getProjectsDir()
  if (!existsSync(dir)) return []
  const files: string[] = []
  walkSessionFiles(dir, files)
  const metas: SessionMeta[] = []
  for (const path of files) {
    try {
      const st = statSync(path)
      const subagent = isSubagentFile(path)
      const { id, cwd, timestamp } = headerInfo(path)
      const ts = timestamp || st.mtime.toISOString()
      const project = cwd.split("/").filter(Boolean).pop() ?? "unknown"
      // Cache hit: reuse the parsed meta (counters + searchText) without a
      // full read + line-parse of the file.
      if (cache) {
        const key = metaCacheKey({ tool: "claude", project, id })
        const entry = cache.read(key)
        if (entry && cacheIsFresh(entry, st.size, st.mtimeMs)) {
          metas.push({ ...entry.meta!, path, updatedAt: st.mtime.toISOString(), sizeBytes: st.size })
          continue
        }
      }

      let messageCount = 0
      let user = 0
      let assistant = 0
      let toolResults = 0
      let compactionCount = 0
      let lastModel: string | undefined
      let title: string | undefined
      let customTitle: string | undefined
      let effort: string | undefined
      let turn = 0
      let lastAssistantKey: string | null = null
      const tokens = zeroUsage()
      const text = readAll(path)
      const metaBase: SessionMeta = {
        tool: "claude",
        id,
        path,
        cwd,
        project,
        startedAt: ts,
        updatedAt: st.mtime.toISOString(),
        sizeBytes: st.size,
        thinkingLevel: undefined,
        messageCount: 0,
        userMessages: 0,
        assistantMessages: 0,
        toolResults: 0,
        tokens,
        compactionCount: 0,
        customTypes: [],
        model: undefined,
        name: undefined
      }
      const searchBuilder = SearchFileBuilder.start(metaBase)
      text.split("\n").forEach((line, lineNo) => {
        const o = parseLine(line)
        if (!o) return
        if (o.type === "assistant" && isOwnRecord(o, subagent)) {
          if (isSyntheticReply(o)) return
          const u = o.message?.usage
          if (typeof o.effort === "string") effort = o.effort
          // every record of a response repeats its usage: count it once
          const key = requestKey(o, lineNo)
          const isNewRequest = key !== lastAssistantKey
          if (isNewRequest) assistant++
          lastAssistantKey = key
          messageCount++
          if (typeof o.message?.model === "string") lastModel = o.message.model
          if (u && isNewRequest) {
            tokens.input += num(u.input_tokens)
            tokens.output += num(u.output_tokens)
            tokens.cacheRead += num(u.cache_read_input_tokens)
            tokens.cacheWrite += num(u.cache_creation_input_tokens)
          }
          // assistant text (content may be a string or blocks; a single
          // assistant entry is one LLM message → one search unit)
          const content = o.message?.content
          const emitTurn = Math.max(0, turn - 1)
          if (typeof content === "string" && content.trim()) {
            searchBuilder.emit(emitTurn, "assistant", content)
          } else if (Array.isArray(content)) {
            const parts: string[] = []
            for (const b of content as CBlock[]) {
              if (b.type === "text" && b.text) parts.push(b.text)
              else if (b.type === "thinking" && (b.thinking || b.text)) parts.push(b.thinking || b.text || "")
              else if (b.type === "tool_use")
                parts.push(`tool call: ${b.name ?? "tool"} ${JSON.stringify(b.input ?? "")}`)
            }
            const joined = parts.join("\n").trim()
            if (joined) searchBuilder.emit(emitTurn, "assistant", joined)
          }
        } else if (o.type === "ai-title" && typeof o.aiTitle === "string" && o.aiTitle.trim() && !title) {
          title = o.aiTitle.trim()
        } else if (o.type === "custom-title" && typeof o.customTitle === "string") {
          customTitle = o.customTitle.trim()
        } else if (o.type === "user" && o.isCompactSummary) {
          const summary = textOf(o.message?.content)
          if (summary) searchBuilder.emit(Math.max(0, turn - 1), "compaction summary", summary)
        } else if (o.type === "user" && !o.isMeta && isOwnRecord(o, subagent)) {
          const content = o.message?.content
          if (Array.isArray(content) && content.some((b) => (b as { type?: string }).type === "tool_result")) {
            toolResults++
            messageCount++
            // tool result text → searchable
            const parts: string[] = []
            for (const b of content as CBlock[]) {
              if (b.type === "text" && b.text) parts.push(b.text)
              else if (b.type === "tool_result") {
                const inner = Array.isArray(b.content)
                  ? (b.content as Array<{ type?: string; text?: string }>).map((x) => x.text ?? "").join("\n")
                  : typeof b.content === "string"
                    ? b.content
                    : ""
                if (inner) parts.push(inner)
              }
            }
            const joined = parts.join("\n").trim()
            if (joined) searchBuilder.emit(Math.max(0, turn - 1), "tool result", joined)
          } else {
            user++
            messageCount++
            if (typeof content === "string" && content.trim()) {
              searchBuilder.emit(turn, "user", content)
            } else if (Array.isArray(content)) {
              const parts: string[] = []
              for (const b of content as CBlock[]) {
                if (b.type === "text" && b.text) parts.push(b.text)
              }
              const joined = parts.join("\n").trim()
              if (joined) searchBuilder.emit(turn, "user", joined)
            }
            turn++
          }
        } else if (isCompactionEntry(o)) {
          compactionCount++
        }
      })
      tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite
      const searchText = searchBuilder.toString()
      const meta: SessionMeta = {
        tool: "claude",
        id,
        path,
        cwd,
        project,
        startedAt: ts,
        updatedAt: st.mtime.toISOString(),
        sizeBytes: st.size,
        thinkingLevel: effort,
        messageCount,
        userMessages: user,
        assistantMessages: assistant,
        toolResults,
        tokens,
        compactionCount,
        customTypes: compactionCount ? [{ type: "compaction", count: compactionCount }] : [],
        model: lastModel,
        name: customTitle || title || (subagent ? subagentName(path) : undefined) || project,
        ...(searchText ? { searchText } : {})
      }
      if (cache) {
        cache.write(metaCacheKey({ tool: "claude", project, id }), {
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

// ---------------------------------------------------------------------------
// full load
// ---------------------------------------------------------------------------

type CBlock = {
  type?: string
  text?: string
  thinking?: string
  name?: string
  id?: string
  input?: unknown
  content?: unknown
  is_error?: boolean
}

function blockView(b: CBlock): ContentBlockView | null {
  switch (b.type) {
    case "text":
      return { kind: "text", text: typeof b.text === "string" ? b.text : "" }
    case "thinking":
      return {
        kind: "thinking",
        text: typeof b.thinking === "string" ? b.thinking : typeof b.text === "string" ? b.text : ""
      }
    case "redacted_thinking":
      // The raw payload is a redacted cipher blob under `data`; surface a visible
      // placeholder so the transcript shows that thinking was redacted.
      return { kind: "thinking", text: "[thinking redacted]" }
    case "tool_use":
      return {
        kind: "tool_use",
        toolName: typeof b.name === "string" ? b.name : "tool",
        toolCallId: typeof b.id === "string" ? b.id : undefined,
        input: b.input
      }
    case "tool_result": {
      const inner = Array.isArray(b.content)
        ? (b.content as Array<{ type?: string; text?: string }>)
            .map((x) => (typeof x.text === "string" ? x.text : ""))
            .join("\n")
        : typeof b.content === "string"
          ? b.content
          : ""
      return {
        kind: "tool_result",
        toolCallId:
          typeof (b as { tool_use_id?: string }).tool_use_id === "string"
            ? (b as { tool_use_id?: string }).tool_use_id
            : typeof b.id === "string"
              ? b.id
              : undefined,
        text: inner,
        isError: b.is_error === true
      }
    }
    case "image":
      return { kind: "image", text: "[image]" }
    default:
      return { kind: "unknown" }
  }
}

/** Claude persists compaction as a system entry with subtype compact_boundary
 *  (older versions: subtype compaction/summarization, or a top-level type compaction/summary). */
function isCompactionEntry(o: RawLine): boolean {
  const subtype = typeof o.subtype === "string" ? o.subtype : ""
  if (subtype === "compact_boundary") return true
  if (subtype === "compaction" || subtype === "summarization") return true
  if (o.type === "compaction" || o.type === "summary") return true
  return false
}

function compactionSummaryOf(o: RawLine): string | null {
  if (!isCompactionEntry(o)) return null
  if (typeof o.summary === "string" && o.summary.trim()) return o.summary.trim()
  const content = o.message?.content
  if (typeof content === "string" && content.trim()) return content.trim().slice(0, 500)
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const b of content as CBlock[]) {
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) parts.push(b.text)
    }
    const joined = parts.join("\n").trim()
    if (joined) return joined.slice(0, 500)
  }
  return "compaction"
}

function textOf(content: unknown): string {
  return contentToBlocks(content)
    .map((b) => (b.kind === "text" ? (b.text ?? "") : ""))
    .join("\n")
    .trim()
}

/** Exact text Claude Code sent for an attachment (`rendered`), when it reached the model at all. */
function renderedAttachment(o: RawLine): string {
  const rendered = Array.isArray(o.rendered)
    ? o.rendered
    : (o.attachment as { rendered?: unknown } | undefined)?.rendered
  if (!Array.isArray(rendered)) return ""
  return rendered
    .map((r) => textOf((r as { content?: unknown } | null)?.content))
    .filter(Boolean)
    .join("\n")
}

function contentToBlocks(content: unknown): ContentBlockView[] {
  if (typeof content === "string") {
    const trimmed = content.trim()
    if (!trimmed) return []
    return [{ kind: "text", text: content }]
  }
  if (Array.isArray(content)) {
    const blocks: ContentBlockView[] = []
    for (const b of content as CBlock[]) {
      const v = blockView(b)
      if (v) blocks.push(v)
    }
    return blocks
  }
  return []
}

function isCommandWrapper(content: unknown): string | null {
  const s = typeof content === "string" ? content : ""
  const m = s.match(/<command-name>\s*([^<]+)\s*<\/command-name>/)
  return m ? m[1]!.trim() : null
}

export function loadSession(path: string): AgentSession {
  const st = statSync(path)
  const text = readAll(path)
  const lines = text.split("\n")

  const events: SessionEventView[] = []
  const turns: Turn[] = []
  const assistantCalls: NormalizedMessage[] = []
  const evidence: SessionEvidence = emptyEvidence()
  const subagent = isSubagentFile(path)
  let name: string | undefined
  let customTitle: string | undefined
  let currentMode = "code"
  let cwd = ""
  // the file name, not the records' sessionId: subagents and forks carry their parent's
  const sessionId = basename(path).replace(/\.jsonl$/, "")
  let gitBranch = ""
  let startedAt = st.mtime.toISOString()
  let currentModel: string | null = null
  let currentTurn: Turn | null = null
  let currentThinking: string | null = null
  /** raw assistant entries awaiting usage-grouping (Claude emits one entry per block) */
  const rawAssistants: Array<{ o: RawLine; lineNo: number; ts: number; turn: Turn; effort: string | null }> = []
  /** compactions in file order — a request sees only what survived the last one before it */
  const compactions: Array<{ line: number; preserved: string[]; event: SessionEventView; summary: string }> = []
  /** sent to the model but not a prompt, reply or tool result (attachments, summaries, meta messages) */
  const contextOnly: NormalizedMessage[] = []
  const lineOfUuid = new Map<string, number>()

  const ensureTurn = (ts: number): Turn => {
    if (!currentTurn) {
      const t: Turn = {
        index: turns.length,
        timestamp: ts,
        userMessage: null,
        assistantCalls: [],
        toolResults: [],
        events: [],
        usage: zeroUsage(),
        model: currentModel,
        thinkingLevel: currentThinking,
        entryStart: 0,
        entryEnd: 0
      }
      currentTurn = t
      turns.push(t)
      return t
    }
    return currentTurn
  }

  const normMessage = (
    o: RawLine,
    role: NormalizedMessage["role"],
    entryIndex: number,
    extra?: Partial<NormalizedMessage>
  ): NormalizedMessage => {
    const ts = isoToEpoch(o.timestamp, st.mtime.getTime())
    const blocks = contentToBlocks(o.message?.content)
    const u = o.message?.usage
    const usage: UsageTotals | undefined = u
      ? {
          input: num(u.input_tokens),
          output: num(u.output_tokens),
          cacheRead: num(u.cache_read_input_tokens),
          cacheWrite: num(u.cache_creation_input_tokens),
          total:
            num(u.input_tokens) +
            num(u.output_tokens) +
            num(u.cache_read_input_tokens) +
            num(u.cache_creation_input_tokens)
        }
      : undefined
    const model = typeof o.message?.model === "string" ? o.message.model : undefined
    const provider = typeof o.message?.provider === "string" ? o.message.provider : undefined
    return {
      role,
      timestamp: ts,
      blocks,
      usage,
      model: provider && model ? `${provider}/${model}` : model,
      provider,
      stopReason: o.message?.stop_reason,
      entryIndex,
      ...extra
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const o = parseLine(lines[i] ?? "")
    if (!o) continue
    const lineNo = i + 1
    const ts = isoToEpoch(o.timestamp, st.mtime.getTime())
    if (o.uuid) lineOfUuid.set(o.uuid, lineNo)

    switch (o.type) {
      case "mode": {
        const mode = typeof o.mode === "string" ? o.mode : ""
        if (mode && mode !== currentMode) {
          currentMode = mode
          const turn = ensureTurn(ts)
          turn.events.push({ kind: "custom", timestamp: ts, detail: `mode → ${mode}` })
        }
        break
      }
      case "permission-mode":
        break
      case "ai-title":
        if (typeof o.aiTitle === "string" && o.aiTitle.trim()) name = o.aiTitle.trim()
        break
      case "custom-title":
        if (typeof o.customTitle === "string") customTitle = o.customTitle.trim()
        break
      case "user": {
        if (!isOwnRecord(o, subagent)) break
        if (o.isCompactSummary) {
          const summary = textOf(o.message?.content)
          const compaction = compactions[compactions.length - 1]
          if (compaction && summary) {
            compaction.summary = summary
            compaction.event.summary = summary
          }
          contextOnly.push(
            normMessage(o, "compactionSummary", lineNo, { blocks: [], summary: summary || "compaction" })
          )
          break
        }
        if (o.isMeta) {
          contextOnly.push(normMessage(o, "custom", lineNo, { customType: "meta" }))
          break
        }
        const content = o.message?.content
        const isToolResult = Array.isArray(content) && content.some((b) => (b as CBlock).type === "tool_result")
        const turn = ensureTurn(ts)
        if (isToolResult) {
          const norm = normMessage(o, "toolResult", lineNo)
          turn.toolResults.push(norm)
          turn.entryEnd = lineNo
        } else {
          const cmd = isCommandWrapper(content)
          const norm = normMessage(o, "user", lineNo, cmd ? { customType: `command:${cmd}` } : undefined)
          if (cmd) {
            // replace raw <command-name>… XML with a compact ⌘ line
            const s2 = typeof content === "string" ? content : ""
            const args = (s2.match(/<command-args>([\s\S]*?)<\/command-args>/) ?? [])[1]?.trim() ?? ""
            norm.blocks = [{ kind: "text", text: `⌘ ${cmd}${args ? " " + args : ""}` }]
          }
          // records written before the first prompt (mode, attachments) belong to its turn
          const lead = currentTurn as Turn | null
          const events: SessionEventView[] =
            lead && !lead.userMessage && lead.assistantCalls.length === 0 ? lead.events : []
          if (lead && lead.events === events) turns.pop()
          currentTurn = {
            index: turns.length,
            timestamp: ts,
            userMessage: norm,
            assistantCalls: [],
            toolResults: [],
            events,
            usage: zeroUsage(),
            model: currentModel,
            thinkingLevel: currentThinking,
            entryStart: lineNo,
            entryEnd: lineNo
          }
          turns.push(currentTurn)
          if (cmd) {
            currentTurn.events.push({ kind: "custom", timestamp: ts, detail: `command: ${cmd}` })
          }
        }
        break
      }
      case "assistant": {
        if (!isOwnRecord(o, subagent)) break
        const turn = ensureTurn(ts)
        if (isSyntheticReply(o)) {
          const note = textOf(o.message?.content)
          if (note) turn.events.push({ kind: "custom", timestamp: ts, detail: `no request: ${note.slice(0, 200)}` })
          break
        }
        if (typeof o.effort === "string") {
          currentThinking = o.effort
          turn.thinkingLevel = o.effort
        }
        if (typeof o.message?.model === "string") currentModel = o.message.model
        rawAssistants.push({ o, lineNo, ts, turn, effort: currentThinking })
        turn.entryEnd = lineNo
        break
      }
      case "attachment": {
        const turn = ensureTurn(ts)
        const att =
          typeof o.attachment === "object" && o.attachment !== null
            ? (o.attachment as Record<string, unknown>)
            : undefined
        const attType = typeof att?.type === "string" ? att.type : "attachment"
        turn.events.push({ kind: "custom", timestamp: ts, detail: `attachment: ${attType}` })
        captureAttachment(evidence, att, lineNo)
        const rendered = renderedAttachment(o)
        if (rendered) {
          contextOnly.push({
            role: "custom",
            timestamp: ts,
            blocks: [{ kind: "text", text: rendered }],
            customType: `attachment:${attType}`,
            entryIndex: lineNo
          })
        }
        break
      }
      case "system":
      case "compaction":
      case "summary": {
        const summary = compactionSummaryOf(o)
        if (summary !== null) {
          const info = o.compactMetadata as
            | { trigger?: unknown; preTokens?: unknown; preservedMessages?: { uuids?: unknown } }
            | undefined
          const uuids = info?.preservedMessages?.uuids
          const trigger = typeof info?.trigger === "string" ? ` (${info.trigger})` : ""
          const event: SessionEventView = {
            kind: "compaction",
            timestamp: ts,
            detail: `compaction${trigger}`,
            summary,
            tokensBefore: num(info?.preTokens),
            entryIndex: lineNo
          }
          compactions.push({
            line: lineNo,
            preserved: Array.isArray(uuids) ? uuids.filter((u): u is string => typeof u === "string") : [],
            event,
            summary
          })
          // older records carry the summary themselves instead of in a later user record
          if (o.subtype !== "compact_boundary") {
            contextOnly.push(normMessage(o, "compactionSummary", lineNo, { blocks: [], summary }))
          }
          const turn = ensureTurn(ts)
          turn.events.push(event)
          turn.entryEnd = lineNo
        }
        break
      }
      case "queue-operation":
      case "file-history-snapshot":
      case "file-history-delta":
      case "last-prompt":
      default:
        break
    }
  }
  if (currentTurn) currentTurn.entryEnd = lines.length

  // ---- group the records of one API response into one LLM request ----
  interface AssistantGroup {
    firstLine: number
    lines: number[]
    effort: string | null
    ts: number
    blocks: ContentBlockView[]
    usage: UsageTotals
    model: string | undefined
    provider: string | undefined
    stopReason: string | undefined
    turn: Turn
  }
  const groups: AssistantGroup[] = []
  {
    let cur: AssistantGroup | null = null
    let curKey = ""
    const flush = () => {
      if (cur) {
        groups.push(cur)
        cur = null
      }
    }
    for (const ra of rawAssistants) {
      const o = ra.o
      const u = o.message?.usage
      const key = requestKey(o, ra.lineNo)
      const blocks = contentToBlocks(o.message?.content)
      const turn = ra.turn
      if (cur && curKey === key) {
        cur.blocks.push(...blocks)
        cur.lines.push(ra.lineNo)
        cur.stopReason = o.message?.stop_reason ?? cur.stopReason
        continue
      }
      flush()
      cur = {
        firstLine: ra.lineNo,
        lines: [ra.lineNo],
        effort: ra.effort,
        ts: ra.ts,
        blocks,
        usage: u
          ? {
              input: num(u.input_tokens),
              output: num(u.output_tokens),
              cacheRead: num(u.cache_read_input_tokens),
              cacheWrite: num(u.cache_creation_input_tokens),
              total: 0
            }
          : zeroUsage(),
        model: typeof o.message?.model === "string" ? o.message.model : undefined,
        provider: typeof o.message?.provider === "string" ? o.message.provider : undefined,
        stopReason: o.message?.stop_reason,
        turn
      }
      curKey = key
    }
    flush()
  }

  /** record line → the request it was merged into */
  const callOfLine = new Map<number, NormalizedMessage>()
  const effortOf = new Map<NormalizedMessage, string | null>()
  for (const g of groups) {
    g.usage.total = g.usage.input + g.usage.output + g.usage.cacheRead + g.usage.cacheWrite
    const model = g.provider && g.model ? `${g.provider}/${g.model}` : g.model
    const norm: NormalizedMessage = {
      role: "assistant",
      timestamp: g.ts,
      blocks: g.blocks,
      usage: g.usage,
      model,
      provider: g.provider,
      stopReason: g.stopReason,
      entryIndex: g.firstLine
    }
    g.turn.assistantCalls.push(norm)
    g.turn.usage.input += g.usage.input
    g.turn.usage.output += g.usage.output
    g.turn.usage.cacheRead += g.usage.cacheRead
    g.turn.usage.cacheWrite += g.usage.cacheWrite
    g.turn.usage.total += g.usage.total
    if (!g.turn.model && model) g.turn.model = model
    assistantCalls.push(norm)
    effortOf.set(norm, g.effort)
    for (const line of g.lines) callOfLine.set(line, norm)
  }

  // pull cwd/sessionId/git from any line that carries them
  let firstTs = ""
  for (const line of lines) {
    const o = parseLine(line)
    if (o?.cwd) cwd = o.cwd
    if (typeof o?.gitBranch === "string") gitBranch = o.gitBranch
    if (!firstTs && typeof o?.timestamp === "string" && o.timestamp) firstTs = o.timestamp
    if (o?.type === "user" && o.timestamp) {
      startedAt = o.timestamp
      break
    }
  }
  // align with discovery (first timestamp in the file) when no user message exists
  if (startedAt === st.mtime.toISOString() && firstTs) startedAt = firstTs

  // ---- context points: one per assistant call, before = prior messages ----
  const snapshots = normalizeSnapshots(evidence.promptSnapshots)
  const contextPoints: ContextPoint[] = []
  const ordered: Array<{ line: number; msg: NormalizedMessage }> = []
  const pushOrdered = (m: NormalizedMessage) => ordered.push({ line: m.entryIndex, msg: m })
  for (const turn of turns) {
    if (turn.userMessage) pushOrdered(turn.userMessage)
    for (const t of turn.toolResults) pushOrdered(t)
    for (const a of turn.assistantCalls) pushOrdered(a)
  }
  const messageCount = ordered.length
  for (const m of contextOnly) pushOrdered(m)
  // stable sort by line (preserve within-turn order)
  ordered.sort((a, b) => a.line - b.line || 0)
  const messageAtLine = new Map(ordered.map((x) => [x.line, x.msg]))

  /** What a request at `line` was sent: everything before it, or what survived the last compaction plus everything since. */
  const contextBefore = (line: number): NormalizedMessage[] => {
    const compaction = compactions.findLast((c) => c.line < line)
    if (!compaction) return ordered.filter((x) => x.line < line).map((x) => x.msg)
    const since = ordered.filter((x) => x.line >= compaction.line && x.line < line).map((x) => x.msg)
    const kept = new Set<NormalizedMessage>()
    for (const uuid of compaction.preserved) {
      const at = lineOfUuid.get(uuid)
      const msg = at === undefined ? undefined : (callOfLine.get(at) ?? messageAtLine.get(at))
      if (msg && msg.entryIndex < compaction.line) kept.add(msg)
    }
    // preserved messages follow the summary
    const summaryAt = since.findIndex((m) => m.role === "compactionSummary")
    return [...since.slice(0, summaryAt + 1), ...kept, ...since.slice(summaryAt + 1)]
  }

  for (let k = 0; k < assistantCalls.length; k++) {
    const call = assistantCalls[k]!
    const turnIndex = turns.findIndex((t) => t.assistantCalls.includes(call))
    const usage: UsageTotals = call.usage ?? zeroUsage()
    // full context sent to the model = fresh input + cache reads + cache writes
    // (Claude's input_tokens excludes cache_creation_input_tokens)
    contextPoints.push({
      requestIndex: k,
      turnIndex: Math.max(0, turnIndex),
      timestamp: call.timestamp,
      model: call.model ?? null,
      thinkingLevel: effortOf.get(call) ?? null,
      usage,
      contextTokens: usage.input + usage.cacheRead + usage.cacheWrite,
      systemPrompt: snapshotPromptAt(snapshots, call.entryIndex),
      contextMessages: contextBefore(call.entryIndex)
    })
  }

  // prompt context (exact prompt_snapshot/instructions/skill/agent attachments
  // when present, otherwise composed from disk) — see ./context.ts
  const project = cwd.split("/").filter(Boolean).pop() ?? "unknown"
  const displayName = customTitle || name || (subagent ? subagentName(path) : undefined) || project
  const meta: SessionMeta = {
    tool: "claude",
    id: sessionId,
    path,
    cwd,
    project,
    startedAt,
    updatedAt: st.mtime.toISOString(),
    sizeBytes: st.size,
    name: displayName,
    model: currentModel ?? undefined,
    thinkingLevel: currentThinking ?? undefined,
    messageCount,
    userMessages: ordered.filter((x) => x.msg.role === "user").length,
    assistantMessages: assistantCalls.length,
    toolResults: ordered.filter((x) => x.msg.role === "toolResult").length,
    tokens: {
      input: assistantCalls.reduce((s, c) => s + (c.usage?.input ?? 0), 0),
      output: assistantCalls.reduce((s, c) => s + (c.usage?.output ?? 0), 0),
      cacheRead: assistantCalls.reduce((s, c) => s + (c.usage?.cacheRead ?? 0), 0),
      cacheWrite: assistantCalls.reduce((s, c) => s + (c.usage?.cacheWrite ?? 0), 0)
    },
    compactionCount: compactions.length,
    customTypes: compactions.length ? [{ type: "compaction", count: compactions.length }] : []
  }

  const observedTools = [
    ...new Set(
      assistantCalls.flatMap((c) => c.blocks.filter((b) => b.kind === "tool_use").map((b) => b.toolName ?? ""))
    )
  ]
    .filter(Boolean)
    .sort()

  const contextInfo: SessionContextInfo = buildClaudeContextInfo({
    cwd,
    configDir: getConfigDir(),
    evidence,
    observedTools,
    gitBranch
  })

  return {
    meta,
    turns,
    events: [...events, ...turns.flatMap((t) => t.events)],
    assistantCalls,
    contextInfo,
    contextPoints,
    name: displayName,
    raw: { contextFiles: contextInfo.contextFiles }
  } satisfies AgentSession
}

function isoToEpoch(ts: string | undefined, fallback: number): number {
  if (!ts) return fallback
  const t = Date.parse(ts)
  return Number.isNaN(t) ? fallback : t
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}
