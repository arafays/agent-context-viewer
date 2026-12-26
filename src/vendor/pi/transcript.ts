/**
 * Vendored from @earendil-works/pi-ai (pi 1.12.0) `packages/ai/src/utils/transcript.ts` (MIT):
 * `getCurrentTools`, `getCurrentSystemMessage`, `getCurrentSystemPrompt`, plus
 * `contentText`/`getSystemMessageText` from `utils/text.ts`.
 *
 * Pi (0.87+) stores the system prompt it sends as `system` messages in the session;
 * replaying them in order yields the exact current prompt and tools.
 * See NOTE.md in this directory.
 */
import type { AgentMessage } from "./types.ts"

function contentText(content: AgentMessage["content"]): string {
  if (typeof content === "string") return content
  return (content ?? []).flatMap((block) => (block.type === "text" ? [String(block.text ?? "")] : [])).join("\n")
}

/** Resolve the tools available after applying every transcript delta in order. */
export function getCurrentTools(messages: readonly AgentMessage[]): string[] {
  const tools = new Set<string>()
  for (const message of messages) {
    if (message.role !== "system") continue
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name)
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name)
  }
  return [...tools]
}

/**
 * Render the current system prompt text after replaying every system message: later
 * `content` is appended to the base prompt, `sections` are patched by name.
 */
export function getCurrentSystemPrompt(messages: readonly AgentMessage[]): string {
  const content: string[] = []
  const sections = new Map<string, string>()
  for (const message of messages) {
    if (message.role !== "system") continue
    const text = contentText(message.content)
    if (text.length > 0) content.push(text)
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name)
      else sections.set(name, value)
    }
  }
  return [content.join("\n\n"), ...sections.values()].filter((part) => part.length > 0).join("\n\n")
}
