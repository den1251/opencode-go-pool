import { describe, expect, test } from "bun:test"
import type { Spawn } from "../src/open-url"
import { openUrl } from "../src/open-url"

interface Call {
  command: string
  args: readonly string[]
  options: unknown
  errorHandlers: number
  unref: boolean
}

function recorder() {
  const calls: Call[] = []
  const spawn = ((command: string, args: readonly string[], options: unknown) => {
    const call: Call = { command, args, options, errorHandlers: 0, unref: false }
    calls.push(call)
    const child = {
      on(event: string) {
        if (event === "error") call.errorHandlers += 1
        return child
      },
      unref() {
        call.unref = true
        return child
      },
    }
    return child
  }) as unknown as Spawn
  return { calls, spawn }
}

const URL = "https://127.0.0.1:4321/?token=abc"

describe("openUrl", () => {
  test("uses cmd start on win32", () => {
    const { calls, spawn } = recorder()
    openUrl(URL, { platform: "win32", spawn })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe("cmd")
    expect(calls[0]!.args).toEqual(["/c", "start", "", URL])
  })

  test("uses open on darwin and xdg-open elsewhere", () => {
    const mac = recorder()
    openUrl(URL, { platform: "darwin", spawn: mac.spawn })
    expect(mac.calls[0]!.command).toBe("open")
    expect(mac.calls[0]!.args).toEqual([URL])

    for (const platform of ["linux", "freebsd", "openbsd"] as const) {
      const other = recorder()
      openUrl(URL, { platform, spawn: other.spawn })
      expect(other.calls[0]!.command).toBe("xdg-open")
      expect(other.calls[0]!.args).toEqual([URL])
    }
  })

  test("detaches and swallows launcher errors", () => {
    const { calls, spawn } = recorder()
    openUrl(URL, { platform: "linux", spawn })
    expect(calls[0]!.options).toEqual({ detached: true, stdio: "ignore", windowsHide: true })
    expect(calls[0]!.errorHandlers).toBe(1)
    expect(calls[0]!.unref).toBe(true)

    expect(() =>
      openUrl(URL, {
        platform: "linux",
        spawn: (() => {
          throw new Error("spawn ENOENT")
        }) as unknown as Spawn,
      }),
    ).not.toThrow()
  })

  test("rejects anything that is not http(s)", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "127.0.0.1:4321", ""]) {
      const { calls, spawn } = recorder()
      expect(() => openUrl(url, { platform: "linux", spawn })).toThrow(/non-http/)
      expect(calls).toHaveLength(0)
    }
  })

  test("accepts plain http", () => {
    const { calls, spawn } = recorder()
    openUrl("http://localhost:4321", { platform: "linux", spawn })
    expect(calls[0]!.args).toEqual(["http://localhost:4321"])
  })
})
