import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { Usage } from "@earendil-works/pi-ai"
import { latestRequestContextTokens } from "./context-tokens.ts"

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

export interface ExtractedSessionUsage {
  records: SessionUsageRecord[]
  nextEntry: number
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

export async function extractSessionUsage(
  path: string,
  afterEntry = 0,
  fallbackModel?: string,
): Promise<ExtractedSessionUsage> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { records: [], nextEntry: afterEntry }
    }
    throw error
  }
  const lines = raw.split("\n").filter(Boolean)
  const fallback = parseModelFallback(fallbackModel)
  let currentProvider = fallback.provider
  let currentModel = fallback.model
  const grouped = new Map<string, SessionUsageRecord>()
  let parsedLines = 0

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

    if (index < afterEntry || !rawUsage) continue
    const usage = normalizeUsage(rawUsage)
    if (!usage) continue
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

  return {
    records: [...grouped.values()],
    nextEntry: Math.max(afterEntry, parsedLines),
  }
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

export async function extractResult(
  path: string,
  afterEntry = 0,
): Promise<{ text?: string; error?: string; lastRequestContextTokens?: number }> {
  const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean).slice(afterEntry)
  const entries = lines.map((line) => JSON.parse(line) as Entry)
  const tokens = latestRequestContextTokens(entries)
  const context = tokens === undefined ? {} : { lastRequestContextTokens: tokens }
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index]?.message
    if (entries[index]?.type !== "message" || message?.role !== "assistant") continue
    if (message.stopReason === "error")
      return { ...context, error: message.errorMessage || "provider request failed" }
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .filter(
        (part): part is { type: "text"; text: string } =>
          !!part &&
          typeof part === "object" &&
          (part as { type?: string }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text)
      .join("\n")
      .trim()
    if (text) return { ...context, text }
  }
  return context
}
