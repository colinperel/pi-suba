import { existsSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"
import type { ChildFlags } from "../shared/config.ts"
import { subaDirectory } from "../shared/paths.ts"
import type { CompletionReport, ChildActivity, ThinkingLevel } from "../shared/protocol.ts"
import { extractResult, type AssistantRoute, type RunStats } from "../shared/sessions.ts"
import type { AllowedToolPolicy } from "../shared/profiles.ts"
import type { TerminalTarget } from "../shared/terminal.ts"

export type RegistryState =
  | "launching"
  | "running"
  | "awaiting-parent"
  | "completed"
  | "failed"
  | "interrupted"
  | "orphaned"
export interface ResolvedLaunch {
  profile: string
  tools: AllowedToolPolicy
  loadContext: boolean
  loadSkills: boolean
  systemPrompt: "append" | "replace"
  autoComplete: boolean
  /** Absent in older records, which always allowed explicit completion. */
  allowDone?: boolean
  model?: string
  thinking?: ThinkingLevel
  /** Missing in records written before child flags existed. */
  flags?: ChildFlags
}
export interface ChildRuntime extends Partial<RunStats> {
  requested: Pick<ResolvedLaunch, "model" | "thinking">
  startedAt: number
  finishedAt: number
  elapsedMs: number
  submittedBy?: AssistantRoute
}
export interface ChildRecord {
  id: string
  revision: number
  state: RegistryState
  sessionFile: string
  artifactDir: string
  paneId?: string
  target?: TerminalTarget
  runId?: string
  name: string
  cwd: string
  profile: string
  resolvedLaunch: ResolvedLaunch
  lastEventSequence: number
  startedAt: number
  resultAfterEntry: number
  usageAfterEntry?: number
  runtime?: ChildRuntime
  report?: CompletionReport
  result?: string
  error?: string
  activity?: ChildActivity
  lastRequestContextTokens?: number
  activityError?: string
}

export function resolveStoredArtifactPaths(
  record: ChildRecord,
  root = subaDirectory(),
  exists: (path: string) => boolean = existsSync,
): ChildRecord {
  if (exists(record.artifactDir)) return record
  const stored = relative(root, record.artifactDir)
  if (
    !stored ||
    stored === ".." ||
    stored.startsWith(`..${sep}`) ||
    isAbsolute(stored) ||
    stored.split(sep).length !== 2
  )
    return record
  const artifactDir = join(root, "artifacts", stored)
  if (!exists(artifactDir)) return record
  const sessionRelative = relative(record.artifactDir, record.sessionFile)
  const sessionFile =
    sessionRelative === ".." ||
    sessionRelative.startsWith(`..${sep}`) ||
    isAbsolute(sessionRelative)
      ? record.sessionFile
      : join(artifactDir, sessionRelative)
  return { ...record, artifactDir, sessionFile }
}

export function restoreRegistry(entries: readonly unknown[]): Map<string, ChildRecord> {
  const records = new Map<string, ChildRecord>()
  for (const raw of entries) {
    const entry = raw as { type?: string; customType?: string; data?: unknown }
    if (
      entry.type !== "custom" ||
      entry.customType !== "suba-child" ||
      !entry.data ||
      typeof entry.data !== "object"
    )
      continue
    const record = structuredClone(entry.data) as ChildRecord & {
      placement?: unknown
      windowId?: unknown
      worktree?: unknown
    }
    delete record.placement
    delete record.windowId
    delete record.worktree
    if (!record.id || !Number.isInteger(record.revision)) continue
    const previous = records.get(record.id)
    if (!previous || record.revision > previous.revision)
      records.set(record.id, resolveStoredArtifactPaths(record))
  }
  return records
}

export function nextRevision(record: ChildRecord, patch: Partial<ChildRecord>): ChildRecord {
  return { ...record, ...patch, revision: record.revision + 1 }
}

export function isResumable(
  record: ChildRecord,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return !isLive(record) && exists(record.cwd)
}

export function isLive(record: ChildRecord): boolean {
  return (
    record.state === "launching" || record.state === "running" || record.state === "awaiting-parent"
  )
}

function fallbackModelSpec(record: ChildRecord): string | undefined {
  if (record.activity?.provider && record.activity?.model) {
    return `${record.activity.provider}/${record.activity.model}`
  }
  return record.resolvedLaunch.model
}

export async function readChildRun(
  record: ChildRecord,
  event?: { timestamp?: number; report?: CompletionReport; toolCallId?: string },
) {
  const { startedAt, resolvedLaunch, resultAfterEntry, usageAfterEntry = resultAfterEntry } = record
  const finishedAt =
    typeof event?.timestamp === "number" && event.timestamp >= startedAt
      ? event.timestamp
      : Date.now()
  const runtime: ChildRuntime = {
    requested: { model: resolvedLaunch.model, thinking: resolvedLaunch.thinking },
    startedAt,
    finishedAt,
    elapsedMs: Math.max(0, finishedAt - startedAt),
  }
  let result: Awaited<ReturnType<typeof extractResult>>
  try {
    result = await extractResult(record.sessionFile, resultAfterEntry, {
      usageAfterEntry,
      fallbackModel: fallbackModelSpec(record),
      report: event?.report,
      toolCallId: event?.toolCallId,
    })
  } catch {
    // Missing session evidence must not block delivery of a terminal event.
    result = { records: [], nextEntry: usageAfterEntry }
  }
  return { ...result, runtime: { ...runtime, ...result.stats } }
}
