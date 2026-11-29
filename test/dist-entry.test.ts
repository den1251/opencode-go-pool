import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const root = join(import.meta.dir, "..")
const dist = join(root, "dist")

const bundles = {
  server: join(dist, "server.js"),
  rpc: join(dist, "rpc.js"),
  tui: join(dist, "tui.js"),
}

const missing = Object.values(bundles).filter((file) => !existsSync(file))

if (missing.length > 0) {
  console.warn(`skipping packaged-entry checks: missing committed bundle(s): ${missing.join(", ")}`)
}

// Non-literal specifier keeps TypeScript from resolving generated `dist` types.
async function loadBundle(file: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>
}

describe.skipIf(missing.length > 0)("packaged entries", () => {
  test("package.json export map points at committed bundles", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      main: string
      exports: Record<string, string>
    }

    expect(manifest.main).toBe("./dist/server.js")
    expect(manifest.exports["."]).toBe("./dist/server.js")
    expect(manifest.exports["./server"]).toBe("./dist/server.js")
    expect(manifest.exports["./rpc"]).toBe("./dist/rpc.js")
    expect(manifest.exports["./tui"]).toBe("./dist/tui.js")

    for (const target of Object.values(manifest.exports)) {
      expect(existsSync(join(root, target))).toBe(true)
    }
  })

  test("server bundle exposes the plugin contract as its default export", async () => {
    const server = await loadBundle(bundles.server)
    const plugin = server.default as { id?: unknown; setup?: unknown } | undefined

    expect(plugin).toBeDefined()
    expect(plugin?.id).toBe("opencode-go-pool")
    expect(typeof plugin?.setup).toBe("function")
  })

  test("rpc bundle exposes the GoPool definition", async () => {
    const rpc = await loadBundle(bundles.rpc)
    const pool = rpc.GoPool as
      | { id?: unknown; methods?: Record<string, unknown>; events?: unknown }
      | undefined

    expect(pool).toBeDefined()
    expect(pool?.id).toBe("opencode-go-pool")
    expect(Object.keys(pool?.methods ?? {}).sort()).toEqual(["refresh", "status"])
    expect(pool?.events).toBeDefined()
  })

  test("tui bundle exposes the TUI plugin contract as its default export", async () => {
    // The tui dependencies resolve from devDependencies, so the bundle imports without a renderer.
    const tui = await loadBundle(bundles.tui)
    const plugin = tui.default as { id?: unknown; setup?: unknown } | undefined

    expect(plugin).toBeDefined()
    expect(plugin?.id).toBe("opencode-go-pool.tui")
    expect(typeof plugin?.setup).toBe("function")
  })

  test("packaged server bundle wires the same rpc definition", async () => {
    const [server, rpc] = await Promise.all([loadBundle(bundles.server), loadBundle(bundles.rpc)])
    const methods = (rpc.GoPool as { methods: Record<string, unknown> }).methods

    expect((server.default as { id: string }).id).toBe((rpc.GoPool as { id: string }).id)
    expect(Object.keys(methods).sort()).toEqual(["refresh", "status"])
  })
})
