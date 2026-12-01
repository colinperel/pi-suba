import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadProfiles, parseProfile, TOOL_POLICIES } from "../src/shared/profiles.ts"

describe("profiles", () => {
  it("parses frontmatter and body", () => {
    const profile = parseProfile(
      `---\nname: explore\ntools: read,bash\nload-context: false\nload-skills: false\nsystem-prompt: replace\nauto-complete: false\nthinking: low\n---\n\nExplore.\n`,
      "file",
    )
    expect(profile).toMatchObject({
      name: "explore",
      tools: "read-only",
      loadContext: false,
      loadSkills: false,
      systemPrompt: "replace",
      autoComplete: false,
      thinking: "low",
      body: "Explore.",
    })
    expect(TOOL_POLICIES[profile.tools]).toEqual(["read", "bash"])
  })
  it("parses child flags", () =>
    expect(
      parseProfile('---\nflags:\n  service-tier: "off"\n  plan: false\n---\n', "x").flags,
    ).toEqual({ "service-tier": "off", plan: false }))
  it("reads frontmatter with Pi's parser, including CRLF", () =>
    expect(parseProfile("---\r\nflags: {service-tier: off}\r\n---\r\nbody", "x")).toMatchObject({
      flags: { "service-tier": "off" },
      body: "body",
    }))
  it("rejects non-mapping flags", () => {
    for (const flags of ["!!set {a}", "[a]", "x"])
      expect(() => parseProfile(`---\nflags: ${flags}\n---\n`, "x")).toThrow(
        "flags must be a mapping",
      )
  })
  it("uses filename fallback", () => expect(parseProfile("Prompt", "review").name).toBe("review"))
  it("rejects a non-boolean allow-done", () => {
    expect(() => parseProfile('---\nallow-done: "false"\n---\n', "x")).toThrow(
      "allow-done must be a boolean",
    )
  })
  it("rejects arbitrary tools and keys", () => {
    expect(() => parseProfile("---\ntools: read,write\n---\n", "x")).toThrow(
      "unsupported tools policy",
    )
    expect(() => parseProfile("---\nunknown: yes\n---\n", "x")).toThrow("unsupported profile key")
  })
  it("omits the built-in default profile only when custom profiles exist and requested", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-suba-profiles-"))
    try {
      await mkdir(join(dir, "sub"))
      expect([...(await loadProfiles(dir, { includeBuiltinDefault: false })).keys()]).toEqual([
        "default",
      ])
      expect([
        ...(await loadProfiles(join(dir, "missing"), { includeBuiltinDefault: false })).keys(),
      ]).toEqual(["default"])
      await writeFile(join(dir, "worker.md"), "Implement.\n")
      await writeFile(join(dir, "explorer.md"), "Explore.\n")
      expect([...(await loadProfiles(dir, { includeBuiltinDefault: false })).keys()]).toEqual([
        "explorer",
        "worker",
      ])
      expect([...(await loadProfiles(dir, { includeBuiltinDefault: true })).keys()]).toEqual([
        "default",
        "explorer",
        "worker",
      ])
      await writeFile(join(dir, "default.md"), "Custom default.\n")
      const withExplicit = await loadProfiles(dir, { includeBuiltinDefault: false })
      expect([...withExplicit.keys()]).toEqual(["default", "explorer", "worker"])
      expect(withExplicit.get("default")?.body).toBe("Custom default.\n")
      await writeFile(join(dir, "dup.md"), "---\nname: default\n---\nDuplicate.\n")
      await expect(loadProfiles(dir, { includeBuiltinDefault: false })).rejects.toThrow(
        "duplicate profile name: default",
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
