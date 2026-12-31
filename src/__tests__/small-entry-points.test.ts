import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const root = join(__dirname, "../..")

function loadedBy(source: string, seen = new Set<string>()): Set<string> {
  seen.add(source)
  for (const [, name] of readFileSync(join(root, "src", `${source}.ts`), "utf8").matchAll(/^(?:import|export) (?!type\b).*from "\.\/([^"]+)"/gm)) {
    if (!seen.has(name)) loadedBy(name, seen)
  }
  return seen
}

describe("small entry points", () => {
  it.each([["observability", ["observability"]], ["types", ["types", "observability"]]])("%s loads without the rest of friends", (name, modules) => {
    const entries = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports as Record<string, { default: string }>
    expect(entries[`./${name}`]?.default).toBe(`./dist/${name}.js`)
    expect([...loadedBy(name)]).toEqual(modules)
  })
})
