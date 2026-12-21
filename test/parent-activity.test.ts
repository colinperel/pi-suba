import {
  createAssistantMessageEventStream,
  validateToolArguments,
  type Tool as AiTool,
} from "@earendil-works/pi-ai"
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createEventBus,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import parentExtension from "../src/parent/index.ts"
import type { ChildRecord } from "../src/parent/registry.ts"
import { ChildWatcher } from "../src/parent/watcher.ts"
import { atomicWriteJson, type ChildActivity, writeEvent } from "../src/shared/protocol.ts"
import { seedSession } from "../src/shared/sessions.ts"
import { createTarget, paneExists } from "../src/shared/tmux.ts"
import { writeCommand } from "../src/shared/control.ts"
import { createTestAgentSession, testModel } from "./fixtures/agent-session.ts"

vi.mock("../src/shared/control.ts", async (original) => ({
  ...(await original<typeof import("../src/shared/control.ts")>()),
  writeCommand: vi.fn(async () => 1),
  waitForReceipt: vi.fn(async () => undefined),
  processExists: vi.fn(async () => true),
}))

vi.mock("../src/shared/tmux.ts", async (original) => ({
  ...(await original<typeof import("../src/shared/tmux.ts")>()),
  createTarget: vi.fn(async () => ({ paneId: "%child" })),
  paneExists: vi.fn(async () => true),
  tmuxExec: vi.fn(async () => "tmux 3.5"),
}))

type Handler = (event: unknown, ctx: ExtensionContext) => unknown
interface Tool {
  name: string
  execute(
    id: string,
    params: any,
    signal: AbortSignal,
    update: undefined,
    ctx: ExtensionContext,
  ): Promise<any>
}

let root: string
const shutdowns: Array<() => Promise<unknown>> = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "suba-parent-activity-"))
  vi.stubEnv("PI_CODING_AGENT_DIR", root)
  vi.stubEnv("TMUX_PANE", "%parent")
  vi.stubEnv("SUBA_PI_EXECUTABLE", "")
})
afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function record(id: string, patch: Partial<ChildRecord> = {}): Promise<ChildRecord> {
  const artifactDir = join(root, id)
  const sessionFile = join(artifactDir, "session.jsonl")
  await seedSession(sessionFile, root)
  return {
    id,
    revision: 1,
    state: "running",
    sessionFile,
    artifactDir,
    paneId: `%${id}`,

    name: id,
    cwd: root,
    profile: "default",
    resolvedLaunch: {
      profile: "default",
      tools: "default",
      loadContext: true,
      loadSkills: true,
      systemPrompt: "append",
      autoComplete: false,
    },
    lastEventSequence: 0,
    startedAt: Date.now(),
    resultAfterEntry: 1,
    ...patch,
  }
}
async function activity(
  child: ChildRecord,
  state: ChildActivity["state"],
  sequence = 1,
  updatedAt = sequence,
) {
  await atomicWriteJson(join(child.artifactDir, "activity.json"), {
    version: 1,
    childId: child.id,
    sequence,
    updatedAt,
    state,
  })
}

async function harness(children: ChildRecord[] = [], hasUI = false) {
  const events = createEventBus()
  const snapshots: unknown[] = []
  events.on("suba:activity", (data) => {
    snapshots.push(data)
  })
  const handlers = new Map<string, Handler>()
  const tools = new Map<string, Tool>()
  const appendEntry = vi.fn()
  const appendUsage = vi.fn()
  const sendMessage = vi.fn()
  const setWidget = vi.fn()
  const start = vi.spyOn(ChildWatcher.prototype, "start").mockImplementation(() => undefined)
  await parentExtension({
    events,
    appendEntry,
    appendUsage,
    sendMessage,
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand() {},
    registerMessageRenderer() {},
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as ExtensionAPI)
  const ctx = {
    hasUI,
    cwd: root,
    ui: { setWidget },
    sessionManager: {
      getEntries: () =>
        children.map((data) => ({ type: "custom", customType: "suba-child", data })),
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
    },
  } as unknown as ExtensionContext
  const emit = async (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx)
  shutdowns.push(() => emit("session_shutdown"))
  const execute = (name: string, params: any = {}) =>
    tools.get(name)!.execute("call", params, new AbortController().signal, undefined, ctx)
  return {
    events,
    tools,
    snapshots,
    appendEntry,
    appendUsage,
    sendMessage,
    setWidget,
    emit,
    execute,
    tick: () => (start.mock.contexts.at(-1) as ChildWatcher).tick(),
    list: async (): Promise<ChildRecord[]> => (await execute("suba_list")).details.records,
  }
}

describe("parent prompt projection", () => {
  beforeEach(async () => {
    await mkdir(join(root, "suba"))
    await writeFile(join(root, "suba", "instructions.md"), "Delegate carefully.")
  })

  it("adds a section without forcing the prompt, falling back only on legacy hosts", async () => {
    const parent = await harness()
    const sections = { existing: "Keep this" }
    const event = { systemPrompt: "Base", systemPromptOptions: { sections } }
    expect(await parent.emit("before_agent_start", event)).toBeUndefined()
    expect(sections).toEqual({ existing: "Keep this", suba: "Delegate carefully." })
    expect(await parent.emit("before_agent_start", { systemPrompt: "Base" })).toEqual({
      systemPrompt: "Base\n\nDelegate carefully.",
    })
  })

  it("preserves other sections and request-only pins across Anthropic OAuth turns", async () => {
    const manager = SessionManager.create(root, root)
    const settings = SettingsManager.inMemory({ compaction: { enabled: false } })
    let servers = "Original server"
    const session = await createTestAgentSession(manager, settings, [
      parentExtension,
      (pi) => {
        // Stand in for extensions loaded after Suba, without starting any MCP servers.
        pi.on("before_agent_start", ({ systemPromptOptions: { sections } }) => {
          sections.codemode = "Run scripts"
          sections.mcp_servers = servers
        })
        pi.on("context_with_system", ({ messages }) => {
          const head = messages[0]
          if (head?.role !== "system") throw new Error("Expected a leading system message")
          head.sections = { ...head.sections, ops_lead: "Pinned document" }
          return { messages }
        })
      },
    ])
    // Exercise the real Anthropic serializer and capture the wire body at the transport boundary.
    const requests: {
      system: { text: string }[]
      messages: { role: string; content: unknown }[]
    }[] = []
    const response = [
      { type: "message_start", message: { id: "test", usage: {} } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("")
    session.agent.streamFunction = (_model, context) =>
      streamAnthropic(
        {
          ...testModel,
          api: "anthropic-messages",
          compat: { supportsMidConvoSystemMessages: true },
        },
        context,
        {
          apiKey: "dummy-sk-ant-oat",
          fetch: async (input, init) => {
            requests.push(await new Request(input, init).json())
            return new Response(response)
          },
        },
      )
    try {
      await session.bindExtensions({})
      await session.prompt("First turn")
      expect(session.getLastAssistantText()).toBe("OK")
      servers = "Updated server"
      await session.prompt("Second turn")
      expect(session.getLastAssistantText()).toBe("OK")
      expect(requests).toHaveLength(2)
      for (const { system } of requests) {
        expect(system[0].text).toContain("You are Claude Code")
        const prompt = system
          .slice(1)
          .map((block) => block.text)
          .join("\n")
        expect(prompt).toContain("<suba>\nDelegate carefully.\n</suba>")
        expect(prompt).toContain("Pinned document")
        expect(prompt).toContain("<codemode>\nRun scripts\n</codemode>")
        expect(prompt).toContain("<mcp_servers>\nOriginal server\n</mcp_servers>")
      }
      const patches = requests[1].messages.filter((message) => message.role === "system")
      expect(JSON.stringify(patches)).toContain("Updated server")
      const journal = await readFile(manager.getSessionFile()!, "utf8")
      expect(journal).toContain("Updated server")
      expect(journal).not.toContain("Pinned document")
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })
      session.dispose()
    }
  })
})

describe("parent activity event bus", () => {
  it.each(["window", "shared-window"])(
    "resumes historical %s records at the current parent pane",
    async (type) => {
      const child = {
        ...(await record("legacy", { state: "completed" })),
        placement: { type, windowName: "old" },
        windowId: "@old",
      }
      await writeFile(join(child.artifactDir, "profile.md"), "")
      const parent = await harness([child])
      await parent.emit("session_start")
      vi.stubEnv("TMUX_PANE", "%current-parent")
      await parent.execute("suba_resume", {
        id: child.id,
        task: "continue",
        placement: { type: "window" },
      })
      expect(createTarget).toHaveBeenCalledExactlyOnceWith("%current-parent", expect.any(String))
      const stored = parent.appendEntry.mock.calls.at(-1)![1]
      expect(stored).not.toHaveProperty("placement")
      expect(stored).not.toHaveProperty("windowId")
      expect(stored.sessionFile).toBe(child.sessionFile)
    },
  )

  it("ignores window configuration when launching and rendering historical results", async () => {
    await mkdir(join(root, "suba"))
    await writeFile(
      join(root, "suba", "config.json"),
      JSON.stringify({ placement: { type: "window" }, sharedWindowName: "old" }),
    )
    const parent = await harness()
    await parent.emit("session_start")
    const result = await parent.execute("suba", { name: "child", task: "work" })
    expect(createTarget).toHaveBeenCalledExactlyOnceWith("%parent", expect.any(String))
    const tool = parent.tools.get("suba")! as unknown as {
      renderResult: (...args: any[]) => { render: (width: number) => string[] }
    }
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text }
    for (const placement of [undefined, "shared-window"]) {
      const text = tool
        .renderResult(
          { ...result, details: { ...result.details, placement } },
          { expanded: true },
          theme,
        )
        .render(160)
        .join("\n")
      expect(text).toContain(`id ${result.details.id}`)
      expect(text).not.toContain("shared-window")
      expect(text).not.toContain("undefined")
    }
  })

  it("does not expose placement in launch or resume schemas", async () => {
    const parent = await harness()
    for (const name of ["suba", "suba_resume"]) {
      const tool = parent.tools.get(name)! as unknown as {
        parameters: { properties: object; additionalProperties: boolean }
      }
      expect(tool.parameters.properties).not.toHaveProperty("placement")
      expect(tool.parameters.additionalProperties).toBe(false)
      expect(() =>
        validateToolArguments(tool as unknown as AiTool, {
          type: "toolCall",
          id: "call",
          name,
          arguments: {
            ...(name === "suba" ? { name: "child" } : { id: "child" }),
            task: "work",
            placement: { type: "window" },
          },
        }),
      ).toThrow("Validation failed")
    }
  })

  it.each([undefined, ["missing/report.md"]])(
    "persists and sends explicit reports with artifacts %j",
    async (artifacts) => {
      const child = await record("explicit")
      const report = {
        summary: "  Exact report.\n\nSecond paragraph.  ",
        ...(artifacts ? { artifacts } : {}),
      }
      await writeEvent(child.artifactDir, {
        version: 1,
        childId: child.id,
        sequence: 1,
        timestamp: 1,
        type: "completed",
        report,
      })
      const parent = await harness([child])
      await parent.emit("session_start")
      expect(parent.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          display: true,
          content: expect.stringContaining(`\n\n${report.summary}`),
          details: expect.objectContaining({ report, state: "completed" }),
        }),
        { deliverAs: "steer", triggerTurn: true },
      )
      if (artifacts)
        expect(parent.sendMessage.mock.calls[0]![0].content).toContain('"missing/report.md"')
      const persisted = parent.appendEntry.mock.calls.at(-1)![1] as ChildRecord
      expect(persisted.report).toEqual(report)
      expect(persisted.result).toBe(report.summary)
      const restored = await harness([JSON.parse(JSON.stringify(persisted))])
      await restored.emit("session_start")
      expect((await restored.list())[0]!.report).toEqual(report)
      expect(restored.sendMessage).not.toHaveBeenCalled()
    },
  )

  it("attributes the accepted report to its assistant, not the launch, selection, or last usage", async () => {
    const child = await record("review", {
      startedAt: 100,
      resultAfterEntry: 3,
      usageAfterEntry: 1,
    })
    child.resolvedLaunch.model = "router/auto"
    child.resolvedLaunch.thinking = "high"
    child.activity = {
      version: 1,
      childId: child.id,
      sequence: 1,
      updatedAt: 200,
      state: "done",
      provider: "selected",
      model: "alias",
      thinking: "low",
    }
    const report = { summary: "  Review complete.  ", artifacts: ["report.md"] }
    const done = (id: string) => ({ type: "toolCall", name: "suba_done", id, arguments: report })
    const submittedBy = {
      provider: "openrouter",
      model: "auto",
      responseModel: "vendor/concrete",
      thinking: "medium",
      providerThinkingLevel: "balanced",
    }
    await seedSession(child.sessionFile, root, undefined, [
      {
        type: "message",
        message: { role: "assistant", provider: "prior", model: "run", usage: { input: 500 } },
      },
      { type: "compaction" },
      { type: "message", message: { role: "user", content: "private prompt" } },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "first",
          model: "candidate",
          content: [done("stale")],
          usage: { input: 10 },
        },
      },
      { type: "compaction", summary: "private summary", usage: { input: 5 } },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "openrouter",
          model: "auto",
          responseModel: "vendor/concrete",
          thinkingLevel: "medium",
          providerThinkingLevel: "balanced",
          content: [done("accepted")],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "later",
          model: "sibling",
          content: [{ type: "text", text: "private prose" }],
        },
      },
      { type: "usage", provider: "nested", model: "tool", usage: { output: 3, cost: 0.2 } },
    ])
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 1,
      timestamp: 350,
      type: "completed",
      report,
      toolCallId: "accepted",
    })
    const parent = await harness([child])
    await parent.emit("session_start")
    const message = parent.sendMessage.mock.calls[0]![0]
    expect(message.details.runtime).toMatchObject({
      requested: { model: "router/auto", thinking: "high" },
      submittedBy,
      startedAt: 100,
      finishedAt: 350,
      elapsedMs: 250,
      turns: 3,
      routeSwitches: 2,
      compactions: 1,
      usage: { input: 15, output: 3, totalTokens: 18, cost: { total: 0.2 } },
    })
    expect(message.content).toContain("Submitted by: openrouter/auto")
    expect(message.content).toContain("vendor/concrete")
    expect(message.content).toContain(`\n\n${report.summary}\n\nArtifact references`)
    expect(JSON.stringify(message)).not.toContain("private")
    expect(parent.appendUsage).toHaveBeenCalledTimes(4)
    const stored = parent.appendEntry.mock.calls.at(-1)![1]
    const restored = await harness([JSON.parse(JSON.stringify(stored))])
    await restored.emit("session_start")
    const listing = (await restored.execute("suba_list")).details.records[0]
    expect(listing.runtime).toEqual(message.details.runtime)
    expect(listing.elapsedMs).toBe(250)
    expect(restored.appendUsage).not.toHaveBeenCalled()
    expect(restored.sendMessage).not.toHaveBeenCalled()
  })

  it.each(["auto", "failed", "legacy", "unmatched", "missing", "ambiguous", "blank", "aborted"])(
    "only credits a matching successful assistant for %s completion",
    async (mode) => {
      const child = await record(mode)
      child.resolvedLaunch.model = "requested/alias"
      const report = { summary: "final" }
      const author = { provider: "actual", model: "writer" }
      const done = { type: "toolCall", name: "suba_done", id: "other", arguments: report }
      if (mode === "missing") await rm(child.sessionFile)
      else
        await seedSession(child.sessionFile, root, undefined, [
          {
            type: "message",
            message: {
              role: "assistant",
              ...(mode === "blank" ? {} : author),
              stopReason: mode === "aborted" ? "aborted" : "toolUse",
              content: [{ type: "text", text: "final" }, done],
            },
          },
          {
            type: "message",
            message: {
              role: "assistant",
              provider: "last",
              model: "attempt",
              content: mode === "ambiguous" ? [done] : [],
              stopReason: mode === "failed" ? "error" : "toolUse",
            },
          },
        ])
      await writeEvent(child.artifactDir, {
        version: 1,
        childId: child.id,
        sequence: 1,
        timestamp: Date.now(),
        type: "completed",
        ...(mode === "auto" || mode === "failed" ? {} : { report }),
        ...(mode === "unmatched" ? { toolCallId: "absent" } : {}),
      })
      const parent = await harness([child])
      await parent.emit("session_start")
      const { details, content } = parent.sendMessage.mock.calls[0]![0]
      expect(details.state).toBe(mode === "failed" ? "failed" : "completed")
      expect(details.runtime.requested.model).toBe("requested/alias")
      if (mode === "auto" || mode === "legacy") {
        expect(details.runtime.submittedBy).toEqual(author)
        expect(content).toContain("Submitted by: actual/writer")
      } else {
        expect(details.runtime.submittedBy).toBeUndefined()
        expect(content).not.toContain("Submitted by: actual/writer")
        expect(content).not.toContain("requested/alias")
      }
      if (mode === "failed")
        expect(details.runtime.lastAssistant).toMatchObject({ provider: "last", model: "attempt" })
      else expect(content).toContain("\n\nfinal")
    },
  )

  it.each([202000, undefined])(
    "exposes completion context %s and restores it before resume",
    async (tokens) => {
      const child = await record("context")
      await seedSession(child.sessionFile, root, undefined, [
        {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "finished" }],
            ...(tokens === undefined
              ? {}
              : { usage: { input: 2000, cacheRead: 190000, cacheWrite: 10000 } }),
          },
        },
      ])
      await writeEvent(child.artifactDir, {
        version: 1,
        childId: child.id,
        sequence: 1,
        timestamp: 1,
        type: "completed",
      })
      const parent = await harness([child])
      await parent.emit("session_start")
      expect(parent.sendMessage.mock.calls[0]![0].content).toContain(
        tokens === undefined
          ? "Last request context: unavailable"
          : "Last request context: 202,000 tokens, including cached input",
      )
      expect(parent.sendMessage.mock.calls[0]![0].content).toContain("\n\nfinished")
      const persisted = parent.appendEntry.mock.calls.at(-1)![1] as ChildRecord
      expect(persisted.lastRequestContextTokens).toBe(tokens)
      const restored = await harness([JSON.parse(JSON.stringify(persisted))])
      await restored.emit("session_start")
      const result = await restored.execute("suba_list")
      const visible = JSON.parse(result.content[0].text)[0]
      expect(visible.lastRequestContextTokens).toBe(tokens)
      expect(visible.lastRequestContext).toContain("Last request context:")
      expect(restored.sendMessage).not.toHaveBeenCalled()
    },
  )

  it("lists compact summaries and returns a full record only by id", async () => {
    const summary = "finding ".repeat(5_000)
    const done = await record("done", {
      state: "completed",
      result: summary,
      report: { summary },
      error: "e".repeat(5_000),
    })
    const live = await record("live")
    const parent = await harness([done, live])
    await parent.emit("session_start")
    const read = async (params?: object) =>
      JSON.parse((await parent.execute("suba_list", params)).content[0].text)

    const listed = await read()
    expect(listed.map((child: { id: string }) => child.id)).toEqual(["done", "live"])
    expect(listed[0]).toMatchObject({ name: "done", state: "completed" })
    expect(JSON.stringify(listed)).not.toContain("finding")
    expect(JSON.stringify(listed).length).toBeLessThan(1_500)

    const full = await read({ id: "done", status: "running" })
    expect(full).toHaveLength(1)
    expect(full[0]).toMatchObject({
      id: "done",
      lastResult: summary,
      report: { summary },
      sessionFile: done.sessionFile,
      cwd: root,
    })
    for (const id of ["nope", ""])
      await expect(parent.execute("suba_list", { id })).rejects.toThrow(`Unknown subagent: ${id}`)
  })

  it.each([false, true])(
    "records progress without waking or steering Pi (streaming=%s)",
    async (isStreaming) => {
      const child = await record("progress")
      const parent = await harness([child])
      await parent.emit("session_start")
      await writeEvent(child.artifactDir, {
        version: 1,
        childId: child.id,
        sequence: 1,
        timestamp: 1,
        type: "notify",
        message: "Fixture capture complete",
      })
      await parent.tick()
      const [message, options] = parent.sendMessage.mock.calls[0]!
      const sessionManager = SessionManager.inMemory(root)
      const session = await createTestAgentSession(sessionManager)
      const response = createAssistantMessageEventStream()
      const stream = vi.fn(() => response)
      const started = new Promise<void>((resolve) => {
        session.agent.streamFunction = () => {
          resolve()
          return stream()
        }
      })
      const entries = () =>
        sessionManager.getEntries().filter((entry) => entry.type === "custom_message")
      try {
        const prompt = isStreaming ? session.prompt("Continue working") : undefined
        if (prompt) await Promise.race([started, prompt])
        expect(session.isStreaming).toBe(isStreaming)
        await session.sendCustomMessage(message, options)
        if (prompt) {
          expect(entries()).toEqual([])
          response.push({
            type: "done",
            reason: "stop",
            message: {
              role: "assistant",
              api: testModel.api,
              provider: testModel.provider,
              model: testModel.id,
              stopReason: "stop",
              content: [{ type: "text", text: "Turn finished" }],
              timestamp: Date.now(),
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
          })
          response.end()
          await prompt
        }
        expect(stream).toHaveBeenCalledTimes(isStreaming ? 1 : 0)
        expect(sessionManager.buildSessionContext().messages.at(-1)).toMatchObject(message)
        expect(entries()).toEqual([expect.objectContaining({ type: "custom_message", ...message })])
      } finally {
        response.end()
        session.dispose()
      }
      expect((await parent.list())[0]!.state).toBe("running")
    },
  )

  it.each(["notify", "ask", "ping"] as const)(
    "restores and persists %s events without redelivery",
    async (type) => {
      const child = await record(type)
      await writeEvent(child.artifactDir, {
        version: 1,
        childId: child.id,
        sequence: 1,
        timestamp: 1,
        type,
        message: "checkpoint",
      })
      const parent = await harness([child])
      await parent.emit("session_start")
      const expectedType = type === "ping" ? "ask" : type
      expect(parent.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("checkpoint"),
          details: expect.objectContaining({ type: expectedType }),
          display: true,
        }),
        { deliverAs: "steer", triggerTurn: type !== "notify" },
      )
      const persisted = parent.appendEntry.mock.calls.at(-1)![1] as ChildRecord
      expect(persisted.lastEventSequence).toBe(1)
      expect(persisted.state).toBe(type === "notify" ? "running" : "awaiting-parent")
      const restored = await harness([JSON.parse(JSON.stringify(persisted))])
      await restored.emit("session_start")
      expect(restored.sendMessage).not.toHaveBeenCalled()
      expect((await restored.list())[0]!.state).toBe(persisted.state)
    },
  )

  it("publishes authoritative snapshots after restoration and on requests regardless of listener order", async () => {
    const child = await record("worker")
    await activity(child, "working")
    const parent = await harness([child])
    parent.events.emit("suba:activity:request", undefined)
    expect(parent.snapshots).toEqual([])
    const starting = parent.emit("session_start")
    parent.events.emit("suba:activity:request", undefined)
    expect(parent.snapshots).toEqual([])
    await starting
    expect(parent.snapshots).toEqual([{ activeCount: 1 }])
    const late = vi.fn()
    parent.events.on("suba:activity", late)
    parent.events.emit("suba:activity:request", undefined)
    expect(late).toHaveBeenCalledWith({ activeCount: 1 })
    await parent.tick()
    await activity(child, "working", 2)
    await parent.tick()
    expect(parent.snapshots).toEqual([{ activeCount: 1 }, { activeCount: 1 }])
    expect(parent.setWidget).not.toHaveBeenCalled()
  })

  it("counts concurrent children without counting waiting or terminal widget rows", async () => {
    const children = await Promise.all([
      record("one"),
      record("two"),
      record("waiting"),
      record("done", { state: "completed" }),
    ])
    await activity(children[0]!, "starting")
    await activity(children[1]!, "working")
    await activity(children[2]!, "waiting")
    await activity(children[3]!, "working")
    const parent = await harness(children, true)
    await parent.emit("session_start")
    expect(parent.snapshots).toEqual([{ activeCount: 2 }])
    expect(parent.setWidget).toHaveBeenCalled()
    await activity(children[0]!, "waiting", 2)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 1 })
    await activity(children[1]!, "done", 2)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 0 })
    await activity(children[2]!, "working", 2)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 1 })
  })

  it("reconciles stale restored work, dead panes and terminal events before publishing", async () => {
    const children = await Promise.all([record("waiting"), record("dead"), record("completed")])
    await activity(children[0]!, "waiting")
    await writeEvent(children[2]!.artifactDir, {
      version: 1,
      childId: "completed",
      sequence: 1,
      timestamp: 1,
      type: "completed",
    })
    vi.mocked(paneExists).mockImplementation(async (pane) => pane !== "%dead")
    const parent = await harness(children)
    await parent.emit("session_start")
    expect(parent.snapshots).toEqual([{ activeCount: 0 }])
    expect((await parent.list()).map((child) => child.state)).toEqual([
      "running",
      "interrupted",
      "completed",
    ])
  })

  it("handles ask, guidance and direct child input without stale awaiting-parent state", async () => {
    const child = await record("ask", { runId: "0123456789abcdef" })
    await activity(child, "working")
    const parent = await harness([child])
    await parent.emit("session_start")
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 1,
      timestamp: 2,
      type: "ask",
      message: "help",
    })
    await activity(child, "waiting", 2)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 0 })
    expect((await parent.list())[0]?.state).toBe("awaiting-parent")
    await activity(child, "working", 3)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 1 })
    expect((await parent.list())[0]?.state).toBe("running")
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 2,
      timestamp: 4,
      type: "ask",
      message: "help again",
    })
    await activity(child, "waiting", 4)
    await parent.tick()
    await parent.execute("suba_send", { id: child.id, message: "continue" })
    expect(writeCommand).toHaveBeenCalledWith(child.artifactDir, child.runId, child.id, {
      type: "guidance",
      message: "continue",
    })
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 0 })
    await activity(child, "working", 5)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 1 })
    expect(parent.sendMessage).toHaveBeenCalledTimes(2)
  })

  it.each([2, 3])(
    "recognizes direct input at timestamp %s with a ping in the same poll",
    async (timestamp) => {
      const child = await record("fast")
      await writeEvent(child.artifactDir, {
        version: 1,
        childId: child.id,
        sequence: 1,
        timestamp: 2,
        type: "ping",
        message: "help",
      })
      await activity(child, "working", 3, timestamp)
      const parent = await harness([child])
      await parent.emit("session_start")
      expect(parent.snapshots).toEqual([{ activeCount: 1 }])
      expect((await parent.list())[0]?.state).toBe("running")
    },
  )

  it.each(["completed", "failed", "exit", "interrupted"])(
    "clears active work on %s",
    async (ending) => {
      const child = await record("ending")
      const parent = await harness([child])
      await parent.emit("session_start")
      if (ending === "completed")
        await writeEvent(child.artifactDir, {
          version: 1,
          childId: child.id,
          sequence: 1,
          timestamp: 1,
          type: "completed",
        })
      else if (ending === "failed")
        await writeEvent(child.artifactDir, {
          version: 1,
          childId: child.id,
          sequence: 1,
          timestamp: 1,
          type: "failed",
          error: "failure",
        })
      else if (ending === "exit") await writeFile(join(child.artifactDir, "process-exit"), "23")
      else vi.mocked(paneExists).mockResolvedValueOnce(false)
      await parent.tick()
      const { details } = parent.sendMessage.mock.calls[0]![0]
      expect(details.runtime).toMatchObject({ turns: 0, compactions: 0 })
      expect(details.runtime.submittedBy).toBeUndefined()
      expect(parent.snapshots).toEqual([{ activeCount: 1 }, { activeCount: 0 }])
    },
  )

  it("publishes successful launches and resumes without reusing the previous activity sequence", async () => {
    const parent = await harness()
    await parent.emit("session_start")
    const launched = await parent.execute("suba", {
      name: "launch",
      task: "work",
      placement: { type: "window" },
    })
    expect(createTarget).toHaveBeenLastCalledWith("%parent", expect.any(String))
    expect(launched.details).not.toHaveProperty("placement")
    expect(parent.snapshots).toEqual([{ activeCount: 0 }, { activeCount: 1 }])
    await parent.tick()
    const child = await parent.list().then((children) => children[0]!)
    const artifactDir = join(root, "suba", "artifacts", "parent", child.id)
    await atomicWriteJson(join(artifactDir, "activity.json"), {
      version: 1,
      childId: child.id,
      sequence: 100,
      lastRequestContextTokens: 202000,
      updatedAt: 100,
      state: "done",
    })
    await writeEvent(artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 1,
      timestamp: 100,
      type: "completed",
    })
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 0 })
    expect((await parent.list())[0]?.lastRequestContextTokens).toBe(202000)
    await parent.execute("suba_resume", { id: launched.details.id, task: "more work" })
    expect((await parent.list())[0]?.lastRequestContextTokens).toBe(202000)
    await parent.tick()
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 1 })
    await atomicWriteJson(join(artifactDir, "activity.json"), {
      version: 1,
      childId: child.id,
      sequence: 1,
      updatedAt: 101,
      state: "working",
    })
    await parent.tick()
    expect((await parent.list())[0]?.activity?.sequence).toBe(1)
    expect((await parent.list())[0]?.lastRequestContextTokens).toBe(202000)
    expect(parent.snapshots.at(-1)).toEqual({ activeCount: 1 })
  })

  it("explains terminal children when guidance cannot be delivered", async () => {
    const result = "A".repeat(300)
    const completed = await record("done", { state: "completed", result })
    const empty = await record("empty", { state: "completed", paneId: undefined })
    const failed = await record("failed", { state: "failed", error: "child crashed" })
    const interrupted = await record("interrupted", { state: "interrupted", paneId: undefined })
    const parent = await harness([completed, empty, failed, interrupted])
    await parent.emit("session_start")
    await expect(parent.execute("suba_send", { id: "done", message: "late" })).rejects.toThrow(
      "done (done) is completed. Your message was not delivered.\nLatest result: " +
        "A".repeat(240),
    )
    await expect(parent.execute("suba_send", { id: "empty", message: "late" })).rejects.toThrow(
      "empty (empty) is completed. Your message was not delivered.\nUse suba_resume with this child ID",
    )
    await expect(parent.execute("suba_send", { id: "failed", message: "late" })).rejects.toThrow(
      "failed (failed) is failed. Your message was not delivered.\nLatest failure: child crashed\nUse suba_resume with this child ID",
    )
    await expect(
      parent.execute("suba_send", { id: "interrupted", message: "late" }),
    ).rejects.toThrow(
      "interrupted (interrupted) is interrupted. Your message was not delivered.\nUse suba_resume with this child ID",
    )
    await expect(parent.execute("suba_send", { id: "missing", message: "late" })).rejects.toThrow(
      "Unknown subagent missing; no message was delivered.",
    )
    expect(writeCommand).not.toHaveBeenCalled()
  })

  it("refreshes completion before submitting guidance without waiting for a poll", async () => {
    const child = await record("completed-before-send")
    const parent = await harness([child])
    await parent.emit("session_start")
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 1,
      timestamp: 2,
      type: "completed",
      report: { summary: "Finished review" },
    })
    await expect(parent.execute("suba_send", { id: child.id, message: "late" })).rejects.toThrow(
      "Use suba_resume",
    )
    expect(writeCommand).not.toHaveBeenCalled()
  })

  it("reports uncertain processing when completion races guidance submission", async () => {
    const child = await record("send", { state: "awaiting-parent", runId: "0123456789abcdef" })
    await activity(child, "waiting")
    const parent = await harness([child])
    await parent.emit("session_start")
    let release!: () => void
    vi.mocked(writeCommand).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(1)
        }),
    )
    const sending = parent.execute("suba_send", { id: child.id, message: "continue" })
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 1,
      timestamp: 2,
      type: "completed",
    })
    release()
    await expect(sending).rejects.toThrow("Processing is not confirmed. Use suba_resume")
    expect((await parent.list())[0]?.state).toBe("completed")
    expect(parent.snapshots).toEqual([{ activeCount: 0 }])
  })

  it("does not publish phantom work after a failed launch", async () => {
    const parent = await harness()
    await parent.emit("session_start")
    vi.mocked(createTarget).mockRejectedValueOnce(new Error("no pane"))
    await expect(parent.execute("suba", { name: "failure", task: "work" })).rejects.toThrow(
      "no pane",
    )
    expect(parent.snapshots).toEqual([{ activeCount: 0 }])
  })

  it("publishes teardown zero, removes requests and discards a pending watcher result", async () => {
    const child = await record("shutdown")
    const parent = await harness([child])
    await parent.emit("session_start")
    let release!: (exists: boolean) => void
    vi.mocked(paneExists).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    const ticking = parent.tick()
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    const persisted = parent.appendEntry.mock.calls.length
    await parent.emit("session_shutdown")
    release(false)
    await ticking
    parent.events.emit("suba:activity:request", undefined)
    expect(parent.snapshots).toEqual([{ activeCount: 1 }, { activeCount: 0 }])
    expect(parent.appendEntry).toHaveBeenCalledTimes(persisted)
    expect(parent.sendMessage).not.toHaveBeenCalled()
    expect(parent.setWidget).not.toHaveBeenCalled()
  })

  it("does not let an old restoration overwrite a replacement session", async () => {
    const child = await record("replace")
    const parent = await harness([child])
    let release!: (exists: boolean) => void
    vi.mocked(paneExists).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    const starting = parent.emit("session_start")
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    await parent.emit("session_shutdown")
    await activity(child, "waiting")
    await parent.emit("session_start")
    release(false)
    await starting
    parent.events.emit("suba:activity:request", undefined)
    expect(parent.snapshots).toEqual([{ activeCount: 0 }, { activeCount: 0 }, { activeCount: 0 }])
    expect((await parent.list())[0]?.state).toBe("running")
    expect(parent.sendMessage).not.toHaveBeenCalled()
  })

  it("appends parent usage entries on watcher completion and suba_resume without double-counting", async () => {
    const child = await record("review-r1", {
      profile: "reviewer",
      runId: "0123456789abcdef",
      target: { kind: "tmux", id: "%4" },
    })
    const turn1Usage = {
      input: 400,
      output: 120,
      cacheRead: 100,
      cacheWrite: 0,
      totalTokens: 620,
      cost: { input: 0.02, output: 0.03, cacheRead: 0.005, cacheWrite: 0, total: 0.055 },
    }
    const turn2Usage = {
      input: 150,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 200,
      cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
    }
    await seedSession(child.sessionFile, root, undefined, [
      {
        type: "message",
        id: "a1",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-6.2-astra",
          usage: turn1Usage,
          content: [{ type: "text", text: "first pass" }],
        },
      },
    ])
    const parent = await harness([child])
    await parent.emit("session_start")
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 1,
      timestamp: 1,
      type: "completed",
    })
    await parent.tick()
    expect(parent.appendUsage).toHaveBeenCalledTimes(1)
    expect(parent.appendUsage).toHaveBeenLastCalledWith({
      kind: "subagent",
      provider: "openai",
      model: "gpt-6.2-astra",
      usage: turn1Usage,
      note: "review-r1 (reviewer)",
    })

    await writeFile(join(child.artifactDir, "profile.md"), "reviewer prompt\n")
    await parent.execute("suba_resume", { id: child.id, task: "follow-up" })
    await writeFile(
      child.sessionFile,
      `${JSON.stringify({
        type: "message",
        id: "a2",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-6.2-astra",
          usage: turn2Usage,
          content: [{ type: "text", text: "second pass" }],
        },
      })}\n`,
      { flag: "a" },
    )
    await writeEvent(child.artifactDir, {
      version: 1,
      childId: child.id,
      sequence: 2,
      timestamp: 2,
      type: "completed",
    })
    await parent.tick()
    expect(parent.appendUsage).toHaveBeenCalledTimes(2)
    expect(parent.sendMessage.mock.calls.at(-1)![0].details.runtime).toMatchObject({
      turns: 1,
      usage: turn2Usage,
    })
    expect(parent.appendUsage).toHaveBeenLastCalledWith({
      kind: "subagent",
      provider: "openai",
      model: "gpt-6.2-astra",
      usage: turn2Usage,
      note: "review-r1 (reviewer)",
    })
  })

  it("delivers completion via watcher and resolves suba_finish even when pi.appendUsage throws", async () => {
    const usage = {
      input: 100,
      output: 25,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 125,
      cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
    }
    const watched = await record("watch-err", {
      profile: "reviewer",
      runId: "0123456789abcdef",
      target: { kind: "tmux", id: "%10" },
    })
    const manual = await record("finish-err", {
      state: "awaiting-parent",
      paneId: "%11",
      target: { kind: "tmux", id: "%11" },
    })
    for (const child of [watched, manual]) {
      await seedSession(child.sessionFile, root, undefined, [
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            provider: "openai",
            model: "gpt-6.2-astra",
            usage,
            content: [{ type: "text", text: "done" }],
          },
        },
      ])
    }
    const parent = await harness([watched, manual])
    parent.appendUsage.mockImplementation(() => {
      throw new Error("usage sink unavailable")
    })
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true)

    await parent.emit("session_start")
    await writeEvent(watched.artifactDir, {
      version: 1,
      childId: watched.id,
      sequence: 1,
      timestamp: 1,
      type: "completed",
    })
    await parent.tick()
    expect(parent.sendMessage).toHaveBeenCalledTimes(1)
    expect((await parent.list()).find((r) => r.id === watched.id)?.state).toBe("completed")

    const finishRes = await parent.execute("suba_finish", {
      id: manual.id,
      result: "Verified after appendUsage failure",
    })
    expect(finishRes.details.state).toBe("completed")
    expect(finishRes.details.runtime).toMatchObject({ turns: 1, usage: { totalTokens: 125 } })
    expect(finishRes.details.runtime.submittedBy).toBeUndefined()
    expect((await parent.list()).find((r) => r.id === manual.id)?.state).toBe("completed")
    expect(parent.appendUsage).toHaveBeenCalledTimes(2)
    expect(stderrSpy).toHaveBeenCalled()
  })

  it("hides the built-in default profile from tool schema when defaultProfile is custom", async () => {
    const subaDir = join(root, "suba")
    await mkdir(join(subaDir, "profiles"), { recursive: true })
    await writeFile(join(subaDir, "config.json"), JSON.stringify({ defaultProfile: "worker" }))
    await writeFile(join(subaDir, "profiles", "worker.md"), "Implement.\n")
    await writeFile(join(subaDir, "profiles", "explorer.md"), "Explore.\n")
    const parent = await harness()
    const subaTool = parent.tools.get("suba") as unknown as {
      description: string
      parameters: { properties: { profile?: { enum: string[] } } }
    }
    expect(subaTool.description).toContain("Available profiles: explorer, worker.")
    expect(subaTool.parameters.properties.profile?.enum).toEqual(["explorer", "worker"])
    await parent.emit("session_start")
    await expect(
      parent.execute("suba", { name: "bad", profile: "default", task: "work" }),
    ).rejects.toThrow("Unknown subagent profile: default")
  })
})
