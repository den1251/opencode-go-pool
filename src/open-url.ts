import { spawn as nodeSpawn } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"

export type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface OpenUrlOptions {
  /** Overrides `process.platform`; tests pass a fixed platform. */
  platform?: NodeJS.Platform
  /** Overrides `node:child_process.spawn`; tests pass a recorder. */
  spawn?: Spawn
}

/** The platform launcher and its arguments for one URL. */
export function openUrlCommand(url: string, platform: NodeJS.Platform): { command: string; args: string[] } {
  if (platform === "win32") {
    // `start` treats its first quoted argument as the window title, hence "".
    return { command: "cmd", args: ["/c", "start", "", url] }
  }
  if (platform === "darwin") return { command: "open", args: [url] }
  return { command: "xdg-open", args: [url] }
}

/** Opens `url` in the browser; throws on non-http(s) and swallows launcher failures. */
export function openUrl(url: string, options: OpenUrlOptions = {}): void {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`refusing to open non-http(s) URL: ${url}`)
  }
  const platform = options.platform ?? process.platform
  const spawn = options.spawn ?? (nodeSpawn as Spawn)
  const { command, args } = openUrlCommand(url, platform)
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true })
    // Launchers report failure as an async "error" event; unhandled, it would crash the TUI.
    child.on?.("error", () => {})
    child.unref?.()
  } catch {
    // A launcher that throws on spawn is equally non-fatal.
  }
}
