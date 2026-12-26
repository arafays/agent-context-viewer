/** Pi and Claude Code format checks on synthetic sessions, so they run without either agent installed. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "acv-fixtures-"))
process.env.PI_CODING_AGENT_DIR = join(root, "pi")
process.env.CLAUDE_CONFIG_DIR = join(root, "claude")
process.env.XDG_CACHE_HOME = join(root, "cache")
const jsonl = (rows: object[]): string => rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
const at = "2026-12-01T00:00:00.000Z"

try {
  const { buildRequestSteps } = await import("../src/engine/context-diff.ts")

  // ---- Pi: stored system prompt, section patches, compaction checkpoint ----
  const pi = await import("../src/adapters/pi/index.ts")
  const piDir = join(root, "pi", "sessions", "--my-app--")
  mkdirSync(piDir, { recursive: true })
  const piPath = join(piDir, "one.jsonl")
  const usage = (input: number) => ({ input, output: 5, cacheRead: 10, cacheWrite: 3, totalTokens: input + 18 })
  const entry = (id: string, parentId: string | null, rest: object) => ({ id, parentId, timestamp: at, ...rest })
  const message = (id: string, parentId: string | null, m: object) => entry(id, parentId, { type: "message", message: { timestamp: 1, ...m } })
  writeFileSync(
    piPath,
    jsonl([
      { type: "session", version: 3, id: "pi-one", timestamp: at, cwd: "/my-app" },
      entry("m0", null, { type: "model_change", provider: "p", modelId: "m" }),
      entry("n0", "m0", { type: "session_info", name: "Named" }),
      message("s1", "n0", {
        role: "system",
        content: "",
        sections: {
          preamble: "You are pi.",
          rules: "<rules>\nold\n</rules>",
          project_context: '<project_context>\n<project_instructions path="/my-app/AGENTS.md">\nBe kind.\n</project_instructions>\n</project_context>'
        },
        toolsAdded: [{ name: "read" }, { name: "write" }]
      }),
      message("u1", "s1", { role: "user", content: "hello" }),
      message("a1", "u1", { role: "assistant", provider: "p", model: "m", thinkingLevel: "high", usage: usage(100), content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "x" } }] }),
      message("r1", "a1", { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "file" }] }),
      message("s2", "r1", { role: "system", content: "", sections: { rules: null }, toolsRemoved: [{ name: "write" }] }),
      message("a2", "s2", { role: "assistant", provider: "p", model: "m", usage: usage(200), content: [{ type: "text", text: "done" }] })
    ])
  )
  const piMeta = pi.discoverSessions().find((m) => m.id === "pi-one")
  assert.equal(piMeta?.name, "Named")
  assert.equal(piMeta?.project, "/my-app")
  const piSession = pi.loadSession(piPath)
  assert.equal(piSession.contextInfo.systemPromptSource, "stored")
  assert.ok(piSession.contextInfo.systemPrompt?.startsWith("You are pi.\n\n<project_context>"), "removed section is gone")
  assert.deepEqual(piSession.contextInfo.tools, ["read"])
  assert.deepEqual(piSession.contextInfo.contextFiles.map((f) => [f.path, f.content]), [["/my-app/AGENTS.md", "Be kind."]])
  assert.equal(piSession.turns.length, 1, "entries before the first prompt do not make a turn")
  assert.equal(piSession.turns[0]?.thinkingLevel, "high")
  assert.deepEqual(piSession.contextPoints.map((p) => p.contextMessages.map((m) => m.role)), [
    ["developer", "user"],
    ["developer", "user", "assistant", "toolResult", "developer"]
  ])
  assert.equal(piSession.contextPoints[0]?.contextTokens, 113)

  // ---- Claude Code: compaction, repeated usage, synthetic replies, subagents ----
  const claude = await import("../src/adapters/claude/index.ts")
  const claudeDir = join(root, "claude", "projects", "-my-app")
  mkdirSync(join(claudeDir, "main", "subagents"), { recursive: true })
  const base = { sessionId: "main", cwd: "/my-app", timestamp: at }
  const reply = (uuid: string, id: string, block: object, input: number, extra: object = {}) => ({
    ...base, ...extra, type: "assistant", uuid, message: { role: "assistant", id, model: "claude-opus-5-6", content: [block], usage: { input_tokens: input, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
  })
  const user = (uuid: string, content: unknown, extra: object = {}) => ({ ...base, ...extra, type: "user", uuid, message: { role: "user", content } })
  const mainPath = join(claudeDir, "main.jsonl")
  writeFileSync(
    mainPath,
    jsonl([
      { type: "mode", mode: "normal", sessionId: "main" },
      user("u1", "first prompt"),
      { ...base, type: "attachment", uuid: "at1", attachment: { type: "date" }, rendered: [{ content: "Today is a day" }], renderedRole: "system" },
      reply("a1", "msg1", { type: "text", text: "looking" }, 100, { effort: "high" }),
      reply("a2", "msg1", { type: "tool_use", id: "t1", name: "Read", input: {} }, 100),
      user("r1", [{ type: "tool_result", tool_use_id: "t1", content: "file" }]),
      { ...base, type: "system", subtype: "compact_boundary", uuid: "c1", compactMetadata: { trigger: "auto", preTokens: 900, preservedMessages: { uuids: ["r1"] } } },
      user("cs", "Summary text", { isCompactSummary: true }),
      reply("a3", "msg2", { type: "text", text: "after" }, 40),
      { ...reply("a4", "x", { type: "text", text: "API error" }, 0), message: { role: "assistant", id: "x", model: "<synthetic>", content: [{ type: "text", text: "API error" }], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "ai-title", aiTitle: "Auto", sessionId: "main" },
      { type: "custom-title", customTitle: "Mine", sessionId: "main" }
    ])
  )
  const agentPath = join(claudeDir, "main", "subagents", "agent-1.jsonl")
  writeFileSync(agentPath, jsonl([user("su", "sub prompt", { isSidechain: true }), reply("sa", "sm", { type: "text", text: "sub reply" }, 10, { isSidechain: true })]))
  writeFileSync(agentPath.replace(".jsonl", ".meta.json"), JSON.stringify({ agentType: "Explore", description: "Look around" }))
  writeFileSync(join(claudeDir, "main", "subagents", "journal.jsonl"), "{}\n")
  const metas = claude.discoverSessions()
  assert.deepEqual(metas.map((m) => m.id).sort(), ["agent-1", "main"])
  const main = metas.find((m) => m.id === "main")
  assert.equal(main?.name, "Mine")
  assert.equal(main?.tokens.input, 140, "usage repeated on each block counts once")
  assert.equal(main?.assistantMessages, 2)
  assert.equal(main?.userMessages, 1, "the compaction summary is not a prompt")
  assert.equal(metas.find((m) => m.id === "agent-1")?.name, "↳ Explore: Look around")
  assert.equal(claude.loadSession(agentPath).assistantCalls.length, 1)
  const cs = claude.loadSession(mainPath)
  assert.equal(cs.meta.tokens.input, 140)
  assert.equal(cs.turns.length, 1)
  assert.deepEqual(cs.contextPoints.map((p) => p.contextMessages.map((m) => m.role)), [
    ["user", "custom"],
    ["compactionSummary", "toolResult"]
  ])
  const event = cs.turns[0]?.events.find((e) => e.kind === "compaction")
  assert.equal(event?.summary, "Summary text")
  assert.equal(event?.tokensBefore, 900)
  const steps = buildRequestSteps(cs.contextPoints, [{ entryIndex: Number(event?.entryIndex ?? -1), tokensBefore: 900, summary: "", readFiles: [], modifiedFiles: [] }])
  assert.ok(steps[1]?.compaction)
  assert.deepEqual(steps[1]?.added.map((m) => m.role), ["compactionSummary", "toolResult"])

  // ---- cached session data is owner-only and cannot leave the cache dir ----
  const fs = await import("../src/engine/private-fs.ts")
  const cache = fs.ensureCacheRoot()
  assert.equal(statSync(cache).mode & 0o777, 0o700)
  fs.writePrivateFile(join(cache, "x"), "secret")
  assert.equal(statSync(join(cache, "x")).mode & 0o777, 0o600)
  assert.equal(fs.safeSegment("..", "misc"), "misc")
  assert.equal(fs.safeSegment("../../etc", "misc"), ".._.._etc")
  console.log("Pi, Claude Code and cache fixture checks passed")
} finally {
  rmSync(root, { recursive: true, force: true })
}
