import { validateToolArguments } from "@earendil-works/pi-ai"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import {
  childTools,
  invocation,
  launchParametersSchema,
  launchScript,
  launchToolDescription,
  parseQualifiedModel,
} from "../src/parent/tools.ts"
import { parseConfig } from "../src/shared/config.ts"
import { BUILTIN_DEFAULT_PROFILE, type Profile } from "../src/shared/profiles.ts"

const exec = promisify(execFile)

const originalExecutable = process.env.SUBA_PI_EXECUTABLE

afterEach(() => {
  if (originalExecutable === undefined) delete process.env.SUBA_PI_EXECUTABLE
  else process.env.SUBA_PI_EXECUTABLE = originalExecutable
})

describe("child launch validation", () => {
  it.each([false, true])("rejects placement overrides with multiple profiles %s", (multiple) => {
    const profiles = new Map([["default", BUILTIN_DEFAULT_PROFILE]])
    if (multiple) profiles.set("review", { ...BUILTIN_DEFAULT_PROFILE, name: "review" })
    const tool = { name: "suba", description: "", parameters: launchParametersSchema(profiles) }
    for (const type of ["split", "window", "shared-window"]) {
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "call",
          name: "suba",
          arguments: { name: "child", task: "work", placement: { type } },
        }),
      ).toThrow("Validation failed")
    }
  })
  it("uses the deterministic executable override", () => {
    process.env.SUBA_PI_EXECUTABLE = "./test/fixtures/fake-pi"
    expect(invocation()).toBe(`'${process.cwd()}/test/fixtures/fake-pi'`)
  })
  it.each([
    { autoComplete: true, extra: [] },
    { autoComplete: false, extra: ["process"] },
  ])("selects extension tools for autoComplete=$autoComplete", ({ autoComplete, extra }) => {
    const config = parseConfig({
      childTools: ["lookup", "read"],
      manualCompletionTools: ["process"],
    })
    expect(childTools({ tools: "read-only", autoComplete }, config)).toEqual([
      "read",
      "bash",
      "lookup",
      ...extra,
      "suba_done",
      "suba_notify",
      "suba_ask",
    ])
  })
  it("removes suba_done even when configured as an extra tool", () => {
    const config = parseConfig({ childTools: ["suba_done"], manualCompletionTools: ["process"] })
    expect(
      childTools({ tools: "read-only", autoComplete: false, allowDone: false }, config),
    ).toEqual(["read", "bash", "process", "suba_notify", "suba_ask"])
  })
  it("requires fully qualified model identifiers", () => {
    expect(parseQualifiedModel("openai-codex/gpt-5.6-sol")).toEqual({
      provider: "openai-codex",
      modelId: "gpt-5.6-sol",
    })
    expect(() => parseQualifiedModel("gpt-5.3-codex")).toThrow("fully qualified")
    expect(() => parseQualifiedModel("openai-codex/")).toThrow("fully qualified")
  })
  it("hides profile selection when only the default profile exists", () => {
    const profiles = new Map([["default", BUILTIN_DEFAULT_PROFILE]])
    expect(launchParametersSchema(profiles).properties).not.toHaveProperty("profile")
    expect(launchToolDescription(profiles)).not.toContain("Available profiles")
  })
  it("guides parallel worktree launches through serialized merge approval", () => {
    const profiles = new Map([["default", BUILTIN_DEFAULT_PROFILE]])
    const description = launchToolDescription(profiles)
    expect(description).toContain("create a linked git worktree first and pass it as cwd")
    expect(description).toContain("read-only tasks need none")
    expect(description).toContain("skills enabled and the merge skill available")
    expect(description).toContain("autoComplete: false")
    expect(description).toContain("allowDone: false")
    expect(description).toContain("one at a time by sending /skill:merge via suba_send")
    expect(description).toContain("instructions appended after a space, not a newline")
    expect(description).toContain("use suba_ask to report success or a blocker, then wait")
    expect(description).toContain("verify integration and call suba_finish")
    expect(description).toContain("Leave blocked children open")
    expect(launchParametersSchema(profiles).properties).not.toHaveProperty("worktree")
  })
  it("enumerates profile selection when multiple profiles exist", () => {
    const reviewer: Profile = { ...BUILTIN_DEFAULT_PROFILE, name: "reviewer" }
    const profiles = new Map([
      ["default", BUILTIN_DEFAULT_PROFILE],
      ["reviewer", reviewer],
    ])
    const schema = launchParametersSchema(profiles)
    const properties = schema.properties as Record<string, unknown>
    expect(properties).toHaveProperty("profile")
    expect(properties.profile).toMatchObject({
      enum: ["default", "reviewer"],
    })
    expect(launchToolDescription(profiles)).toContain("Available profiles: default, reviewer")
  })
  it("runs the child process in its requested working directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-suba-launch-"))
    const cwd = join(root, "child cwd")
    const artifactDir = join(root, "artifacts")
    const scriptPath = join(artifactDir, "launch.sh")
    await mkdir(cwd)
    await mkdir(artifactDir)
    process.env.SUBA_PI_EXECUTABLE = process.execPath
    await writeFile(
      scriptPath,
      launchScript(["-e", "process.stdout.write(process.cwd())"], {}, artifactDir, cwd),
      { mode: 0o700 },
    )
    await chmod(scriptPath, 0o700)
    try {
      expect(await realpath((await exec(scriptPath)).stdout)).toBe(await realpath(cwd))
      expect((await readFile(join(artifactDir, "process-exit"), "utf8")).trim()).toBe("0")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
