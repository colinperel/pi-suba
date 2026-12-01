import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { agentDirectory, subaDirectory } from "./paths.ts"
import { THINKING_LEVELS, type ThinkingLevel } from "./protocol.ts"

/** Extension CLI flags for children: string values, or booleans (true passes, false omits). */
export type ChildFlags = Record<string, string | boolean>

export interface SubaConfig {
  defaultProfile: string
  model?: string
  thinking?: ThinkingLevel
  autoComplete: boolean
  allowDone: boolean
  childExtensions: string[]
  manualCompletionExtensions: string[]
  providerExtensions: Record<string, string[]>
  childTools: string[]
  manualCompletionTools: string[]
  childFlags: ChildFlags
  activity: { pollMs: number; maxRows: number }
}

export const DEFAULT_CONFIG: SubaConfig = {
  defaultProfile: "default",
  autoComplete: true,
  allowDone: true,
  childExtensions: [],
  manualCompletionExtensions: [],
  providerExtensions: {},
  childTools: [],
  manualCompletionTools: [],
  childFlags: {},
  activity: { pollMs: 500, maxRows: 8 },
}

const ROOT_KEYS = new Set([
  "defaultProfile",
  "model",
  "thinking",
  "autoComplete",
  "allowDone",
  "childExtensions",
  "manualCompletionExtensions",
  "providerExtensions",
  "childTools",
  "manualCompletionTools",
  "childFlags",
  "activity",
  // Obsolete layout keys are accepted but never read or returned.
  "placement",
  "sharedWindowName",
])

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}
function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label} must be a non-empty string`)
  return value
}
function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`)
  return value
}
function integer(value: unknown, label: string, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`)
  }
  return value as number
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value.map((item, index) => string(item, `${label}[${index}]`).trim())
}

function uniqueStrings(value: unknown, label: string): string[] {
  const result = stringArray(value, label)
  if (new Set(result).size !== result.length)
    throw new Error(`${label} must not contain duplicates`)
  return result
}

function providerExtensions(value: unknown): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(object(value, "providerExtensions")).map(([provider, sources]) => [
      string(provider, "providerExtensions provider name"),
      stringArray(sources, `providerExtensions.${provider}`),
    ]),
  )
}

function toolNames(value: unknown, label: string): string[] {
  const result = uniqueStrings(value, label)
  for (const [index, name] of result.entries())
    if (name.includes(",") || /\s/.test(name))
      throw new Error(`${label}[${index}] must be a single tool name`)
  return result
}

/** Whether a process argument carries `text` unchanged: no NUL, no lone surrogate. */
function representable(text: string): boolean {
  // With the u flag, \p{Cs} matches only unpaired surrogates.
  return !text.includes("\0") && !/\p{Cs}/u.test(text)
}

export function parseChildFlags(value: unknown, label: string): ChildFlags {
  const input = object(value, label)
  // fromEntries defines own properties, so names such as __proto__ survive.
  return Object.fromEntries(
    Object.entries(input).map(([name, flag]) => {
      // Pi splits --name=value at the first "=", so only such names are ambiguous.
      if (name.includes("=") || !representable(name))
        throw new Error(`${label} has an invalid flag name: ${JSON.stringify(name)}`)
      if (typeof flag !== "boolean" && typeof flag !== "string")
        throw new Error(`${label}.${name} must be a string or boolean`)
      if (typeof flag === "string" && !representable(flag))
        throw new Error(`${label}.${name} cannot be passed as a process argument`)
      return [name, flag]
    }),
  )
}

/** Pi CLI arguments for child flags; `--name=value` keeps values from taking the next argument. */
export function childFlagArgs(flags: ChildFlags): string[] {
  return Object.entries(flags).flatMap(([name, value]) =>
    value === false ? [] : [`--${name}=${value === true ? "true" : value}`],
  )
}

export function resolveChildExtensionSource(source: string, agentDir = agentDirectory()): string {
  if (source === "~") return homedir()
  if (source.startsWith("~/")) return resolve(homedir(), source.slice(2))
  if (isAbsolute(source)) return source
  if (source.startsWith(".")) return resolve(agentDir, source)
  return source
}

export function parseConfig(value: unknown): SubaConfig {
  const input = object(value, "configuration")
  for (const key of Object.keys(input))
    if (!ROOT_KEYS.has(key)) throw new Error(`configuration has unsupported key: ${key}`)
  const activityInput = input.activity === undefined ? {} : object(input.activity, "activity")
  for (const key of Object.keys(activityInput))
    if (!["pollMs", "maxRows"].includes(key))
      throw new Error(`activity has unsupported key: ${key}`)
  const thinking =
    input.thinking === undefined ? undefined : (string(input.thinking, "thinking") as ThinkingLevel)
  if (thinking && !THINKING_LEVELS.includes(thinking))
    throw new Error(`thinking is invalid: ${thinking}`)
  return {
    defaultProfile:
      input.defaultProfile === undefined
        ? DEFAULT_CONFIG.defaultProfile
        : string(input.defaultProfile, "defaultProfile"),
    model: input.model === undefined ? undefined : string(input.model, "model"),
    thinking,
    autoComplete:
      input.autoComplete === undefined
        ? DEFAULT_CONFIG.autoComplete
        : boolean(input.autoComplete, "autoComplete"),
    allowDone:
      input.allowDone === undefined
        ? DEFAULT_CONFIG.allowDone
        : boolean(input.allowDone, "allowDone"),
    providerExtensions:
      input.providerExtensions === undefined ? {} : providerExtensions(input.providerExtensions),
    childExtensions:
      input.childExtensions === undefined
        ? [...DEFAULT_CONFIG.childExtensions]
        : uniqueStrings(input.childExtensions, "childExtensions"),
    manualCompletionExtensions:
      input.manualCompletionExtensions === undefined
        ? [...DEFAULT_CONFIG.manualCompletionExtensions]
        : uniqueStrings(input.manualCompletionExtensions, "manualCompletionExtensions"),
    childTools:
      input.childTools === undefined
        ? [...DEFAULT_CONFIG.childTools]
        : toolNames(input.childTools, "childTools"),
    manualCompletionTools:
      input.manualCompletionTools === undefined
        ? [...DEFAULT_CONFIG.manualCompletionTools]
        : toolNames(input.manualCompletionTools, "manualCompletionTools"),
    childFlags:
      input.childFlags === undefined ? {} : parseChildFlags(input.childFlags, "childFlags"),
    activity: {
      pollMs:
        activityInput.pollMs === undefined
          ? DEFAULT_CONFIG.activity.pollMs
          : integer(activityInput.pollMs, "activity.pollMs", 100, 60_000),
      maxRows:
        activityInput.maxRows === undefined
          ? DEFAULT_CONFIG.activity.maxRows
          : integer(activityInput.maxRows, "activity.maxRows", 1, 100),
    },
  }
}

export async function loadConfig(path = join(subaDirectory(), "config.json")): Promise<SubaConfig> {
  try {
    return parseConfig(JSON.parse(await readFile(path, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_CONFIG)
    throw new Error(
      `Cannot load ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
