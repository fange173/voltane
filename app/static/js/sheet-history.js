/* A single same-URL history boundary represents the sheet stack. Nested Back
 * re-arms it only if another sheet is still open. Never keep form data in history. */
const KEY = "vtSheetBoundary";
export function sheetHistory(win, hasOpen, dismissTop) {
  const token = Date.now().toString(36) + Math.random().toString(36).slice(2);
  let armed = false, pending = false, url = "", next = null;
  const owned = () => win.history?.state?.[KEY] === token;
  function arm() {
    if (pending || !hasOpen() || !win.history) return;
    if (armed && owned()) return;
    url = win.location.href;
    const state = {...win.history.state, [KEY]:token};
    // A reload can leave a marker from the previous document at this same URL.
    const op = win.history.state?.[KEY] ? "replaceState" : "pushState";
    try { win.history[op](state, "", url); armed = true; } catch { armed = false; }
  }
  function unwind() {
    if (pending || !armed || !owned()) return false;
    pending = true;
    win.history.back();
    return true;
  }
  function empty() {
    // A picker can synchronously hand its boundary to a form. Do not traverse
    // back and then push again in that same gesture.
    queueMicrotask(() => { if (!hasOpen()) unwind(); });
  }
  function navigate(fn) {
    if (!armed && !pending) return fn();
    while (hasOpen()) if (!dismissTop(false)) return;
    next = fn;
    if (!pending && !unwind()) { next = null; return fn(); }
  }
  function pop() {
    if (!armed && !owned()) return false;
    // A multi-entry back/jump to another URL belongs to the actual router.
    if (url !== win.location.href) {
      armed = pending = false; next = null;
      while (hasOpen() && dismissTop(true)) { /* abandon obsolete page */ }
      return false;
    }
    if (owned()) {
      // Forward into an old sentinel must not pretend to restore a form.
      armed = true;
      if (!hasOpen()) unwind();
      return true;
    }
    const requested = pending;
    armed = pending = false;
    if (!requested && hasOpen()) dismissTop(false);
    const fn = next; next = null;
    if (fn) fn();
    if (hasOpen()) arm();
    return true;
  }
  return {arm, empty, navigate, pop};
}
