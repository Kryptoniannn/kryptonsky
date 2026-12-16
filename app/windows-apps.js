const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { statSync, realpathSync } = require("node:fs");
const { win32: path } = require("node:path");

const office = (exe) => [
  "Microsoft Office/root/Office16/" + exe,
  "Microsoft Office/Office16/" + exe,
];
const apps = {
  edge: {
    label: "Microsoft Edge",
    paths: ["Microsoft/Edge/Application/msedge.exe"],
  },
  word: { label: "Word", paths: office("WINWORD.EXE") },
  excel: { label: "Excel", paths: office("EXCEL.EXE") },
  vscode: {
    label: "VS Code",
    paths: ["Microsoft VS Code/Code.exe"],
    user: "Programs/Microsoft VS Code/Code.exe",
  },
  whatsapp: {
    label: "WhatsApp",
    id: "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App",
  },
  teams: { label: "Teams", id: "MSTeams_8wekyb3d8bbwe!MSTeams" },
};
const windowsApps = Object.freeze(Object.keys(apps));

// A display-name query is only ever matched against the OS app list below;
// it is never interpolated into a command line or file path.
const blockedAppNames = new Set(["constructor", "prototype", "__proto__"]);
function safeAppQuery(name) {
  return (
    typeof name === "string" &&
    name.length >= 2 &&
    name.length <= 64 &&
    name.trim().split(/\s+/).length <= 3 &&
    /^[\p{L}\p{N}][\p{L}\p{N} .&'’+\-()]*$/u.test(name) &&
    !/\.exe$/i.test(name) &&
    !name.includes("..") &&
    !blockedAppNames.has(name.trim().toLowerCase())
  );
}
function normalizeAppName(name) {
  return String(name ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.app$/, "")
    .replace(/(?:\s+(?:\d{4}|\d+(?:\.\d+)+|\(x64\)|\(x86\)))+\s*$/, "")
    .trim();
}
function safeAppId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 512 &&
    !/[\u0000-\u001f\u007f"]/.test(id)
  );
}
// Match tiers: exact name, installed name inside the query, then query
// inside the installed name. An ambiguous tier matches nothing.
function matchStartApp(query, list) {
  const wanted = normalizeAppName(query);
  if (!wanted || !Array.isArray(list)) return null;
  const wantedWords = wanted.split(" ");
  const rows = list
    .filter((row) => row && safeAppId(row.AppID))
    .map((row) => ({ row, name: normalizeAppName(row.Name) }))
    .filter(({ name }) => !!name);
  const tiers = [
    (name) => name === wanted,
    (name) => name.split(" ").every((word) => wantedWords.includes(word)),
    (name) => wantedWords.every((word) => name.split(" ").includes(word)),
  ];
  for (const tier of tiers) {
    const hits = rows.filter(({ name }) => tier(name));
    if (hits.length === 1) return hits[0].row;
    if (hits.length > 1) return null;
  }
  return null;
}
function queryStartApps(run = spawn, env = process.env) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = () => Error("Could not check installed Windows apps.");
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(fail()), 15000);
    let child;
    try {
      child = run(
        path.join(
          env.SystemRoot || "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-StartApps | ConvertTo-Json -Compress",
        ],
        { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
      );
    } catch {
      return finish(fail());
    }
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.length > 8 * 1024 * 1024) {
        child.kill();
        finish(fail());
      }
    });
    child.once("error", () => finish(fail()));
    child.once("close", (code) => {
      if (code !== 0) return finish(fail());
      try {
        const parsed = JSON.parse(out);
        finish(null, Array.isArray(parsed) ? parsed : parsed ? [parsed] : []);
      } catch {
        finish(fail());
      }
    });
  });
}

// Bring an already running window to the front instead of starting a new
// background instance. The query only travels on stdin; the command is fixed.
const focusScript = String.raw`
$ErrorActionPreference = 'Stop'
$query = [Console]::In.ReadToEnd().Trim()
if (!$query) { exit 1 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class SkyFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
}
'@
$match = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*$query*" -or $_.MainWindowTitle -like "*$query*") } | Select-Object -First 1
if (!$match) { exit 2 }
$h = $match.MainWindowHandle
if ([SkyFocus]::IsIconic($h)) { [void][SkyFocus]::ShowWindow($h, 9) }
if (![SkyFocus]::SetForegroundWindow($h)) { [void][SkyFocus]::BringWindowToTop($h) }
exit 0
`;
function focusWindowsApp(name, { run = spawn, env = process.env } = {}) {
  if (!safeAppQuery(name)) return Promise.reject(Error("Unsupported app"));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(Error("Could not check running Windows apps.")),
      15000,
    );
    let child;
    try {
      child = run(
        path.join(
          env.SystemRoot || "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        ["-NoProfile", "-NonInteractive", "-Command", focusScript],
        { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
      );
    } catch {
      return finish(Error("Could not check running Windows apps."));
    }
    child.once("error", () =>
      finish(Error("Could not check running Windows apps.")),
    );
    child.stdin.once("error", () =>
      finish(Error("Could not check running Windows apps.")),
    );
    child.once("close", (code) => {
      if (code === 0) return finish(null);
      if (code === 2) return finish(Error(name + " is not running."));
      finish(Error("Could not bring " + name + " to the front."));
    });
    child.stdin.end(name + "\n");
  });
}

function isFile(file) {
  try {
    // Do not follow an install directory or executable redirected elsewhere.
    return (
      statSync(file).isFile() &&
      realpathSync.native(file).toLowerCase() === file.toLowerCase()
    );
  } catch {
    return false;
  }
}

let getPackages;
function registered(family) {
  // A size query checks registration for this user without listing their apps.
  getPackages ??= require("koffi")
    .load("kernel32.dll")
    .func(
      "int GetPackagesByPackageFamily(const char16_t *, void *, void *, void *, void *)",
    );
  const count = Buffer.alloc(4);
  const result = getPackages(family, count, null, Buffer.alloc(4), null);
  return result === 122 && count.readUInt32LE() > 0; // ERROR_INSUFFICIENT_BUFFER
}

// No PATH search. Listed apps use fixed locations or an exact packaged app
// ID. Any other safe display name is resolved against the OS-registered
// Start menu apps and launched only by the ID Windows returned for it.
async function openWindowsApp(
  name,
  {
    env = process.env,
    exists = isFile,
    installed = registered,
    run = spawn,
    startApps = queryStartApps,
  } = {},
) {
  const known = windowsApps.includes(name);
  if (!known && !safeAppQuery(name)) throw Error("Unsupported app");
  const app = apps[name];
  const label = app?.label ?? name;
  const candidates = [];
  const add = (root, relative) => {
    if (/^[a-z]:[\\/]/i.test(root) && !root.split(/[\\/]/).includes(".."))
      candidates.push(path.join(root, relative));
  };
  const args = [];
  if (!known) {
    let found;
    try {
      found = matchStartApp(name, await startApps());
    } catch {
      throw Error("Could not check installed Windows apps.");
    }
    if (!found) throw Error("Unsupported app");
    // Classic Win32 Start menu entries embed the exe path after the
    // Program Files known-folder GUID; shell:AppsFolder does not reliably
    // launch those, so prefer the registered path when it exists.
    const raw = found.AppID;
    const embedded =
      /^\{6D809377-6AF0-444B-8957-A3773F02200E\}\\([\s\S]+)$/.exec(raw);
    const direct = embedded
      ? path.join(env.ProgramFiles || "", embedded[1])
      : raw;
    if (
      /\.exe$/i.test(direct) &&
      /^[a-z]:[\\/]/i.test(direct) &&
      !direct.split(/[\\/]/).includes("..") &&
      exists(direct)
    )
      candidates.push(direct);
    else {
      add(env.SystemRoot, "explorer.exe");
      args.push("shell:AppsFolder\\" + raw);
    }
  } else if (app.id) {
    try {
      if (installed(app.id.split("!")[0])) add(env.SystemRoot, "explorer.exe");
    } catch {
      throw Error("Could not check whether " + app.label + " is installed.");
    }
    args.push("shell:AppsFolder\\" + app.id);
  } else {
    for (const root of new Set([
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
    ]))
      for (const relative of app.paths) add(root, relative);
    if (app.user) add(env.LOCALAPPDATA, app.user);
  }
  const file = candidates.find(exists);
  if (!file)
    throw Error(label + " was not found in a standard Windows installation.");
  try {
    const child = run(file, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
  } catch {
    // A spawn error can contain the user's full installation path.
    throw Error("Could not open " + label + ".");
  }
}

module.exports = {
  windowsApps,
  openWindowsApp,
  focusWindowsApp,
  safeAppQuery,
  matchStartApp,
  queryStartApps,
};
