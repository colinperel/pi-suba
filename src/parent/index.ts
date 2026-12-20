import { keyHint, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent"
import { formatRequestContext } from "../shared/context-tokens.ts"
import { loadConfig, type SubaConfig } from "../shared/config.ts"
import { loadInstructions } from "../shared/instructions.ts"
import { loadProfiles, type Profile } from "../shared/profiles.ts"
import { closeTerminal } from "../shared/terminal.ts"
import { parentTeardownPath } from "../shared/control.ts"
import { atomicWriteJson } from "../shared/protocol.ts"
import type { SessionUsageRecord } from "../shared/sessions.ts"
import { registerCommands } from "./commands.ts"
import { registerTools, type ManagerHost } from "./tools.ts"
import { isLive, restoreRegistry, type ChildRecord } from "./registry.ts"
import { renderSubagentMessage, submissionLabel, type SubagentMessageDetails } from "./result.ts"
import { ChildWatcher } from "./watcher.ts"
import { ActivityWidget, projectWidget } from "./widget.ts"

export default async function (pi: ExtensionAPI) {
  let config: SubaConfig = await loadConfig()
  let instructions = await loadInstructions()
  let profiles: Map<string, Profile> = await loadProfiles(undefined, {
    includeBuiltinDefault: config.defaultProfile === "default",
  })
  const records = new Map<string, ChildRecord>()
  let latestCtx: ExtensionContext | undefined
  let renderTimer: NodeJS.Timeout | undefined
  let ready = false
  let sessionGeneration = 0
  let publishedCount: number | undefined
  const publishActivity = (force = false) => {
    if (!ready) return
    const activeCount = [...records.values()].filter(
      (record) =>
        isLive(record) &&
        record.state !== "awaiting-parent" &&
        (!record.activity ||
          record.activity.state === "starting" ||
          record.activity.state === "working"),
    ).length
    if (force || activeCount !== publishedCount) {
      publishedCount = activeCount
      pi.events.emit("suba:activity", { activeCount })
    }
  }
  let unsubscribeActivity: (() => void) | undefined
  const subscribeActivity = () => {
    unsubscribeActivity ??= pi.events.on("suba:activity:request", () => publishActivity(true))
  }
  subscribeActivity()
  const refreshWidget = () => {
    if (!latestCtx?.hasUI) return
    const projection = projectWidget([...records.values()], Date.now(), config.activity.maxRows)
    if (!projection.activeCount) {
      latestCtx.ui.setWidget("suba-activity", undefined)
      if (renderTimer) clearInterval(renderTimer)
      renderTimer = undefined
      return
    }
    latestCtx.ui.setWidget(
      "suba-activity",
      (_tui, theme) =>
        new ActivityWidget(
          () => projectWidget([...records.values()], Date.now(), config.activity.maxRows),
          theme,
        ),
      { placement: "aboveEditor" },
    )
    if (!renderTimer) renderTimer = setInterval(() => refreshWidget(), 1000)
  }
  const usageNote = (record: ChildRecord): string =>
    record.profile && record.profile !== record.name
      ? `${record.name} (${record.profile})`
      : record.name
  const recordUsage = (record: ChildRecord, entries: readonly SessionUsageRecord[]) => {
    if (typeof pi.appendUsage !== "function") return
    const note = usageNote(record)
    for (const entry of entries) {
      try {
        pi.appendUsage({
          kind: "subagent",
          provider: entry.provider,
          model: entry.model,
          usage: entry.usage,
          note,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(
          `pi-suba: failed to record usage for child ${record.id} (${entry.provider}/${entry.model}): ${message}\n`,
        )
      }
    }
  }
  const host = {
    config,
    profiles,
    records,
    persist: (record: ChildRecord) => {
      pi.appendEntry("suba-child", record)
      publishActivity()
    },
    recordUsage,
    refreshWidget,
    watch: (id: string) => watcher.check(id),
  } satisfies ManagerHost
  const callbacks = {
    list: () => [...records.values()],
    get: (id: string) => records.get(id),
    update: (
      record: ChildRecord,
      notify?: { type: "result" | "ask" | "notify"; content: string },
      usage?: readonly SessionUsageRecord[],
    ) => {
      if (!isLive(records.get(record.id) ?? record)) return
      records.set(record.id, record)
      host.persist(record)
      if (usage?.length && !isLive(record)) recordUsage(record, usage)
      refreshWidget()
      if (notify)
        pi.sendMessage(
          {
            customType: "suba-result",
            content:
              notify.type === "result"
                ? notify.content.replace(
                    /^[^\n]*/,
                    (header) =>
                      `${header}\n${formatRequestContext(record.lastRequestContextTokens)}` +
                      (record.state === "completed" && record.runtime
                        ? `\n${submissionLabel(record.runtime)}`
                        : ""),
                  )
                : notify.content,
            display: true,
            details: {
              id: record.id,
              type: notify.type,
              name: record.name,
              state: record.state,
              sessionFile: record.sessionFile,
              paneId: record.paneId,
              profile: record.profile,
              model: record.activity?.model ?? record.resolvedLaunch.model,
              thinking: record.activity?.thinking ?? record.resolvedLaunch.thinking,
              lastRequestContextTokens: record.lastRequestContextTokens,
              elapsed: record.runtime?.elapsedMs ?? Date.now() - record.startedAt,
              runtime: record.runtime,
              error: record.error,
              report: record.report,
            } satisfies SubagentMessageDetails,
          },
          { deliverAs: "steer", triggerTurn: notify.type !== "notify" },
        )
    },
    activity: (record: ChildRecord) => {
      if (!isLive(records.get(record.id) ?? record)) return
      records.set(record.id, record)
      publishActivity()
      refreshWidget()
    },
  }
  const watcher = new ChildWatcher(config.activity.pollMs, callbacks)
  registerTools(pi, host)
  registerCommands(pi, () => host.profiles.values())
  pi.registerMessageRenderer("suba-result", (message, options, theme) => {
    const details = (message.details ?? {}) as SubagentMessageDetails
    const content =
      typeof message.content === "string" ? message.content : JSON.stringify(message.content)
    return renderSubagentMessage(
      content,
      details,
      options.expanded,
      keyHint("app.tools.expand", "to expand"),
      theme,
    )
  })
  pi.on("before_agent_start", (event) => {
    if (!instructions) return
    // Returning systemPrompt forces Pi to discard other extensions' request-time sections.
    if (event.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections.suba = instructions
      return
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${instructions}` }
  })
  pi.on("session_start", async (_event, ctx) => {
    const generation = ++sessionGeneration
    ready = false
    watcher.stop()
    subscribeActivity()
    const [nextConfig, nextInstructions] = await Promise.all([loadConfig(), loadInstructions()])
    const nextProfiles = await loadProfiles(undefined, {
      includeBuiltinDefault: nextConfig.defaultProfile === "default",
    })
    if (generation !== sessionGeneration) return
    config = nextConfig
    instructions = nextInstructions
    profiles = nextProfiles
    latestCtx = ctx
    host.config = config
    host.profiles = profiles
    records.clear()
    for (const [id, record] of restoreRegistry(ctx.sessionManager.getEntries()))
      records.set(id, record)
    // Persisted activity can lag behind children that kept running while the parent was away.
    await watcher.tick()
    if (generation !== sessionGeneration) return
    ready = true
    publishActivity(true)
    watcher.start()
    refreshWidget()
  })
  pi.on("session_shutdown", async () => {
    sessionGeneration += 1
    ready = false
    watcher.stop()
    unsubscribeActivity?.()
    unsubscribeActivity = undefined
    for (const record of records.values()) {
      if (record.target?.kind === "background") {
        try {
          if (isLive(record) && record.runId)
            await atomicWriteJson(parentTeardownPath(record.artifactDir, record.runId), {})
        } finally {
          await closeTerminal(record.target)
        }
      }
    }
    records.clear()
    publishedCount = 0
    pi.events.emit("suba:activity", { activeCount: 0 })
    if (renderTimer) clearInterval(renderTimer)
    renderTimer = undefined
    if (latestCtx?.hasUI) latestCtx.ui.setWidget("suba-activity", undefined)
    latestCtx = undefined
  })
}
