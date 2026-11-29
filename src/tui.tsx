import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { For, Show, createSignal } from "solid-js"
import { usageLines } from "./format"
import { openUrl } from "./open-url"
import { GoPool } from "./rpc"
import { acceptStatus, statusReady } from "./status-guard"
import { loadStatus } from "./tui-load"
import type { Status } from "./types"

const DASHBOARD_COMMAND = "opencode-go-pool.dashboard"
const DISABLED_MESSAGE =
  'The dashboard is disabled. Enable it with "dashboard": true in the opencode-go-pool plugin options.'

function defineStatus(use: Context) {
  const [status, setStatus] = createSignal<Status>()
  const controller = new AbortController()
  let disposed = false
  const load = async () => {
    try {
      const value = await loadStatus(() => use.client.rpc(GoPool).status({}) as Promise<Status>, {
        signal: controller.signal,
        disposed: () => disposed,
        ready: statusReady,
      })
      if (!disposed) setStatus((previous) => acceptStatus(previous, value))
    } catch {
      // Disposed dialogs keep the loading line; a reopened dialog retries.
    }
  }

  const dashboardUrl = () => status()?.dashboard?.url

  const openDashboard = async () => {
    // The palette binding can run before the dialog loaded a snapshot, so fetch one first.
    const before = status()
    if (!before || before.ready === false) await load()
    const current = status()
    const url = dashboardUrl()
    if (url) {
      openUrl(url)
      return
    }
    use.ui.toast.show({
      title: "Go pool dashboard",
      message: !current || current.ready === false ? "The dashboard is not ready yet." : DISABLED_MESSAGE,
      variant: "warning",
    })
  }

  const UsageDialog = () => {
    // Scoped to the dialog's owner; `target` needs a focused renderable the host never provides.
    use.keymap.layer(() => ({
      mode: "global",
      enabled: () => dashboardUrl() !== undefined,
      commands: [
        {
          id: `${DASHBOARD_COMMAND}.dialog`,
          title: "Open Go pool dashboard",
          group: "Go Pool",
          bind: "d",
          run: () => openDashboard(),
        },
      ],
    }))

    // A ScrollBox has no intrinsic height ("size" only sets width), so height follows the line count.
    const FOOTER_ROWS = 4
    const availableHeight = () => Math.max(8, use.renderer.height - 8)
    const contentHeight = () => {
      const rows = usageLines(status()).length + (dashboardUrl() ? FOOTER_ROWS : 0)
      return Math.max(1, Math.min(rows, availableHeight()))
    }

    return (
      <box
        flexDirection="column"
        padding={1}
        border
        borderStyle="rounded"
        borderColor={use.theme.border.base.rgba}
        backgroundColor={use.theme.background.base.rgba}
        title="OpenCode Go Pool"
      >
        <scrollbox
          flexDirection="column"
          scrollX={false}
          height={contentHeight()}
          maxHeight={availableHeight()}
          flexShrink={1}
        >
          <For each={usageLines(status())}>{(line) => <text>{line || " "}</text>}</For>
          <Show when={dashboardUrl()}>
            {(url) => (
              <>
                <text> </text>
                <text>press d to open the dashboard</text>
                <text> </text>
                <text>{url()}</text>
              </>
            )}
          </Show>
        </scrollbox>
      </box>
    )
  }

  const openUsage = () => {
    void load()
    use.ui.dialog.set({ size: "xlarge", centered: true })
    use.ui.dialog.show(() => <UsageDialog />)
  }

  return {
    load,
    openUsage,
    openDashboard,
    dispose: () => {
      disposed = true
      controller.abort()
    },
  }
}

export default Plugin.define({
  id: "opencode-go-pool.tui",
  async setup(ctx) {
    const { load, openUsage, openDashboard, dispose } = defineStatus(ctx)

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-go-pool.usage",
          title: "Go pool usage",
          group: "Go Pool",
          palette: true,
          slash: { name: "go-pool" },
          run: () => openUsage(),
        },
        {
          id: DASHBOARD_COMMAND,
          title: "Open Go pool dashboard",
          group: "Go Pool",
          palette: true,
          bind: "ctrl+alt+d",
          run: () => openDashboard(),
        },
      ],
    }))

    return () => {
      dispose()
    }
  },
})
