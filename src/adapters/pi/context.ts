/**
 * Context reconstruction for Pi sessions.
 * Pi 0.87+ stores the system prompt and tool set it sent, so those are replayed
 * from the session. Older sessions get a prompt rebuilt with the vendored builder
 * from today's files.
 */

import type { ContextFile } from "../../vendor/pi/context-files.ts"
import { loadProjectContextFiles } from "../../vendor/pi/context-files.ts"
import { convertToLlm } from "../../vendor/pi/messages.ts"
import { buildSessionContext } from "../../vendor/pi/session-context.ts"
import { buildSystemPrompt, VENDORED_PI_VERSION } from "../../vendor/pi/system-prompt.ts"
import { TOOL_PROMPT_SNIPPETS } from "../../vendor/pi/tool-snippets.ts"
import { getCurrentSystemPrompt, getCurrentTools } from "../../vendor/pi/transcript.ts"
import type { AgentMessage, SessionEntry } from "../../vendor/pi/types.ts"
import type {
  ContextPoint,
  NormalizedMessage,
  SessionContextInfo,
  Turn,
  UsageTotals,
  ContextFile as ViewContextFile
} from "../types.ts"
import { collectExtensionToolBits, describeScannedPackages, loadMcpToolSnippets } from "./extension-prompt.ts"
import { getAgentDir, messageBlocks } from "./index.ts"
import { loadPiSkills, loadPromptSources } from "./resources.ts"

const DEFAULT_TOOLS = ["read", "bash", "edit", "write"]

/**
 * Tools active in a session: defaults + any tool names observed in tool calls.
 *
 * pi stores assistant tool calls as `toolCall` content blocks (never `tool_use`)
 * and records the name on each `toolResult` message, so both are observed —
 * `tool_use` is kept as a fallback for foreign/hand-edited session files.
 */
export function sessionTools(entries: SessionEntry[]): string[] {
  const seen = new Set<string>(DEFAULT_TOOLS)
  for (const entry of entries) {
    if (entry.type !== "message") continue
    const message = entry.message
    if (message.role === "assistant") {
      const content = message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as { type?: string; name?: string }
          if ((b.type === "toolCall" || b.type === "tool_use") && typeof b.name === "string") seen.add(b.name)
        }
      }
    } else if (message.role === "toolResult") {
      const name = message.toolName
      if (typeof name === "string") seen.add(name)
    }
  }
  return Array.from(seen)
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

/** The prompt, tools, context files and skills Pi recorded in the session, or null for sessions before 0.87. */
function storedContextInfo(entries: SessionEntry[]): SessionContextInfo | null {
  const messages = buildSessionContext(entries).messages
  const systemPrompt = getCurrentSystemPrompt(messages)
  if (!systemPrompt) return null
  const agentDir = getAgentDir()
  const contextFiles: ViewContextFile[] = []
  for (const m of systemPrompt.matchAll(
    /<project_instructions path="([^"]*)">\n([\s\S]*?)\n<\/project_instructions>/g
  )) {
    contextFiles.push({ path: m[1]!, content: m[2]!, global: m[1]!.startsWith(agentDir) })
  }
  const skills: SessionContextInfo["skills"] = []
  for (const m of systemPrompt.matchAll(
    /<skill>\s*<name>([\s\S]*?)<\/name>\s*<description>([\s\S]*?)<\/description>\s*<location>([\s\S]*?)<\/location>/g
  )) {
    skills.push({ name: unescapeXml(m[1]!), description: unescapeXml(m[2]!), filePath: unescapeXml(m[3]!) })
  }
  const updates = messages.filter((m) => m.role === "system").length - 1
  const notes = ["system prompt: exact — replayed from the system messages pi stored in this session"]
  if (updates > 0) notes.push(`the prompt or tools changed ${updates}× during the session; this is the latest state`)
  return {
    systemPrompt,
    systemPromptSource: "stored",
    contextFiles,
    skills,
    tools: getCurrentTools(messages),
    reconstructed: false,
    notes
  }
}

/**
 * System prompt + context files + skills for a Pi session: what Pi stored when it
 * did, otherwise a reconstruction.
 *
 * Mirrors what `agent-session` feeds `buildSystemPrompt`: per-tool snippet map +
 * per-tool guideline map (never a flattened guideline list), SYSTEM.md as
 * `customPrompt`, APPEND_SYSTEM.md as `appendSystemPrompt`, the full skill set,
 * and extension-tool contributions discovered from installed pi packages.
 */
export function buildSessionContextInfo(
  entries: SessionEntry[],
  cwd: string,
  options?: { tools?: string[]; appendSystemPrompt?: string }
): SessionContextInfo {
  const stored = storedContextInfo(entries)
  if (stored) return stored
  const agentDir = getAgentDir()
  const tools = options?.tools ?? sessionTools(entries)

  const extensions = collectExtensionToolBits(agentDir, cwd)
  const mcpSnippets = loadMcpToolSnippets(agentDir)
  const toolSnippets: Record<string, string> = {}
  const toolGuidelines: Record<string, string[]> = {}
  const uncoveredTools: string[] = []
  const mcpSnippetTools: string[] = []
  for (const name of tools) {
    const builtin = TOOL_PROMPT_SNIPPETS[name]
    const snippet = builtin?.snippet ?? extensions.toolSnippets[name] ?? mcpSnippets[name]
    const guidelines = builtin?.guidelines ?? extensions.toolGuidelines[name]
    if (snippet) toolSnippets[name] = snippet
    if (guidelines?.length) toolGuidelines[name] = guidelines
    if (!snippet) uncoveredTools.push(name)
    else if (!builtin && !(name in extensions.toolSnippets)) mcpSnippetTools.push(name)
  }

  const contextFiles = loadProjectContextFiles({ cwd, agentDir })
  const { skills, roots } = loadPiSkills(cwd, agentDir)
  const promptSources = loadPromptSources(cwd, agentDir)
  const appendSystemPrompt = options?.appendSystemPrompt ?? promptSources.appendSystemPrompt

  const systemPrompt = buildSystemPrompt({
    cwd,
    selectedTools: tools,
    toolSnippets,
    toolGuidelines,
    promptGuidelines: [],
    customPrompt: promptSources.customPrompt,
    appendSystemPrompt,
    contextFiles,
    skills
  })

  const viewFiles: ViewContextFile[] = contextFiles.map((f: ContextFile, i) => ({
    path: f.path,
    content: f.content,
    global: i === 0 && f.path.startsWith(agentDir)
  }))

  const notes: string[] = [
    `this session predates stored system prompts — rebuilt with pi ${VENDORED_PI_VERSION}'s prompt builder and today's files`
  ]
  for (const file of promptSources.files) notes.push(`prompt source: ${file}`)
  notes.push(`${skills.length} skills loaded (${roots.length} sources)`)
  if (uncoveredTools.length > 0) {
    notes.push(
      `no prompt snippet found for: ${uncoveredTools.join(", ")} — pi omits tools that have none; snippets built at runtime or by since-removed packages can't be verified here`
    )
  }
  if (tools.length > DEFAULT_TOOLS.length) notes.push(`${tools.length} tools active (${tools.join(", ")})`)
  if (mcpSnippetTools.length > 0) {
    notes.push(
      `mcp tool snippets rebuilt from mcp-cache.json (last time pi queried the server): ${mcpSnippetTools.join(", ")}`
    )
  }
  if (Object.keys(extensions.toolSnippets).length > 0) {
    notes.push(`extension tools scanned: ${describeScannedPackages(extensions, agentDir)}`)
  }
  // pi activates every registered extension tool, but a tool that was never
  // called is unobservable from the session file — disclose the gap instead of
  // pretending the reconstructed <tools>/rules sections include them.
  const uncalledExtensionTools = [
    ...new Set([...Object.keys(extensions.toolSnippets), ...Object.keys(extensions.toolGuidelines)])
  ]
    .filter((name) => !tools.includes(name))
    .sort()
  if (uncalledExtensionTools.length > 0) {
    notes.push(
      `pi also activates these extension tools, never called in this session (their snippets/rules omitted): ${uncalledExtensionTools.join(", ")}`
    )
  }

  return {
    systemPrompt,
    systemPromptSource: "reconstructed",
    contextFiles: viewFiles,
    skills: skills.map((s) => ({ name: s.name, description: s.description, filePath: s.filePath })),
    tools,
    reconstructed: true,
    notes
  }
}

/** Real turn index for an entry: the turn whose entryStart..entryEnd range contains it. */
function turnIndexOf(turns: Turn[], entryIndex: number): number | null {
  for (const t of turns) {
    if (t.entryStart <= entryIndex && entryIndex <= t.entryEnd) return t.index
  }
  return null
}

/** A stored system message: base text, section patches, and tool changes. */
function systemMessageBlocks(m: AgentMessage): NormalizedMessage["blocks"] {
  const parts = messageBlocks(m).map((b) => b.text ?? "")
  for (const [name, value] of Object.entries(m.sections ?? {})) parts.push(value ?? `[section removed: ${name}]`)
  const names = (tools?: Array<{ name: string }>): string => (tools ?? []).map((t) => t.name).join(", ")
  if (m.toolsAdded?.length) parts.push(`[tools added: ${names(m.toolsAdded)}]`)
  if (m.toolsRemoved?.length) parts.push(`[tools removed: ${names(m.toolsRemoved)}]`)
  return [{ kind: "text", text: parts.filter(Boolean).join("\n\n") }]
}

/** Per-request context points: token curve + reconstructed context messages. */
export function buildContextPoints(
  entries: SessionEntry[],
  assistantCalls: NormalizedMessage[],
  turns: Turn[]
): ContextPoint[] {
  const points: ContextPoint[] = []
  let requestIndex = 0
  for (const call of assistantCalls) {
    // "before context" for this request = the session state just before the
    // assistant call (its parent entry), NOT including the response itself.
    // entryIndex counts the header line, so the call itself is entries[entryIndex - 1]
    const target = entries[call.entryIndex - 1]
    if (!target) continue
    const ctx = buildSessionContext(entries, target.parentId)
    const messages = ctx.messages
    const usage: UsageTotals = call.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    const contextMessages = messages.map((m: AgentMessage) => ({
      role:
        m.role === "assistant"
          ? ("assistant" as const)
          : m.role === "compactionSummary"
            ? ("compactionSummary" as const)
            : m.role === "branchSummary"
              ? ("branchSummary" as const)
              : m.role === "custom"
                ? ("custom" as const)
                : m.role === "toolResult"
                  ? ("toolResult" as const)
                  : m.role === "system"
                    ? ("developer" as const)
                    : ("user" as const),
      timestamp: typeof m.timestamp === "number" ? m.timestamp : 0,
      blocks: m.role === "system" ? systemMessageBlocks(m) : messageBlocks(m),
      summary: typeof m.summary === "string" ? m.summary : undefined,
      tokensBefore: typeof m.tokensBefore === "number" ? m.tokensBefore : undefined,
      entryIndex: call.entryIndex,
      ...(m.customType ? { customType: m.customType as string } : {})
    }))
    // system prompt is rebuilt once per session (see buildSessionContextInfo)
    points.push({
      requestIndex,
      turnIndex: turnIndexOf(turns, call.entryIndex) ?? requestIndex,
      timestamp: call.timestamp,
      model: call.model ?? null,
      thinkingLevel: ctx.thinkingLevel ?? null,
      usage,
      contextTokens: usage.input + usage.cacheRead + usage.cacheWrite,
      contextMessages
    })
    requestIndex++
  }
  return points
}

/** Render the exact LLM-format context text for a context point (for diff view). */
export function contextMessagesToLlm(messages: AgentMessage[]): string {
  return convertToLlm(messages)
    .map((m) => {
      const text = (m.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")
      return `<${m.role}>\n${text}\n</${m.role}>`
    })
    .join("\n\n")
}
