import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  countSessionEntries,
  extractResult,
  extractSessionUsage,
  forkEntries,
  seedSession,
} from "../src/shared/sessions.ts"

const assistant = (text: string, stopReason = "stop", errorMessage?: string) => ({
  type: "message",
  id: Math.random().toString(),
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason,
    errorMessage,
  },
})

describe("sessions", () => {
  it("seeds lineage and excludes the triggering user turn from forks", async () => {
    const entries = [
      { type: "message", id: "a", message: { role: "user", content: "old" } },
      assistant("answer"),
      { type: "message", id: "b", message: { role: "user", content: "spawn" } },
      assistant("tool"),
    ]
    expect(forkEntries(entries)).toEqual(entries.slice(0, 2))
    const dir = await mkdtemp(join(tmpdir(), "suba-session-"))
    const path = join(dir, "session.jsonl")
    await seedSession(path, "/work", "/parent.jsonl", forkEntries(entries))
    expect(await countSessionEntries(path)).toBe(3)
    expect(JSON.parse((await readFile(path, "utf8")).split("\n")[0]).parentSession).toBe(
      "/parent.jsonl",
    )
  })
  it("extracts only appended results and provider errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "suba-result-"))
    const path = join(dir, "session.jsonl")
    await seedSession(path, "/work", undefined, [assistant("old"), assistant("new")])
    expect(await extractResult(path, 2)).toEqual({ text: "new" })
    await seedSession(path, "/work", undefined, [assistant("", "error", "overloaded")])
    expect(await extractResult(path)).toEqual({ error: "overloaded" })
  })

  it("aggregates session usage after afterEntry across models, entry types, and resumes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "suba-usage-"))
    const path = join(dir, "session.jsonl")
    const makeUsage = (input: number, output: number, costTotal: number) => ({
      input,
      output,
      cacheRead: 10,
      cacheWrite: 5,
      totalTokens: input + output + 15,
      cost: {
        input: costTotal / 2,
        output: costTotal / 2,
        cacheRead: 0,
        cacheWrite: 0,
        total: costTotal,
      },
    })
    try {
      await seedSession(path, "/work", "/parent.jsonl", [
        { type: "model_change", id: "m0", provider: "anthropic", modelId: "claude-opus-5-5" },
        {
          type: "message",
          id: "a0",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            usage: makeUsage(999, 999, 9.99),
            content: [{ type: "text", text: "parent turn" }],
          },
        },
        {
          type: "compaction",
          id: "c1",
          usage: makeUsage(100, 20, 0.02),
        },
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            usage: makeUsage(200, 50, 0.04),
            content: [{ type: "text", text: "child turn 1" }],
          },
        },
        {
          type: "usage",
          id: "u1",
          kind: "subagent",
          provider: "openai",
          model: "gpt-6.2-astra",
          usage: makeUsage(300, 80, 0.06),
        },
        {
          type: "message",
          id: "t1",
          message: {
            role: "toolResult",
            usage: makeUsage(50, 10, 0.01),
          },
        },
        {
          type: "message",
          id: "err0",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "error",
            content: [],
          },
        },
      ])

      // Skip header (0), model_change (1), and parent assistant turn (2).
      const first = await extractSessionUsage(path, 3)
      expect(first.nextEntry).toBe(8)
      expect(first.records).toEqual([
        {
          provider: "tools",
          model: "summaries",
          usage: {
            input: 150,
            output: 30,
            cacheRead: 20,
            cacheWrite: 10,
            totalTokens: 210,
            cost: {
              input: expect.closeTo(0.015, 12),
              output: expect.closeTo(0.015, 12),
              cacheRead: 0,
              cacheWrite: 0,
              total: expect.closeTo(0.03, 12),
            },
          },
        },
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: makeUsage(200, 50, 0.04),
        },
        {
          provider: "openai",
          model: "gpt-6.2-astra",
          usage: makeUsage(300, 80, 0.06),
        },
      ])

      // Re-reading from nextEntry yields nothing.
      expect(await extractSessionUsage(path, first.nextEntry)).toEqual({
        records: [],
        nextEntry: 8,
      })

      // Trailing partial line is deferred until completed; non-trailing corrupt line is skipped.
      await appendFile(path, '{"type":"message","message":{"role":"assistant"', "utf8")
      const partial = await extractSessionUsage(path, first.nextEntry)
      expect(partial).toEqual({ records: [], nextEntry: 8 })

      await appendFile(
        path,
        `\n${JSON.stringify({
          type: "message",
          id: "a2",
          message: {
            role: "assistant",
            usage: makeUsage(40, 10, 0.02),
            content: [{ type: "text", text: "resumed turn" }],
          },
        })}\n`,
        "utf8",
      )
      const resumed = await extractSessionUsage(path, partial.nextEntry)
      expect(resumed.nextEntry).toBe(10)
      expect(resumed.records).toEqual([
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: makeUsage(40, 10, 0.02),
        },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("preserves explicit zero billed cost, Pi 1.8 token splits, totalFromProvider, and routed responseModel", async () => {
    const dir = await mkdtemp(join(tmpdir(), "suba-usage-pi18-"))
    const path = join(dir, "session.jsonl")
    try {
      await seedSession(path, "/work", undefined, [
        {
          type: "message",
          id: "r1",
          message: {
            role: "assistant",
            provider: "openrouter",
            model: "openrouter/auto",
            responseModel: "anthropic/claude-sonnet-4",
            usage: {
              input: 100,
              output: 50,
              cacheRead: 20,
              cacheWrite: 30,
              cacheWrite1h: 10,
              reasoning: 15,
              imageOutput: 0,
              totalTokens: 200,
              cost: {
                input: 0.1,
                output: 0.2,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
                totalFromProvider: true,
              },
            },
            content: [{ type: "text", text: "turn 1" }],
          },
        },
        {
          type: "message",
          id: "r2",
          message: {
            role: "assistant",
            provider: "openrouter",
            model: "openrouter/auto",
            responseModel: "anthropic/claude-sonnet-4",
            usage: {
              input: 60,
              output: 40,
              cacheRead: 0,
              cacheWrite: 20,
              cacheWrite1h: 5,
              imageOutput: 12,
              totalTokens: 120,
              cost: {
                input: 0.05,
                output: 0.05,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.08,
                totalFromProvider: true,
              },
            },
            content: [{ type: "text", text: "turn 2" }],
          },
        },
        {
          type: "message",
          id: "r3",
          message: {
            role: "assistant",
            provider: "openrouter",
            model: "openrouter/auto",
            responseModel: "openai/gpt-6.2-astra",
            usage: {
              input: 80,
              output: 20,
              cacheRead: 0,
              cacheWrite: 0,
              reasoning: 5,
              totalTokens: 100,
              cost: {
                input: 0.04,
                output: 0.02,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.06,
                totalFromProvider: true,
              },
            },
            content: [{ type: "text", text: "turn 3" }],
          },
        },
        {
          type: "message",
          id: "r4",
          message: {
            role: "assistant",
            provider: "openrouter",
            model: "openrouter/auto",
            responseModel: "openai/gpt-6.2-astra",
            usage: {
              input: 20,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 30,
              cost: {
                input: 0.01,
                output: 0.01,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.02,
              },
            },
            content: [{ type: "text", text: "turn 4" }],
          },
        },
      ])

      const extracted = await extractSessionUsage(path, 1)
      expect(extracted.nextEntry).toBe(5)
      expect(extracted.records).toEqual([
        {
          provider: "openrouter",
          model: "anthropic/claude-sonnet-4",
          usage: {
            input: 160,
            output: 90,
            cacheRead: 20,
            cacheWrite: 50,
            cacheWrite1h: 15,
            reasoning: 15,
            imageOutput: 12,
            totalTokens: 320,
            cost: {
              input: expect.closeTo(0.15, 12),
              output: expect.closeTo(0.25, 12),
              cacheRead: 0,
              cacheWrite: 0,
              total: expect.closeTo(0.08, 12),
              totalFromProvider: true,
            },
          },
        },
        {
          provider: "openrouter",
          model: "openai/gpt-6.2-astra",
          usage: {
            input: 100,
            output: 30,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 5,
            totalTokens: 130,
            cost: {
              input: expect.closeTo(0.05, 12),
              output: expect.closeTo(0.03, 12),
              cacheRead: 0,
              cacheWrite: 0,
              total: expect.closeTo(0.08, 12),
              totalFromProvider: false,
            },
          },
        },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("uses fallbackModel for unattributed assistant turns, keeps unattributed summaries separate, and tolerates missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "suba-usage-fallback-"))
    const path = join(dir, "session.jsonl")
    try {
      expect(await extractSessionUsage(join(dir, "missing.jsonl"), 2)).toEqual({
        records: [],
        nextEntry: 2,
      })
      await seedSession(path, "/work", undefined, [
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            usage: { input: 200, output: 40, cost: 0.01 },
            content: [{ type: "text", text: "assistant without explicit model" }],
          },
        },
        {
          type: "branch_summary",
          id: "b1",
          usage: { input: 100, output: 25, cost: 0.005 },
        },
      ])
      const extracted = await extractSessionUsage(path, 1, "openrouter/anthropic/claude-sonnet-4")
      expect(extracted).toEqual({
        nextEntry: 3,
        records: [
          {
            provider: "openrouter",
            model: "anthropic/claude-sonnet-4",
            usage: {
              input: 200,
              output: 40,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 240,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
            },
          },
          {
            provider: "tools",
            model: "summaries",
            usage: {
              input: 100,
              output: 25,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 125,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005 },
            },
          },
        ],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
