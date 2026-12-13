import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  completionReportText,
  readActivity,
  readEvents,
  type ChildEvent,
} from "../shared/protocol.ts"
import type { SessionUsageRecord } from "../shared/sessions.ts"
import {
  launchScriptPath,
  parentTeardownPath,
  processExists,
  rpcFailurePath,
} from "../shared/control.ts"
import { closeTerminal, legacyPaneExists } from "../shared/terminal.ts"
import { readChildRun, type ChildRecord } from "./registry.ts"

type Outcome =
  | Extract<ChildEvent, { type: "completed" | "failed" }>
  | { type: "rpcFailure"; error: string }
  | { type: "exit"; exitCode: number; parentTeardown: boolean }
  | { type: "interrupted" }

export interface WatcherCallbacks {
  list(): ChildRecord[]
  get(id: string): ChildRecord | undefined
  update(
    record: ChildRecord,
    notify?: { type: "result" | "ask" | "notify"; content: string },
    usage?: readonly SessionUsageRecord[],
  ): void
  activity(record: ChildRecord): void
}

// A child's Pi session writes activity.json as soon as it starts. A live child
// with none by then is stuck before Pi loads, typically on an interactive
// prompt in its terminal that nobody watches.
export const STARTUP_TIMEOUT_MS = 60_000

export class ChildWatcher {
  private timer?: NodeJS.Timeout
  private generation = 0
  private checks = new Map<string, Promise<void>>()
  private startupWarned = new Set<string>()
  constructor(
    private readonly pollMs: number,
    private readonly callbacks: WatcherCallbacks,
  ) {}
  start(): void {
    if (!this.timer) this.timer = setInterval(() => void this.tick(), this.pollMs)
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.generation += 1
    this.checks.clear()
  }
  async tick(): Promise<void> {
    await Promise.all(this.callbacks.list().map((record) => this.check(record.id)))
  }
  check(id: string): Promise<void> {
    const pending = this.checks.get(id)
    if (pending) return pending
    const check = this.checkRecord(id).finally(() => {
      if (this.checks.get(id) === check) this.checks.delete(id)
    })
    this.checks.set(id, check)
    return check
  }
  private async checkRecord(id: string): Promise<void> {
    let record = this.callbacks.get(id)
    if (!record || !["launching", "running", "awaiting-parent"].includes(record.state)) return
    const generation = this.generation
    const current = () => generation === this.generation && this.callbacks.get(id) === record
    let freshWorking = false
    try {
      const activity = await readActivity(join(record.artifactDir, "activity.json"), id)
      if (!current()) return
      if (!record.activity || activity.sequence > record.activity.sequence) {
        freshWorking = activity.state === "working"
        record = {
          ...record,
          activity,
          lastRequestContextTokens:
            activity.lastRequestContextTokens ?? record.lastRequestContextTokens,
          activityError: undefined,
        }
        this.callbacks.activity(record)
      }
    } catch (error) {
      if (!current()) return
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        record = {
          ...record,
          activityError: error instanceof Error ? error.message : String(error),
        }
        this.callbacks.activity(record)
      }
    }
    // A visible exit marker implies terminal events/RPC failures were already
    // published. Take that snapshot before reading either outcome channel.
    const exitPath = join(record.artifactDir, "process-exit")
    let exitCode: number | undefined
    let exitReadError: unknown
    try {
      exitCode = Number.parseInt((await readFile(exitPath, "utf8")).trim(), 10)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") exitReadError = error
    }
    if (!current()) return
    let events: ChildEvent[]
    try {
      events = await readEvents(record.artifactDir, record.lastEventSequence)
      if (!current()) return
    } catch (error) {
      if (!current()) return
      this.callbacks.activity({
        ...record,
        activityError: error instanceof Error ? error.message : String(error),
      })
      return
    }
    for (const event of events) {
      if (event.childId !== id || event.sequence !== record.lastEventSequence + 1) {
        this.callbacks.activity({
          ...record,
          activityError: `invalid event sequence ${event.sequence}`,
        })
        return
      }
      record = {
        ...record,
        revision: record.revision + 1,
        lastEventSequence: event.sequence,
      }
      if (event.type === "notify") {
        this.callbacks.update(record, {
          type: "notify",
          content: `Subagent ${record.name} (${id}) update (no response required):\n\n${event.message}`,
        })
      } else if (event.type === "ask" || event.type === "ping") {
        freshWorking =
          record.activity?.state === "working" && record.activity.updatedAt >= event.timestamp
        record.state = freshWorking ? "running" : "awaiting-parent"
        this.callbacks.update(record, {
          type: "ask",
          content: `Subagent ${record.name} (${id}) needs guidance:\n\n${event.message}`,
        })
      } else if (event.type === "failed" || event.type === "completed") {
        // The event revision is local until the result has been read.
        const stored = this.callbacks.get(id)
        const isStillCurrent = () =>
          generation === this.generation && this.callbacks.get(id) === stored
        if (record.target?.kind === "background") await closeTerminal(record.target)
        if (!isStillCurrent()) return
        await this.finishUpdate(record, event, isStillCurrent)
        return
      }
    }
    if (record.state === "awaiting-parent" && freshWorking) {
      record = { ...record, revision: record.revision + 1, state: "running" }
      this.callbacks.update(record)
    }
    if (!current()) return
    if (!["launching", "running", "awaiting-parent"].includes(record.state)) return
    if (record.target?.kind === "background" && record.runId) {
      try {
        const failure = JSON.parse(
          await readFile(rpcFailurePath(record.artifactDir, record.runId), "utf8"),
        ) as { error?: unknown }
        if (!current()) return
        if (typeof failure?.error !== "string") throw new Error("Invalid background RPC failure")
        await closeTerminal(record.target)
        if (!current()) return
        await this.finishUpdate(
          { ...record, revision: record.revision + 1 },
          { type: "rpcFailure", error: failure.error },
          current,
        )
        return
      } catch (error) {
        if (!current()) return
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.callbacks.activity({
            ...record,
            activityError: error instanceof Error ? error.message : String(error),
          })
          return
        }
      }
    }
    if (exitReadError !== undefined) throw exitReadError
    if (exitCode !== undefined) {
      let parentTeardown = false
      if (record.target?.kind === "background" && record.runId) {
        try {
          await readFile(parentTeardownPath(record.artifactDir, record.runId), "utf8")
          parentTeardown = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      }
      if (!current()) return
      await this.finishUpdate(
        { ...record, revision: record.revision + 1 },
        { type: "exit", exitCode, parentTeardown },
        current,
      )
      return
    }
    let alive: boolean | undefined
    try {
      alive = record.runId
        ? await processExists(record.artifactDir, record.runId)
        : record.paneId
          ? await legacyPaneExists(record.paneId)
          : true
    } catch (error) {
      if (current())
        this.callbacks.activity({
          ...record,
          activityError: error instanceof Error ? error.message : String(error),
        })
      return
    }
    if (!current()) return
    if (alive === false || (alive === undefined && Date.now() - record.startedAt > 10000)) {
      // Recheck the exit marker on the next tick: the wrapper may have written it
      // between our first read and the process check.
      try {
        await readFile(exitPath, "utf8")
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      if (!current()) return
      try {
        const lateEvents = await readEvents(record.artifactDir, record.lastEventSequence)
        if (!current() || lateEvents.length > 0) return
      } catch (error) {
        if (current())
          this.callbacks.activity({
            ...record,
            activityError: error instanceof Error ? error.message : String(error),
          })
        return
      }
      await this.finishUpdate(
        { ...record, revision: record.revision + 1 },
        { type: "interrupted" },
        current,
      )
      return
    }
    this.warnIfNotStarted(record)
  }
  private async finishUpdate(
    record: ChildRecord,
    outcome: Outcome,
    isCurrent: () => boolean,
  ): Promise<void> {
    const run = await readChildRun(record, "timestamp" in outcome ? outcome : undefined)
    if (!isCurrent()) return
    const next: ChildRecord = {
      ...record,
      runtime: run.runtime,
      usageAfterEntry: run.nextEntry,
      lastRequestContextTokens: run.lastRequestContextTokens ?? record.lastRequestContextTokens,
    }
    const header = `Subagent ${record.name} (${record.id})`
    let content: string
    // RPC Pi exits 0 for both parent stdin closure and child-initiated shutdown.
    // Never infer background success without an explicit event.
    if (
      outcome.type === "interrupted" ||
      (outcome.type === "exit" &&
        record.target?.kind === "background" &&
        (outcome.parentTeardown || (outcome.exitCode === 0 && !run.error)))
    ) {
      const status = outcome.type === "exit" ? ` with status ${outcome.exitCode}` : ""
      next.state = "interrupted"
      next.error = `${status ? "background" : "child"} process exited${status} before completion`
      content = `${header} was interrupted because its process exited${status} before completion.`
    } else if (outcome.type === "failed" || outcome.type === "rpcFailure") {
      next.state = "failed"
      next.error = outcome.error
      content = `${header} failed: ${next.error}`
    } else {
      next.report = outcome.type === "completed" ? outcome.report : undefined
      next.result = next.report?.summary ?? run.text
      next.error =
        run.error ??
        (outcome.type === "exit" && outcome.exitCode !== 0
          ? `Pi exited with status ${outcome.exitCode}`
          : undefined)
      if (next.error) {
        next.state = "failed"
        content = `${header} failed: ${next.error}`
      } else {
        next.state = "completed"
        run.runtime.submittedBy = run.submittedBy
        const body = next.report ? completionReportText(next.report) : next.result
        content = `${header} completed:\n\n${body ?? "(no assistant text)"}`
      }
    }
    this.callbacks.update(next, { type: "result", content }, run.records)
  }
  private warnIfNotStarted(record: ChildRecord): void {
    if (record.state !== "running" || record.activity) return
    const waited = Date.now() - record.startedAt
    if (waited < STARTUP_TIMEOUT_MS) return
    const key = `${record.id}:${record.runId ?? record.startedAt}`
    if (this.startupWarned.has(key)) return
    this.startupWarned.add(key)
    const script = record.runId
      ? launchScriptPath(record.artifactDir, record.runId)
      : join(record.artifactDir, "launch.sh")
    const terminal = record.target
      ? `${record.target.kind} target ${record.target.id}`
      : record.paneId
        ? `tmux pane ${record.paneId}`
        : "its terminal"
    this.callbacks.update(
      { ...record, revision: record.revision + 1 },
      {
        type: "ask",
        content: `Subagent ${record.name} (${record.id}) has not started ${Math.round(waited / 1000)}s after launch: its Pi session has reported no activity. The launch may be waiting on an interactive prompt or stuck before Pi loads. Inspect ${terminal}; launch script: ${script}`,
      },
    )
  }
}
