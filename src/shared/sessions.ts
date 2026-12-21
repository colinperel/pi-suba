import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { Usage } from "@earendil-works/pi-ai"
import { requestContextTokens } from "./context-tokens.ts"
import { THINKING_LEVELS, type CompletionReport, type ThinkingLevel } from "./protocol.ts"

interface Entry {
  type: string
  id?: string
  provider?: string
  model?: string
  modelId?: string
  usage?: unknown
  message?: {
    role?: string
    provider?: string
    model?: string
    responseModel?: string
    thinkingLevel?: ThinkingLevel
    providerThinkingLevel?: string
    usage?: unknown
    content?: unknown
    stopReason?: string
    errorMessage?: string
  }
  [key: string]: unknown
}

export interface SessionUsageRecord {
  provider: string
  model: string
  usage: Usage
}

export interface AssistantRoute {
  provider: string
  model: string
  responseModel?: string
  thinking?: ThinkingLevel
  providerThinkingLevel?: string
}

export interface RunStats {
  turns: number
  compactions: number
  routeSwitches: number
  lastAssistant?: AssistantRoute
  usage?: Usage
}

interface SessionResult {
  records: SessionUsageRecord[]
  nextEntry: number
  stats?: RunStats
  text?: string
  error?: string
  submittedBy?: AssistantRoute
  lastRequestContextTokens?: number
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

function normalizeUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const value = raw as Record<string, unknown>
  const input = nonNegativeNumber(value.input)
  const output = nonNegativeNumber(value.output)
  const cacheRead = nonNegativeNumber(value.cacheRead)
  const cacheWrite = nonNegativeNumber(value.cacheWrite)
  const cacheWrite1h = optionalNonNegativeNumber(value.cacheWrite1h)
  const reasoning = optionalNonNegativeNumber(value.reasoning)
  const imageOutput = optionalNonNegativeNumber(value.imageOutput)
  const tokenSum = input + output + cacheRead + cacheWrite
  const totalTokens = optionalNonNegativeNumber(value.totalTokens) ?? tokenSum
  const rawCost = value.cost
  let cost: Usage["cost"]
  if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) {
    cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: rawCost }
  } else if (rawCost && typeof rawCost === "object") {
    const c = rawCost as Record<string, unknown>
    const cInput = nonNegativeNumber(c.input)
    const cOutput = nonNegativeNumber(c.output)
    const cCacheRead = nonNegativeNumber(c.cacheRead)
    const cCacheWrite = nonNegativeNumber(c.cacheWrite)
    const cTotal = optionalNonNegativeNumber(c.total) ?? cInput + cOutput + cCacheRead + cCacheWrite
    const totalFromProvider =
      typeof c.totalFromProvider === "boolean" ? c.totalFromProvider : undefined
    cost = {
      input: cInput,
      output: cOutput,
      cacheRead: cCacheRead,
      cacheWrite: cCacheWrite,
      total: cTotal,
      ...(totalFromProvider !== undefined ? { totalFromProvider } : {}),
    }
  } else {
    cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
  if (totalTokens === 0 && tokenSum === 0 && cost.total === 0) return undefined
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(imageOutput !== undefined ? { imageOutput } : {}),
    totalTokens,
    cost,
  }
}

function parseModelFallback(modelSpec?: string): { provider?: string; model?: string } {
  if (!modelSpec) return {}
  const slash = modelSpec.indexOf("/")
  if (slash <= 0 || slash === modelSpec.length - 1) return {}
  return { provider: modelSpec.slice(0, slash), model: modelSpec.slice(slash + 1) }
}

function addUsage(target: Usage, delta: Usage): void {
  target.input += delta.input
  target.output += delta.output
  target.cacheRead += delta.cacheRead
  target.cacheWrite += delta.cacheWrite
  if (target.cacheWrite1h !== undefined || delta.cacheWrite1h !== undefined) {
    target.cacheWrite1h = (target.cacheWrite1h ?? 0) + (delta.cacheWrite1h ?? 0)
  }
  if (target.reasoning !== undefined || delta.reasoning !== undefined) {
    target.reasoning = (target.reasoning ?? 0) + (delta.reasoning ?? 0)
  }
  if (target.imageOutput !== undefined || delta.imageOutput !== undefined) {
    target.imageOutput = (target.imageOutput ?? 0) + (delta.imageOutput ?? 0)
  }
  target.totalTokens += delta.totalTokens
  target.cost.input += delta.cost.input
  target.cost.output += delta.cost.output
  target.cost.cacheRead += delta.cost.cacheRead
  target.cost.cacheWrite += delta.cost.cacheWrite
  target.cost.total += delta.cost.total
  if (target.cost.totalFromProvider !== undefined || delta.cost.totalFromProvider !== undefined) {
    target.cost.totalFromProvider =
      target.cost.totalFromProvider === true && delta.cost.totalFromProvider === true
  }
}

type Message = NonNullable<Entry["message"]>

function routeId(value: unknown): string | undefined {
  const id = nonEmptyString(value)
  return id && !/[\s\p{Cc}]/u.test(id) ? id : undefined
}

// Selection and billing fallbacks are not evidence of who answered.
function assistantRoute(message: Message): AssistantRoute | undefined {
  const provider = routeId(message.provider)
  const model = routeId(message.model)
  if (!provider || !model) return undefined
  const thinking = message.thinkingLevel
  return {
    provider,
    model,
    responseModel: routeId(message.responseModel),
    thinking: thinking && THINKING_LEVELS.includes(thinking) ? thinking : undefined,
    providerThinkingLevel: routeId(message.providerThinkingLevel),
  }
}

function submittedReport(message: Message, report: CompletionReport, toolCallId?: string): boolean {
  if (!Array.isArray(message.content)) return false
  return message.content.some((part) => {
    if (part?.type !== "toolCall" || part.name !== "suba_done") return false
    if (toolCallId !== undefined) return !!nonEmptyString(toolCallId) && part.id === toolCallId
    // Older events lack the accepted call ID. Require the same report, not just a tool name.
    return (
      part.arguments?.summary === report.summary &&
      JSON.stringify(part.arguments.artifacts) === JSON.stringify(report.artifacts)
    )
  })
}

export async function extractResult(
  path: string,
  afterEntry = 0,
  {
    usageAfterEntry = afterEntry,
    fallbackModel,
    report,
    toolCallId,
  }: {
    usageAfterEntry?: number
    fallbackModel?: string
    report?: CompletionReport
    toolCallId?: string
  } = {},
): Promise<SessionResult> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { records: [], nextEntry: usageAfterEntry }
    }
    throw error
  }
  const lines = raw.split("\n").filter(Boolean)
  const fallback = parseModelFallback(fallbackModel)
  let currentProvider = fallback.provider
  let currentModel = fallback.model
  const grouped = new Map<string, SessionUsageRecord>()
  const stats: RunStats = { turns: 0, routeSwitches: 0, compactions: 0 }
  const result: SessionResult = { records: [], nextEntry: usageAfterEntry, stats }
  let reportMatched = false
  let parsedLines = 0

  const observeAssistant = (message: Message) => {
    const route = assistantRoute(message)
    const previous = stats.lastAssistant
    if (
      route &&
      previous &&
      (previous.provider !== route.provider ||
        (previous.responseModel ?? previous.model) !== (route.responseModel ?? route.model))
    )
      stats.routeSwitches++
    stats.turns++
    stats.lastAssistant = route
    result.lastRequestContextTokens =
      requestContextTokens(message) ?? result.lastRequestContextTokens

    const successful =
      message.stopReason === undefined ||
      message.stopReason === "stop" ||
      message.stopReason === "toolUse"
    if (report) {
      if (successful && submittedReport(message, report, toolCallId)) {
        // Repeated legacy submissions of identical reports are ambiguous.
        result.submittedBy = reportMatched ? undefined : route
        reportMatched = true
      }
    } else if (message.stopReason === "error") {
      result.error = nonEmptyString(message.errorMessage) ?? "provider request failed"
      result.text = undefined
      result.submittedBy = undefined
    } else {
      const text = assistantText(message)
      if (!text) return
      result.text = text
      result.error = undefined
      result.submittedBy = successful ? route : undefined
    }
  }

  for (let index = 0; index < lines.length; index++) {
    let entry: Entry
    try {
      entry = JSON.parse(lines[index]!) as Entry
    } catch {
      // Stop before a trailing partial line so a later read can still pick it up.
      if (index === lines.length - 1) break
      parsedLines = index + 1
      continue
    }
    parsedLines = index + 1

    if (!entry || typeof entry !== "object") continue
    if (index >= afterEntry && entry.type === "compaction") stats.compactions++
    if (entry.type === "model_change") {
      const nextProvider = nonEmptyString(entry.provider)
      const nextModel = nonEmptyString(entry.modelId)
      if (nextProvider) currentProvider = nextProvider
      if (nextModel) currentModel = nextModel
      continue
    }

    let rawUsage: unknown
    let provider: string | undefined
    let model: string | undefined

    if (entry.type === "message" && entry.message) {
      if (entry.message.role === "assistant") {
        const msgProvider = nonEmptyString(entry.message.provider)
        const msgModel = nonEmptyString(entry.message.model)
        const msgResponseModel = nonEmptyString(entry.message.responseModel)
        if (msgProvider) currentProvider = msgProvider
        if (msgModel) currentModel = msgModel
        provider = msgProvider ?? currentProvider
        model = msgResponseModel ?? msgModel ?? currentModel
        rawUsage = entry.message.usage
        if (index >= afterEntry) observeAssistant(entry.message)
      } else if (entry.message.role === "toolResult" && entry.message.usage) {
        const explicitProvider = nonEmptyString(entry.message.provider)
        const explicitModel =
          nonEmptyString(entry.message.responseModel) ?? nonEmptyString(entry.message.model)
        if (explicitProvider || explicitModel) {
          provider = explicitProvider ?? "unknown"
          model = explicitModel ?? "unknown"
        } else {
          provider = "tools"
          model = "summaries"
        }
        rawUsage = entry.message.usage
      }
    } else if (entry.type === "usage" && entry.usage) {
      provider = nonEmptyString(entry.provider) ?? "unknown"
      model = nonEmptyString(entry.model) ?? "unknown"
      rawUsage = entry.usage
    } else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
      const explicitProvider = nonEmptyString(entry.provider)
      const explicitModel = nonEmptyString(entry.model)
      if (explicitProvider || explicitModel) {
        provider = explicitProvider ?? "unknown"
        model = explicitModel ?? "unknown"
      } else {
        provider = "tools"
        model = "summaries"
      }
      rawUsage = entry.usage
    }

    if (index < Math.min(afterEntry, usageAfterEntry) || !rawUsage) continue
    const usage = normalizeUsage(rawUsage)
    if (!usage) continue
    // A resume can still owe usage from before this run, but never include it in run totals.
    if (index >= afterEntry) {
      if (stats.usage) addUsage(stats.usage, usage)
      else stats.usage = structuredClone(usage)
    }
    if (index < usageAfterEntry) continue
    const resolvedProvider = provider ?? "unknown"
    const resolvedModel = model ?? "unknown"
    const key = `${resolvedProvider}\0${resolvedModel}`
    const existing = grouped.get(key)
    if (existing) {
      addUsage(existing.usage, usage)
    } else {
      grouped.set(key, { provider: resolvedProvider, model: resolvedModel, usage })
    }
  }

  result.records = [...grouped.values()]
  result.nextEntry = Math.max(usageAfterEntry, parsedLines)
  return result
}

export async function seedSession(
  path: string,
  cwd: string,
  parentSession?: string,
  entries: Entry[] = [],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const header = {
    type: "session",
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd,
    ...(parentSession ? { parentSession } : {}),
  }
  await writeFile(
    path,
    [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    { encoding: "utf8", mode: 0o600 },
  )
}

export function forkEntries(entries: Entry[]): Entry[] {
  const active = [...entries]
  for (let index = active.length - 1; index >= 0; index--) {
    if (active[index]?.type === "message" && active[index]?.message?.role === "user")
      return active.slice(0, index)
  }
  return active
}

export async function countSessionEntries(path: string): Promise<number> {
  const raw = await readFile(path, "utf8")
  return raw.split("\n").filter(Boolean).length
}

export function assistantText(message: Message): string {
  const content = Array.isArray(message.content) ? message.content : []
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        part?.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("\n")
    .trim()
}
