import { execFileSync, execSync, type ExecSyncOptions } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const ROOT = join(import.meta.dirname, "../..")
const { runReleasePreflight } = createRequire(import.meta.url)(join(ROOT, "scripts/release-preflight.cjs"))
const VERSION = "1.0.0-alpha.1"
const olderEntry = { version: "1.0.0-alpha.0", changes: ["The previous release."] }
const releaseEntry = { version: VERSION, changes: ["Keep the release check useful."] }
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }

describe("release preflight's branch changelog", { timeout: 30_000 }, () => {
  let root: string

  function git(...args: string[]) {
    return execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim()
  }

  function write(file: string, content: unknown) {
    writeFileSync(join(root, file), typeof content === "string" ? content : `${JSON.stringify(content)}\n`)
  }

  function commit(message: string) {
    git("add", ".")
    git("commit", "--quiet", "-m", message)
  }

  function addRelease() {
    write("changelog.json", { versions: [releaseEntry, olderEntry] })
    commit("Document this release")
  }

  function check() {
    return runReleasePreflight({ baseRef: "main" }, {
      packageRoot: root,
      packageJsonPath: join(root, "package.json"),
      changelogPath: join(root, "changelog.json"),
      execSyncImpl: (command: string, options: ExecSyncOptions = {}) => {
        if (command.startsWith("npm view ")) return ""
        if (command === "npm audit --json") return '{"vulnerabilities":{}}'
        return execSync(command, { ...options, cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).toString()
      },
    })
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "friends-release-preflight-"))
    mkdirSync(join(root, "src"))
    mkdirSync(join(root, ".github/workflows"), { recursive: true })
    write(".github/workflows/coverage.yml", readFileSync(join(ROOT, ".github/workflows/coverage.yml"), "utf8"))
    write("package.json", {
      version: VERSION,
      engines: { "ouro-v2": ">=2.0.30" },
      repository: { url: "git+https://github.com/ourostack/friends.git" },
    })
    write("package-lock.json", { version: VERSION, packages: { "": { version: VERSION } } })
    write("changelog.json", { versions: [olderEntry] })
    write("record-format.json", {})
    write("src/example.ts", "export const value = 1\n")
    git("init", "--quiet", "--initial-branch=main")
    git("config", "user.name", "Release test")
    git("config", "user.email", "release-test@example.invalid")
    git("config", "commit.gpgsign", "false")
    git("config", "core.hooksPath", "/dev/null")
    commit("Base")
    git("checkout", "--quiet", "-b", "release")
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("accepts a branch-added entry after later wording and source-only fixes", () => {
    addRelease()
    write("changelog.json", { versions: [{ ...releaseEntry, changes: ["A clearer description."] }, olderEntry] })
    commit("Reword this release")
    write("src/example.ts", "export const value = 2\n")
    commit("Follow-up source fix")

    expect(check()).toMatchObject({ ok: true, errors: [] })
  })

  it.each(["modified", "untracked"])("accepts an uncommitted %s source fix after a committed entry", (kind) => {
    addRelease()
    const file = kind === "modified" ? "src/example.ts" : "src/new.ts"
    write(file, "export const value = 2\n")

    expect(check()).toMatchObject({ ok: true, errors: [], changedFiles: expect.arrayContaining([file]) })
  })

  it("accepts a new entry still in the working tree after a committed source fix", () => {
    write("src/example.ts", "export const value = 2\n")
    commit("Source fix")
    write("changelog.json", { versions: [releaseEntry, olderEntry] })

    expect(check()).toMatchObject({ ok: true, errors: [] })
  })

  it.each(["unchanged", "reworded", "older-entry-edited"])("rejects a %s existing entry even when its version is unpublished", (kind) => {
    git("checkout", "--quiet", "main")
    write("changelog.json", { versions: [releaseEntry, olderEntry] })
    commit("Existing release")
    git("checkout", "--quiet", "-B", "release", "main")
    write("src/example.ts", "export const value = 2\n")
    if (kind === "reworded") {
      write("changelog.json", { versions: [{ ...releaseEntry, changes: ["Different wording."] }, olderEntry] })
    } else if (kind === "older-entry-edited") {
      write("changelog.json", { versions: [releaseEntry, { ...olderEntry, changes: ["Different old wording."] }] })
    }
    commit("Source fix without a new release")

    const result = check()
    expect(result.ok).toBe(false)
    expect(result.errors).toContain(
      `changelog entry for version ${VERSION} already exists at the branch base. Releasable implementation changes need a new release entry.\n` +
      'Run npm run release:bump -- --version <next-version> --change "Describe this release."',
    )
  })

  it("rejects implementation changes with no entry for the current release", () => {
    write("src/example.ts", "export const value = 2\n")
    commit("Source fix without an entry")

    const result = check()
    expect(result.ok).toBe(false)
    expect(result.errors.join("\n")).toContain(`no changelog entry for version ${VERSION}`)
  })

  it("requires the current release to be the top entry", () => {
    write("changelog.json", { versions: [olderEntry, releaseEntry] })
    write("src/example.ts", "export const value = 2\n")
    commit("Misplaced release entry")

    const result = check()
    expect(result.ok).toBe(false)
    expect(result.errors.join("\n")).toContain("must be the top changelog entry")
  })

  it("compares with the merge base rather than an independently advanced base tip", () => {
    addRelease()
    write("src/example.ts", "export const value = 2\n")
    commit("Follow-up source fix")
    git("checkout", "--quiet", "main")
    write("changelog.json", { versions: [releaseEntry, olderEntry] })
    commit("Another branch documents the same version")
    git("checkout", "--quiet", "release")

    expect(check()).toMatchObject({ ok: true, errors: [] })

    git("merge", "--quiet", "--no-ff", "main", "-m", "CI merge")
    expect(check().ok).toBe(false)
  })

  it("accepts a branch's first changelog when the base has none", () => {
    git("checkout", "--quiet", "main")
    git("rm", "--quiet", "changelog.json")
    commit("Base without a changelog")
    git("checkout", "--quiet", "-B", "release", "main")
    addRelease()
    write("src/example.ts", "export const value = 2\n")
    commit("Follow-up source fix")

    expect(check()).toMatchObject({ ok: true, errors: [] })
  })

  it("skips freshness for test-only changes with an existing release entry", () => {
    git("checkout", "--quiet", "main")
    write("changelog.json", { versions: [releaseEntry, olderEntry] })
    commit("Existing release")
    git("checkout", "--quiet", "-B", "release", "main")
    mkdirSync(join(root, "src/__tests__"))
    write("src/__tests__/example.test.ts", "export {}\n")
    commit("Test-only change")

    expect(check()).toMatchObject({
      ok: true,
      errors: [],
      messages: expect.arrayContaining(["changelog freshness: skipped (no releasable implementation paths)"]),
    })
  })

  it.each([[], [""], ["   "], [42]].map((changes) => ({ changes })))("rejects empty or invalid change descriptions: $changes", ({ changes }) => {
    write("changelog.json", { versions: [{ version: VERSION, changes }, olderEntry] })
    write("src/example.ts", "export const value = 2\n")
    commit("Invalid release entry")

    expect(check().ok).toBe(false)
  })
})
