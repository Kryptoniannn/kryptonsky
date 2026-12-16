const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const {
  controlMap,
  hints,
  hit,
  pointTarget,
  findLabel,
  cleanName,
} = require("./map");

const uncertain =
  "No visible change. Inspect the next image. Do not repeat this input or assume it worked.";
const changed =
  "The screen changed. Check the result in the new image before continuing.";
const safeKey =
  /^(?:tab|shift\+tab|escape|left|right|up|down|home|end|pageup|pagedown|primary\+[lfta=\-1-9]|ctrl\+(?:shift\+)?tab)$/i;

// A model cannot grant itself permission with a "confirmed" flag or a reply.
// Unknown targets get the same review as explicitly sensitive ones.
function centerButton(step, item) {
  return (
    step.action === "click" &&
    item?.role === "button" &&
    Math.abs(step.x - item.x) <= 1 &&
    Math.abs(step.y - item.y) <= 1
  );
}
function needsReview(step) {
  // A control's name comes from the active app and cannot establish intent.
  if (step.action.includes("click")) return true;
  if (step.action === "press") return !safeKey.test(step.text);
  return ["record", "copy_region", "type"].includes(step.action);
}
const mutates = (s) =>
  s.action.includes("click") ||
  ["type", "press", "scroll", "open", "focus", "drag"].includes(s.action);
function signature({ action, x, y, dy, text }, item) {
  if (action.includes("click"))
    return JSON.stringify([
      action,
      ...(item
        ? [item.target.window, item.target.control.id]
        : [Math.round(x / 5), Math.round(y / 5)]),
    ]);
  if (action === "scroll") return JSON.stringify([action, dy]);
  return JSON.stringify([action, text]);
}
function debugLog(site, detail) {
  if (!process.env.OPENSKY_DEBUG_LOG) return;
  try {
    appendFileSync(
      join(process.env.APPDATA || ".", "KryptonSky", "debug.log"),
      JSON.stringify({ at: new Date().toISOString(), site, detail }) + "\n",
    );
  } catch {}
}
const stale = (site, detail) => {
  debugLog(site, detail);
  throw Error("Paused · The target changed. Ask again.");
};

class Guard {
  constructor({
    access,
    bounds,
    read,
    approve,
    patchMatches,
    showLabel,
    delay = wait,
    reviewMode = () => "all",
  }) {
    Object.assign(this, {
      access,
      bounds,
      read,
      approve,
      patchMatches,
      showLabel,
      delay,
      reviewMode,
    });
    this.reset();
  }
  asks(step, item) {
    // A numbered selection is chosen locally from a badge, so it always gets
    // the preview and one-time approval promised in SECURITY.md.
    if (item?.number != null) return true;
    const mode = this.reviewMode();
    if (mode === "never") return false;
    if (mode === "clicks") return step.action.includes("click");
    return true;
  }
  reset(keepAccess = false) {
    this.controller?.abort();
    this.controller = new AbortController();
    // A numbered selection spans two commands and needs the original AX references.
    if (!keepAccess) this.access.close();
    this.observation = this.retry = this.cached = this.attempt = null;
    this.unverified = false;
  }
  get signal() {
    return this.controller.signal;
  }
  map() {
    const bounds = this.bounds();
    if (!bounds) return Promise.resolve([]);
    return this.access.run("snapshot").then((s) => controlMap(s, bounds));
  }
  // Bind the review to the exact control shown, even when several have
  // the same name. Never replace it with a new snapshot at this position.
  async select(item) {
    const { signal } = this;
    if (!(await this.access.run("matches", item.target)))
      stale("select-matches", item.name);
    signal.throwIfAborted();
    const frame = await this.read();
    signal.throwIfAborted();
    if (!frame || hit([item], item.x, item.y) !== item)
      stale("select-hit", item.name);
    this.observation = { frame, map: [item] };
  }
  async point(text, language) {
    const target = pointTarget(text, language);
    if (!target) return false;
    const { signal } = this;
    const item = findLabel(await this.map(), target);
    if (
      !item ||
      signal.aborted ||
      !(await this.access.run("matches", item.target)) ||
      signal.aborted
    )
      return false;
    this.showLabel({
      action: "label",
      text: target.label,
      x: item.x,
      y: item.y,
    });
    return true;
  }
  // Start a read only for a command, never for idle live video. Without
  // permission to share labels, model inference starts without waiting for it.
  async observe(frame, share = false) {
    if (!frame) {
      this.observation = null;
      this.access.close();
      return "";
    }
    const current = (this.observation = { frame, map: this.map() });
    if (!share) return "";
    const controls = await current.map;
    return this.observation === current ? hints(controls) : "";
  }
  takeFrame() {
    const cached = this.cached;
    this.cached = null;
    return cached && performance.now() - cached.at < 180 ? cached.frame : null;
  }
  async before(step, check, { requireReview = false } = {}) {
    const { signal, observation } = this;
    this.cached = null;
    signal.throwIfAborted();
    if (this.unverified && !observation?.map && mutates(step))
      throw Error("Paused · Waiting for a new screen.");
    const click = step.action.includes("click");
    const item =
      click && step.x != null && observation
        ? hit(await (observation.map ??= this.map()), step.x, step.y)
        : null;
    signal.throwIfAborted();
    if (mutates(step)) {
      this.attempt = signature(step, item);
      if (this.attempt === this.retry)
        throw Error("Paused · That action had no visible effect.");
    }
    const review = needsReview(step, item);
    if (!click && !review) return {};
    await check();
    const frame = observation?.frame ?? (await this.read());
    if (!observation) this.observation = { frame, map: null };
    signal.throwIfAborted();
    if (!frame) stale("before-no-frame", step.action);
    // A saved sequence can outlive the connection for which someone
    // reduced model prompts. Always review its sensitive steps.
    let approved = false;
    if (review && (requireReview || this.asks(step, item))) {
      approved = true;
      if (!(await this.approve({ step, item, frame, signal })))
        throw Error("Action cancelled");
      signal.throwIfAborted();
      await this.delay(85);
      signal.throwIfAborted();
      await check(true);
    }
    // A target must still look as it did in the proposal after confirmation.
    // This also protects unlabelled controls and apps with no accessibility
    // API. When a named control was resolved and the user was not shown a
    // proposal (reduced prompting), the semantic identity checks in
    // press/recheck guard the action instead; pixel patches on animated
    // screens only produce false pauses there.
    if (!item ? click : approved) {
      const now = await this.read();
      signal.throwIfAborted();
      if (!this.patchMatches(frame, now, step))
        stale("before-patch", step.action);
    }
    await check();
    if (!item) return { frame };
    if (centerButton(step, item)) {
      // Native activation can await a slow app. Preserve takeover while it runs.
      let paused;
      const poll = setInterval(
        () =>
          Promise.resolve()
            .then(() => check())
            .catch((error) => {
              if (!signal.aborted && !paused) {
                paused = error;
                this.access.close();
              }
            }),
        35,
      );
      let ok;
      try {
        ok = await this.access.run("press", { ...item.target, check });
      } finally {
        clearInterval(poll);
      }
      if (paused) throw paused;
      signal.throwIfAborted();
      // A timed-out activation may have succeeded. Never send a second click.
      if (!ok)
        throw Error(
          "Paused · Couldn’t confirm this button. No second click was sent.",
        );
      return { pressed: true };
    }
    return { frame, target: item.target, number: item.number };
  }
  // A re-rendered web control gets a new native identity even though it is
  // visibly the same button. Accept one unambiguous equivalent (same
  // window, name and role, center within ~6% of the screen width) instead
  // of pausing on the identity change alone.
  async resolve(target) {
    const bounds = this.bounds();
    if (!bounds) return null;
    const { control } = target;
    const cx =
      ((control.x + control.width / 2 - bounds.x) * 1000) / bounds.width;
    const cy =
      ((control.y + control.height / 2 - bounds.y) * 1000) / bounds.height;
    const name = cleanName(control.name);
    if (!name) return null;
    const near = (await this.map())
      .filter(
        (item) =>
          item.target.window === target.window &&
          item.role === control.role &&
          item.name === name,
      )
      .map((item) => ({ item, d: Math.hypot(item.x - cx, item.y - cy) }))
      .filter(({ d }) => d <= 60)
      .sort((a, b) => a.d - b.d);
    if (!near.length) return null;
    if (near.length > 1 && near[1].d - near[0].d < 10) return null;
    return near[0].item;
  }
  async recheck({ target, frame, number }, step) {
    const { signal } = this;
    let resolved;
    // Numbered selections were approved as that exact control: never
    // silently substitute a re-rendered equivalent for them.
    if (target && !(await this.access.run("matches", target))) {
      if (number == null) {
        resolved = await this.resolve(target);
        signal.throwIfAborted();
      }
      if (!resolved) stale("recheck-unresolved", target.control?.name);
    }
    signal.throwIfAborted();
    // With a semantically matched/resolved control, identity already proves
    // the target; only pixel-only clicks still need the patch comparison.
    if (!target) {
      const now = await this.read();
      signal.throwIfAborted();
      if (!this.patchMatches(frame, now, step))
        stale("recheck-patch", step.action);
    }
    return resolved;
  }
  async after(step, more) {
    if (!mutates(step)) return "";
    const { signal, observation } = this;
    if (!observation) return "";
    const next = async () => {
      signal.throwIfAborted();
      const frame = await this.read();
      signal.throwIfAborted();
      if (!frame) throw Error("No current screen. Paused.");
      return frame;
    };
    let frame = await next();
    // Pay for another sample only if the first frame looks unchanged.
    if (frame === observation.frame) {
      await this.delay(120);
      frame = await next();
    }
    this.unverified = frame === observation.frame;
    this.retry = this.unverified ? this.attempt : null;
    this.cached = { frame, at: performance.now() };
    // Another complete call can arrive in this same model response.
    // Keep its baseline, but never reuse the previous control identities.
    this.observation = { frame, map: null };
    return this.unverified
      ? uncertain + (more ? " Remaining actions were skipped." : "")
      : changed;
  }
}
module.exports = { Guard, needsReview, mutates };
