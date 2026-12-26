import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discoverSessions, loadSession } from "../src/adapters/codex/index.ts"

const root = mkdtempSync(join(tmpdir(), "acv-codex-"))
const previous = process.env.CODEX_HOME
try {
  mkdirSync(join(root, "sessions"))
  const path = join(root, "sessions", "rollout-fixture.jsonl")
  const events = [
    { type: "session_meta", payload: { id: "fixture", cwd: "/fixture/project", base_instructions: { text: "Recorded prompt" } } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "one" } },
    { type: "turn_context", payload: { model: "fixture-model", effort: "high" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(1000) }] } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "call-one", output: "done" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "reply" }] } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } } } },
    { type: "event_msg", payload: { type: "task_complete" } }
  ]
  writeFileSync(path, events.map((event) => JSON.stringify({ timestamp: "2026-10-15T00:00:00Z", ...event }).replaceAll('\":', '\": ')).join("\n") + "\n")
  process.env.CODEX_HOME = root
  const meta = discoverSessions()[0]
  assert.ok(meta)
  assert.equal(meta.model, "fixture-model")
  assert.equal(meta.thinkingLevel, "high")
  assert.equal(meta.userMessages, 1)
  assert.equal(meta.assistantMessages, 1)
  assert.equal(meta.toolResults, 1)
  const session = loadSession(path)
  assert.equal(session.contextInfo.systemPromptSource, "stored")
  assert.equal(session.contextInfo.systemPrompt, "Recorded prompt")
  assert.equal(session.meta.thinkingLevel, "high")
  assert.equal(session.contextPoints[0]?.contextTokens, 100)
  assert.equal(session.meta.tokens.input, 60)
  assert.equal(session.meta.tokens.cacheRead, 40)

  // compressed rollout with a compaction, a tool-call-only request, and current item types
  const item = (payload: object) => ({ type: "response_item", payload })
  const text = (role: string, value: string) => item({ type: "message", role, content: [{ type: "input_text", text: value }] })
  const tokens = (input: number, cached: number) => ({
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 5 }, total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 5 } } }
  })
  const modern = [
    { type: "session_meta", payload: { id: "modern", cwd: "/fixture/project", base_instructions: { text: "Prompt" } } },
    { type: "session_meta", payload: { id: "parent", cwd: "/elsewhere" } },
    { type: "event_msg", payload: { type: "turn_started", turn_id: "one" } },
    text("developer", "<skills_instructions>\n## Skills\n### Available skills\n- demo: A demo skill (file: /skills/demo/SKILL.md)\n### How to use skills\n- Discovery: x\n</skills_instructions>"),
    text("user", "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nBe kind.\n</INSTRUCTIONS>"),
    text("user", "<environment_context>\n<cwd>/fixture/project</cwd>\n</environment_context>"),
    text("user", "real prompt"),
    item({ type: "reasoning", summary: [{ type: "summary_text", text: "Thinking it over" }] }),
    item({ type: "function_call", name: "shell", call_id: "c1", arguments: "{}" }),
    tokens(1000, 0),
    item({ type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "array output" }] }),
    { type: "compacted", payload: { message: "Summary of work", replacement_history: [{ type: "message", role: "user", content: [{ type: "input_text", text: "kept prompt" }] }, { type: "compaction", encrypted_content: "zzz" }] } },
    item({ type: "message", role: "assistant", content: [{ type: "output_text", text: "after" }] }),
    tokens(200, 50),
    { type: "event_msg", payload: { type: "turn_complete" } }
  ]
  mkdirSync(join(root, "archived_sessions"))
  const compressed = join(root, "archived_sessions", "rollout-modern.jsonl.zst")
  // padding makes the file larger than the partial header read
  const padding = Array.from({ length: 4000 }, () => ({ type: "world_state", payload: { r: crypto.randomUUID() } }))
  writeFileSync(compressed, Bun.zstdCompressSync([...modern, ...padding].map((e) => JSON.stringify({ timestamp: "2026-10-16T00:00:00Z", ...e })).join("\n")))
  const listed = discoverSessions().find((m) => m.id === "modern")
  assert.ok(listed, "compressed archived rollout is discovered")
  assert.equal(listed.compactionCount, 1)
  assert.equal(listed.tokens.input, 150)
  const m = loadSession(compressed)
  assert.equal(m.meta.id, "modern")
  assert.equal(m.meta.cwd, "/fixture/project")
  assert.equal(m.contextPoints.length, 2, "tool-call-only request is kept")
  assert.deepEqual(m.assistantCalls[0]?.blocks.map((b) => b.kind), ["thinking", "tool_use"])
  assert.equal(m.assistantCalls[0]?.blocks[0]?.text, "Thinking it over")
  assert.deepEqual(m.contextPoints[1]?.contextMessages.map((x) => x.role), ["user", "compactionSummary"])
  assert.equal(m.turns[0]?.userMessage?.blocks[0]?.text, "real prompt")
  assert.equal(m.turns[0]?.toolResults[0]?.blocks[0]?.text, "array output")
  assert.equal(m.contextInfo.contextFiles[0]?.content, "Be kind.")
  assert.deepEqual(m.contextInfo.skills, [{ name: "demo", description: "A demo skill", filePath: "/skills/demo/SKILL.md" }])
  const compaction = m.turns[0]?.events.find((e) => e.kind === "compaction")
  assert.equal(compaction?.summary, "Summary of work")
  assert.equal(compaction?.tokensBefore, 1000)
  console.log("Codex fixture checks passed")
} finally {
  if (previous === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = previous
  rmSync(root, { recursive: true, force: true })
}
