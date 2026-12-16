const path = require("node:path");
const {
  BrowserWindow,
  ipcMain,
  globalShortcut,
  screen,
  nativeImage,
} = require("electron");

// Compare the same patch of the proposed and current view. This catches a
// moving target even when the app offers no usable accessibility metadata.
function region(frame, step, marker) {
  const image = nativeImage.createFromDataURL(frame);
  const { width, height } = image.getSize();
  if (!width || !height) throw Error("Cannot check the current screen.");
  if (!step.action.includes("click")) return image;
  const w = Math.min(240, width),
    h = Math.min(108, height);
  const x = Math.min(
    width - w,
    Math.max(0, Math.round((step.x * width) / 1000 - w / 2)),
  );
  const y = Math.min(
    height - h,
    Math.max(0, Math.round((step.y * height) / 1000 - h / 2)),
  );
  if (marker) {
    marker.x = Math.min(width - 1, Math.round((step.x * width) / 1000)) - x;
    marker.y = Math.min(height - 1, Math.round((step.y * height) / 1000)) - y;
  }
  return image.crop({ x, y, width: w, height: h });
}
function patchMatches(old, current, step) {
  if (!old || !current) return false;
  if (old === current) return !nativeImage.createFromDataURL(old).isEmpty();
  const a = region(old, step),
    b = region(current, step);
  const size = a.getSize(),
    other = b.getSize();
  if (size.width !== other.width || size.height !== other.height) return false;
  const first = a.toBitmap(),
    second = b.toBitmap();
  if (!first.length || first.length !== second.length) return false;
  // Ignore small JPEG fluctuations, a blinking caret, cursor movement and
  // routine animation (spinners, shimmer), not a replaced target. The old
  // 0.3% allowance (~78 pixels on a click patch, capped at 320 on a full
  // frame) paused on almost every animated page; 2% still catches a patch
  // that was wholesale replaced.
  let different = 0;
  const limit = Math.max(320, Math.ceil((first.length / 4) * 0.02));
  for (let i = 0; i < first.length; i += 4) {
    if (
      Math.abs(first[i] - second[i]) +
        Math.abs(first[i + 1] - second[i + 1]) +
        Math.abs(first[i + 2] - second[i + 2]) >
        84 &&
      ++different > limit
    )
      return false;
  }
  return true;
}

let pending,
  counter = 0;
const shortcut = "CommandOrControl+Shift+Enter";
function approve(
  { step, item, frame, signal },
  tr,
  { locale = "en", display, globalKeys = true, onShortcut, onVisible } = {},
) {
  if (signal.aborted || pending) return Promise.resolve(false);
  const click = step.action.includes("click");
  const details = click
    ? (item?.number ? "#" + item.number + " · " : "") +
      (item ? item.name + " · " : "") +
      Math.round(step.x / 10) +
      "%, " +
      Math.round(step.y / 10) +
      "%"
    : step.action === "record"
      ? step.seconds + " s"
      : step.action === "copy_region"
        ? tr("Replace the clipboard with a screenshot")
        : step.text;
  const action = tr(
    {
      click: "Click",
      double_click: "Double-click",
      right_click: "Right-click",
      record: "Record screen",
      copy_region: "Copy screenshot",
      press: "Press keys",
      type: "Type text",
    }[step.action],
  );
  const marker = click ? {} : null;
  let picture = click ? region(frame, step, marker).toDataURL() : null;
  if (step.action === "copy_region") {
    const image = region(frame, step),
      { width, height } = image.getSize();
    picture = image
      .crop({
        x: Math.floor((width * step.x) / 1000),
        y: Math.floor((height * step.y) / 1000),
        width: Math.max(1, Math.floor((width * step.w) / 1000)),
        height: Math.max(1, Math.floor((height * step.h) / 1000)),
      })
      .resize(
        width * step.w > height * step.h ? { width: 320 } : { height: 180 },
      )
      .toDataURL();
  }
  return new Promise((resolve) => {
    const { x, y, width, height } = (display || screen.getPrimaryDisplay())
      .workArea;
    const panel = new BrowserWindow({
      focusable: false,
      frame: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      width: 398,
      height: 284,
      x: Math.round(x + width / 2 - 199),
      y: Math.round(y + height / 2 - 142),
      backgroundColor: "#151b28",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        // The hidden panel must decode the preview before it can be shown.
        backgroundThrottling: false,
        preload: path.join(__dirname, "review-preload.js"),
      },
    });
    const trusted = (event) =>
      !panel.isDestroyed() &&
      event.sender === panel.webContents &&
      event.senderFrame === panel.webContents.mainFrame;
    const respond = (event, allow) => {
      if (trusted(event)) finish(allow === true);
    };
    const painted = (event) => {
      if (!trusted(event) || ready || pending !== panel) return;
      onVisible?.(true);
      panel.showInactive();
      ready = true;
      registered =
        globalKeys &&
        globalShortcut.register(shortcut, () => {
          if (pending !== panel || signal.aborted) return;
          onShortcut?.();
          finish(true);
        });
      if (registered)
        panel.webContents.send(
          "binding",
          process.platform === "darwin" ? "⌘ ⇧ ↵" : "Ctrl + Shift + Enter",
        );
    };
    let registered = false,
      ready = false;
    const finish = (answer = false) => {
      if (pending !== panel) return;
      pending = null;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      ipcMain.off("opensky:review", respond);
      ipcMain.off("opensky:painted", painted);
      if (registered) globalShortcut.unregister(shortcut);
      if (!panel.isDestroyed()) panel.destroy();
      if (ready) onVisible?.(false);
      resolve(answer && ready && !signal.aborted);
    };
    const cancel = () => finish(false);
    pending = panel;
    counter++;
    const timer = setTimeout(cancel, 24000);
    signal.addEventListener("abort", cancel, { once: true });
    ipcMain.on("opensky:review", respond);
    ipcMain.on("opensky:painted", painted);
    panel.webContents.once("preload-error", cancel);
    panel.on("closed", cancel);
    panel.webContents.once("render-process-gone", cancel);
    panel.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    panel.webContents.on("will-navigate", (e) => e.preventDefault());
    panel.setContentProtection(true);
    panel.setAlwaysOnTop(true, "floating");
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    panel
      .loadFile(path.join(__dirname, "review.html"))
      .then(() => {
        if (pending !== panel) return;
        panel.webContents.send("proposal", {
          locale,
          action,
          details,
          picture,
          marker,
          shortcut: "",
          title: tr("Review this action"),
          cancel: tr("Cancel"),
          allow: tr("Allow once"),
          note: globalKeys
            ? tr("Check the active app before continuing. Esc cancels.")
            : tr("Check the active app before continuing."),
        });
      })
      .catch(cancel);
  });
}
module.exports = {
  approve,
  patchMatches,
  reviewing: () => !!pending,
  reviewCount: () => counter,
};
