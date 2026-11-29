// src/tui.tsx
import { createTextNode as _$createTextNode } from "@opentui/solid";
import { effect as _$effect } from "@opentui/solid";
import { insertNode as _$insertNode } from "@opentui/solid";
import { insert as _$insert } from "@opentui/solid";
import { createComponent as _$createComponent } from "@opentui/solid";
import { setProp as _$setProp } from "@opentui/solid";
import { createElement as _$createElement } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createSignal } from "solid-js";

// src/format.ts
function money(value) {
  if (!Number.isFinite(value) || value === 0)
    return "$0.00";
  if (value < 0.01)
    return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}
function percent(window) {
  return window ? `${Math.round(window.percent)}%` : "—";
}
function quotaLine(account) {
  if (!account)
    return "no account";
  const quota = account.quota;
  return `5h ${percent(quota?.rolling)} · week ${percent(quota?.weekly)} · month ${percent(quota?.monthly)}`;
}
function activeAccount(status) {
  return status?.accounts.find((account) => account.active) ?? status?.accounts[0];
}
function planText(value) {
  return value > 0 ? `plan ${money(value)}` : "plan n/a";
}
function resetIn(ts, now = Date.now()) {
  if (ts === null || ts === undefined || !Number.isFinite(ts))
    return;
  const seconds = Math.max(0, Math.round((ts - now) / 1000));
  if (seconds < 60)
    return `${seconds}s`;
  if (seconds < 3600)
    return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400)
    return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}
var WINDOWS = [
  { key: "rolling", label: "5h" },
  { key: "weekly", label: "week" },
  { key: "monthly", label: "month" }
];
function windowLine(label, window, now) {
  const parts = [`${Math.round(window.percent)}%`];
  if (window.limited)
    parts.push("LIMIT");
  const reset = resetIn(window.resetsAt, now);
  if (reset)
    parts.push(`resets in ${reset}`);
  return `  ${label.padEnd(5)} ${parts.join(" · ")}`;
}
function accountHeading(account, now) {
  const flags = [];
  if (account.active)
    flags.push("ACTIVE");
  if (account.disabled)
    flags.push("disabled");
  const cooldown = resetIn(account.cooldownUntil, now);
  if (cooldown)
    flags.push(`cooldown ${cooldown}`);
  return flags.length > 0 ? `${account.label} (${flags.join(", ")})` : account.label;
}
function accountUsageLine(prefix, usage, aggregate) {
  const parts = [];
  if (aggregate)
    parts.push(`${aggregate.requests} req`);
  parts.push(`${money(usage.cost)} list`);
  parts.push(usage.allowance > 0 ? `${money(usage.allowance)} plan` : "plan n/a");
  return `  ${prefix}: ${parts.join(" · ")}`;
}
function accountLines(status, now = Date.now()) {
  if (!status)
    return [];
  const lines = [];
  status.accounts.forEach((account, index) => {
    if (index > 0)
      lines.push("");
    lines.push(accountHeading(account, now));
    const quota = account.quota;
    if (!quota) {
      lines.push("  quota: not fetched");
    } else {
      for (const window of WINDOWS) {
        const value = quota[window.key];
        if (value)
          lines.push(windowLine(window.label, value, now));
      }
      if (quota.error)
        lines.push(`  quota error: ${quota.error}`);
    }
    lines.push(accountUsageLine("today", account.today, status.today.accounts[account.id]));
    lines.push(accountUsageLine("month", account.month, status.month.accounts[account.id]));
  });
  const rotation = rotationLines(status, now);
  if (rotation.length > 0)
    lines.push("", ...rotation);
  return lines;
}
function resetLabel(ts, now) {
  if (ts === null || !Number.isFinite(ts))
    return;
  if (ts <= now)
    return new Date(ts).toISOString().slice(0, 10);
  return `in ${resetIn(ts, now)}`;
}
function rotationLines(status, now = Date.now()) {
  const rotation = status?.rotation;
  if (!status || !rotation)
    return [];
  const labels = new Map(status.accounts.map((account) => [account.id, account.label]));
  const rows = [];
  for (const entry of [...rotation.accounts].sort((left, right) => left.position - right.position)) {
    const label = labels.get(entry.id);
    if (!label)
      continue;
    const parts = [
      `#${entry.position} ${label}`,
      entry.source,
      entry.remaining === null ? "remaining n/a" : `${Math.round(entry.remaining)}% left`
    ];
    const reset = resetLabel(entry.monthlyResetAt, now);
    if (reset)
      parts.push(`resets ${reset}`);
    rows.push(`  ${parts.join(" · ")}`);
  }
  if (rows.length === 0)
    return [];
  return [`rotation: ${rotation.strategy}`, ...rows];
}
function modelLine(model) {
  const name = (model.modelName ?? model.model).padEnd(24).slice(0, 24);
  return `${name} ${String(model.requests).padStart(7)} ${money(model.cost).padStart(9)} ${money(model.allowance).padStart(9)}`;
}
function modelHeader() {
  return `${"Model".padEnd(24)} ${"Req".padStart(7)} ${"List $".padStart(9)} ${"Plan $".padStart(9)}`;
}
function usageLines(status) {
  if (!status)
    return ["Loading OpenCode Go usage…"];
  const account = activeAccount(status);
  const lines = [
    `OpenCode Go Pool — ${status.accounts.length} account(s)`,
    `Active: ${account ? `${account.label} (${account.keyHint})` : "none"}`,
    `Quota: ${quotaLine(account)}`,
    `Today: ${money(status.today.cost)} list · ${planText(status.today.allowance)} · ${status.today.entries} request(s)`,
    `Month: ${money(status.month.cost)} list · ${planText(status.month.allowance)} · ${status.month.entries} request(s)`
  ];
  const accounts = accountLines(status);
  if (accounts.length > 0) {
    lines.push("", "Accounts", ...accounts);
  }
  if (status.today.models.length > 0) {
    lines.push("", "Models today", modelHeader());
    for (const model of status.today.models)
      lines.push(modelLine(model));
  }
  if (status.month.models.length > 0) {
    lines.push("", "Models this month", modelHeader());
    for (const model of status.month.models)
      lines.push(modelLine(model));
  }
  if (status.month.estimated > 0) {
    lines.push("", `Cost includes catalog estimates for ${status.month.estimated} request(s).`);
  }
  return lines;
}

// src/open-url.ts
import { spawn as nodeSpawn } from "node:child_process";
function openUrlCommand(url, platform) {
  if (platform === "win32") {
    return { command: "cmd", args: ["/c", "start", "", url] };
  }
  if (platform === "darwin")
    return { command: "open", args: [url] };
  return { command: "xdg-open", args: [url] };
}
function openUrl(url, options = {}) {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`refusing to open non-http(s) URL: ${url}`);
  }
  const platform = options.platform ?? process.platform;
  const spawn = options.spawn ?? nodeSpawn;
  const { command, args } = openUrlCommand(url, platform);
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on?.("error", () => {});
    child.unref?.();
  } catch {}
}

// src/rpc.ts
import { Rpc } from "@opencode/plugin/rpc";
var empty = { type: "object", properties: {}, additionalProperties: false };
var status = { type: "object", additionalProperties: true };
var GoPool = Rpc.define({
  id: "opencode-go-pool",
  methods: {
    status: { input: empty, output: status },
    refresh: { input: empty, output: status }
  },
  events: {}
});

// src/status-guard.ts
function statusReady(status) {
  return status.ready === undefined ? status.accounts.length > 0 : status.ready === true;
}
function acceptStatus(previous, next) {
  if (previous?.epoch !== next.epoch) {
    return previous?.epoch !== undefined && (next.epoch === undefined || next.epoch < previous.epoch) ? previous : next;
  }
  if (previous?.revision !== undefined && (next.revision === undefined || next.revision < previous.revision)) {
    return previous;
  }
  return next;
}

// src/tui-load.ts
class LoadStatusAborted extends Error {
  constructor(message = "status load aborted") {
    super(message);
    this.name = "LoadStatusAborted";
  }
}
var DEFAULTS = { attempts: 10, baseDelayMs: 200, maxDelayMs: 1000, timeoutMs: 1500 };
function defaultSleep(ms) {
  return new Promise((resolve) => {
    const handle = setTimeout(resolve, ms);
    handle.unref?.();
  });
}
function deferredTimeout(ms) {
  let handle;
  const promise = new Promise((_, reject) => {
    handle = setTimeout(() => reject(new Error(`status RPC timed out after ${ms}ms`)), ms);
    handle.unref?.();
  });
  return {
    promise,
    cancel: () => {
      if (handle)
        clearTimeout(handle);
    }
  };
}
function isStatus(value) {
  return typeof value === "object" && value !== null;
}
async function loadStatus(fetch, options = {}) {
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULTS.attempts));
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? DEFAULTS.baseDelayMs));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(options.maxDelayMs ?? DEFAULTS.maxDelayMs));
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULTS.timeoutMs));
  const sleep = options.sleep ?? defaultSleep;
  const stopped = () => options.disposed?.() === true || options.signal?.aborted === true;
  let lastError;
  let lastStatus;
  for (let attempt = 1;attempt <= attempts; attempt++) {
    if (stopped())
      throw new LoadStatusAborted;
    try {
      const value = await attemptOnce(fetch, timeoutMs, options.signal);
      if (!isStatus(value))
        throw new Error("status RPC returned no snapshot");
      if (!options.ready || options.ready(value))
        return value;
      lastStatus = value;
    } catch (error) {
      if (error instanceof LoadStatusAborted)
        throw error;
      lastError = error;
    }
    if (attempt === attempts)
      break;
    await wait(Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)), sleep, options.signal);
  }
  if (lastStatus)
    return lastStatus;
  throw lastError ?? new Error("status RPC failed");
}
async function attemptOnce(fetch, timeoutMs, signal) {
  if (signal?.aborted)
    throw new LoadStatusAborted;
  const timeout = deferredTimeout(timeoutMs);
  let onAbort;
  try {
    const races = [Promise.resolve().then(fetch), timeout.promise];
    if (signal) {
      races.push(new Promise((_, reject) => {
        onAbort = () => reject(new LoadStatusAborted);
        signal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    return await Promise.race(races);
  } finally {
    timeout.cancel();
    if (onAbort)
      signal?.removeEventListener("abort", onAbort);
  }
}
function wait(ms, sleep, signal) {
  if (!signal)
    return sleep(ms);
  if (signal.aborted)
    return Promise.reject(new LoadStatusAborted);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new LoadStatusAborted);
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    sleep(ms).then(() => {
      cleanup();
      resolve();
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
}

// src/tui.tsx
var DASHBOARD_COMMAND = "opencode-go-pool.dashboard";
var DISABLED_MESSAGE = 'The dashboard is disabled. Enable it with "dashboard": true in the opencode-go-pool plugin options.';
function defineStatus(use) {
  const [status, setStatus] = createSignal();
  const controller = new AbortController;
  let disposed = false;
  const load = async () => {
    try {
      const value = await loadStatus(() => use.client.rpc(GoPool).status({}), {
        signal: controller.signal,
        disposed: () => disposed,
        ready: statusReady
      });
      if (!disposed)
        setStatus((previous) => acceptStatus(previous, value));
    } catch {}
  };
  const dashboardUrl = () => status()?.dashboard?.url;
  const openDashboard = async () => {
    const before = status();
    if (!before || before.ready === false)
      await load();
    const current = status();
    const url = dashboardUrl();
    if (url) {
      openUrl(url);
      return;
    }
    use.ui.toast.show({
      title: "Go pool dashboard",
      message: !current || current.ready === false ? "The dashboard is not ready yet." : DISABLED_MESSAGE,
      variant: "warning"
    });
  };
  const UsageDialog = () => {
    use.keymap.layer(() => ({
      mode: "global",
      enabled: () => dashboardUrl() !== undefined,
      commands: [{
        id: `${DASHBOARD_COMMAND}.dialog`,
        title: "Open Go pool dashboard",
        group: "Go Pool",
        bind: "d",
        run: () => openDashboard()
      }]
    }));
    const FOOTER_ROWS = 4;
    const availableHeight = () => Math.max(8, use.renderer.height - 8);
    const contentHeight = () => {
      const rows = usageLines(status()).length + (dashboardUrl() ? FOOTER_ROWS : 0);
      return Math.max(1, Math.min(rows, availableHeight()));
    };
    return (() => {
      var _el$ = _$createElement("box"), _el$2 = _$createElement("scrollbox");
      _$insertNode(_el$, _el$2);
      _$setProp(_el$, "flexDirection", "column");
      _$setProp(_el$, "padding", 1);
      _$setProp(_el$, "border", true);
      _$setProp(_el$, "borderStyle", "rounded");
      _$setProp(_el$, "title", "OpenCode Go Pool");
      _$setProp(_el$2, "flexDirection", "column");
      _$setProp(_el$2, "scrollX", false);
      _$setProp(_el$2, "flexShrink", 1);
      _$insert(_el$2, _$createComponent(For, {
        get each() {
          return usageLines(status());
        },
        children: (line) => (() => {
          var _el$3 = _$createElement("text");
          _$insert(_el$3, line || " ");
          return _el$3;
        })()
      }), null);
      _$insert(_el$2, _$createComponent(Show, {
        get when() {
          return dashboardUrl();
        },
        children: (url) => [(() => {
          var _el$4 = _$createElement("text");
          _$insertNode(_el$4, _$createTextNode(` `));
          return _el$4;
        })(), (() => {
          var _el$6 = _$createElement("text");
          _$insertNode(_el$6, _$createTextNode(`press d to open the dashboard`));
          return _el$6;
        })(), (() => {
          var _el$8 = _$createElement("text");
          _$insertNode(_el$8, _$createTextNode(` `));
          return _el$8;
        })(), (() => {
          var _el$0 = _$createElement("text");
          _$insert(_el$0, url);
          return _el$0;
        })()]
      }), null);
      _$effect((_p$) => {
        var _v$ = use.theme.border.base.rgba, _v$2 = use.theme.background.base.rgba, _v$3 = contentHeight(), _v$4 = availableHeight();
        _v$ !== _p$.e && (_p$.e = _$setProp(_el$, "borderColor", _v$, _p$.e));
        _v$2 !== _p$.t && (_p$.t = _$setProp(_el$, "backgroundColor", _v$2, _p$.t));
        _v$3 !== _p$.a && (_p$.a = _$setProp(_el$2, "height", _v$3, _p$.a));
        _v$4 !== _p$.o && (_p$.o = _$setProp(_el$2, "maxHeight", _v$4, _p$.o));
        return _p$;
      }, {
        e: undefined,
        t: undefined,
        a: undefined,
        o: undefined
      });
      return _el$;
    })();
  };
  const openUsage = () => {
    load();
    use.ui.dialog.set({
      size: "xlarge",
      centered: true
    });
    use.ui.dialog.show(() => _$createComponent(UsageDialog, {}));
  };
  return {
    load,
    openUsage,
    openDashboard,
    dispose: () => {
      disposed = true;
      controller.abort();
    }
  };
}
var tui_default = Plugin.define({
  id: "opencode-go-pool.tui",
  async setup(ctx) {
    const {
      load,
      openUsage,
      openDashboard,
      dispose
    } = defineStatus(ctx);
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "opencode-go-pool.usage",
        title: "Go pool usage",
        group: "Go Pool",
        palette: true,
        slash: {
          name: "go-pool"
        },
        run: () => openUsage()
      }, {
        id: DASHBOARD_COMMAND,
        title: "Open Go pool dashboard",
        group: "Go Pool",
        palette: true,
        bind: "ctrl+alt+d",
        run: () => openDashboard()
      }]
    }));
    return () => {
      dispose();
    };
  }
});
export {
  tui_default as default
};
