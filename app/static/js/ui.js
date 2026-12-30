/* ui.js — 抽屉、对话框、提示条与常用小组件 */
import { sheetHistory } from "./sheet-history.js";
import { labelFields } from "./form-feedback.js";
import { icon } from "./icons.js";
import { QUALITY_LABEL } from "./state.js";
import { $, esc, html, initial, raw } from "./util.js";

/* ---------- 抽屉 / 弹窗 ---------- */

const openSheets = [];
let sheetId = 0;
const topSheet = () => openSheets.at(-1);
const historyLayers = sheetHistory(window, () => !!topSheet(), force => {
  const top = topSheet();
  if (!top || (top.busy && !force)) return false;
  top.close(undefined, true);
  return true;
});
window.addEventListener("popstate", e => { if (historyLayers.pop()) e.stopImmediatePropagation(); }, true);
export const navigateAfterSheets = fn => historyLayers.navigate(fn);
// Fit the sheet to the visible viewport when the keyboard overlays the layout viewport.
function fitSheetViewport() {
  const vp = window.visualViewport;
  for (const ctx of openSheets) {
    if (vp && Math.abs(vp.scale - 1) < .02 && vp.height > 0) {
      ctx.root.style.setProperty("--sheet-vh", vp.height + "px");
      ctx.root.style.setProperty("--sheet-vt", vp.offsetTop + "px");
    } else {
      ctx.root.style.removeProperty?.("--sheet-vh");
      ctx.root.style.removeProperty?.("--sheet-vt");
    }
  }
}
window.visualViewport?.addEventListener("resize", fitSheetViewport);
window.visualViewport?.addEventListener("scroll", fitSheetViewport);
function syncSheetFocus() {
  const top = topSheet();
  const app = document.querySelector("#app");
  if (app) app.inert = !!top;
  for (const s of openSheets) s.root.inert = s !== top;
  document.body.style.overflow = top ? "hidden" : "";
}

/**
 * 打开底部抽屉（≥768 为居中弹窗）。
 * render(body, ctx) 负责填充内容；ctx.close() 关闭；返回 Promise，关闭时 resolve(result)。
 */
export function sheet({ title = "", subtitle = "", render, foot = null, wide = false, onClose } = {}) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const heading = "sheet-heading-" + (++sheetId);
    const root = document.createElement("div");
    root.className = "sheet-root";
    root.innerHTML = `
      <div class="sheet-scrim"></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="${heading}" tabindex="-1" style="${wide ? "max-width:760px" : ""}">
        <div class="sheet-grip"></div>
        <div class="sheet-head"><h2 id="${heading}">${esc(title || "操作")}</h2>
          ${subtitle ? `<span class="sheet-context ellipsis">${esc(subtitle)}</span>` : ""}
          <button class="icon-btn sheet-x" aria-label="关闭">${icon("x")}</button></div>
        <div class="sheet-body"></div>
        <div class="sheet-foot hidden"></div>
      </div>`;
    document.body.appendChild(root);
    document.body.style.overflow = "hidden";
    const body = $(".sheet-body", root);
    const footEl = $(".sheet-foot", root);
    let result;
    let closed = false, observer;
    const ctx = {
      root,
      body,
      foot: footEl,
      setTitle: (t) => ($(".sheet-head h2", root).textContent = t),
      setFoot(content) {
        footEl.innerHTML = String(content || "");
        footEl.classList.toggle("hidden", !content);
      },
      close(r, fromHistory = false) {
        if (closed) return;
        closed = true;
        observer?.disconnect();
        result = r;
        const wasTop = topSheet() === ctx;
        openSheets.splice(openSheets.indexOf(ctx), 1);
        if (root.contains?.(document.activeElement)) document.activeElement?.blur?.();
        root.inert = true;
        $(".sheet", root).classList.add("closing");
        $(".sheet-scrim", root).classList.add("closing");
        syncSheetFocus();
        if (wasTop) {
          const fallback = topSheet() ? $(".sheet",topSheet().root) :
            [...document.querySelectorAll("#bottom-nav a.on, #sidebar a.on")].find(a => a.getClientRects().length);
          const target = opener && opener !== document.body && opener.isConnected && !opener.closest("[inert]")
            && opener.getClientRects().length ? opener : fallback;
          target?.focus({preventScroll:true});
        }
        if (!fromHistory) historyLayers.empty();
        onClose?.(result); // flush drafts before a form can reopen, not after its exit animation
        setTimeout(() => { root.remove(); resolve(result); }, 200);
      },
      dismiss() { if (!ctx.busy) ctx.close(); },
    };
    openSheets.push(ctx);
    syncSheetFocus();
    fitSheetViewport();
    historyLayers.arm();
    $(".sheet-scrim", root).addEventListener("click", ctx.dismiss);
    $(".sheet-x", root).addEventListener("click", ctx.dismiss);
    bindSwipeDown(root, ctx);
    if (foot) ctx.setFoot(foot);
    render?.(body, ctx);
    labelFields(body);
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(changes => { if (changes.some(c => [...c.addedNodes].some(n => n.nodeType===1 && (n.matches("input,select,textarea,.field") || n.querySelector("input,select,textarea"))))) labelFields(body); });
      observer.observe(body,{childList:true,subtree:true});
    }
    if (!closed && topSheet()===ctx) $(".sheet",root).focus({preventScroll:true});
  });
}

export function closeTopSheet() {
  const top = openSheets[openSheets.length - 1];
  if (top) {
    top.dismiss();
    return true;
  }
  return false;
}
document.addEventListener("keydown", (e) => {
  const top=topSheet();
  if (!top) return;
  if (e.key === "Escape") { e.preventDefault(); top.dismiss(); return; }
  if (e.key !== "Tab") return;
  const choices = [...top.root.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),summary,[tabindex="0"]')]
    .filter(x => x.tabIndex>=0 && x.getClientRects().length && !x.closest("[inert]"));
  const first=choices[0], last=choices.at(-1), current=document.activeElement;
  if (!first) { e.preventDefault(); $(".sheet",top.root).focus(); return; }
  if (e.shiftKey && (current===first || !choices.includes(current))) {e.preventDefault();last.focus();}
  else if (!e.shiftKey && (current===last || !top.root.contains(current))) {e.preventDefault();first.focus();}
});

/** 手机上从抓手或标题栏下拉关闭。 */
function bindSwipeDown(root, ctx) {
  const sh = $(".sheet", root);
  const scrim = $(".sheet-scrim", root);
  const handles = [$(".sheet-grip", root), $(".sheet-head", root)];
  let y0 = null;
  let t0 = 0;
  let dy = 0;
  handles.forEach((h) => {
    h.addEventListener("touchstart", (e) => {
      y0 = e.touches[0].clientY;
      t0 = Date.now();
      dy = 0;
      sh.style.transition = "none";
      if (scrim) scrim.style.transition = "none";
    }, { passive: true });
    h.addEventListener("touchmove", (e) => {
      if (y0 == null) return;
      dy = Math.max(0, e.touches[0].clientY - y0);
      sh.style.transform = `translateY(${dy}px)`;
      if (scrim) scrim.style.opacity = String(Math.max(0.15, 1 - dy / 320));
    }, { passive: true });
    const reset = () => {
      sh.style.transition = "transform 0.28s cubic-bezier(0.22, 1.15, 0.36, 1)";
      if (scrim) scrim.style.transition = "opacity 0.22s var(--ease)";
      sh.style.transform = "";
      if (scrim) scrim.style.opacity = "";
      y0 = null;
    };
    h.addEventListener("touchend", () => {
      const dt = Math.max(1, Date.now() - t0);
      const velocity = dy / dt;
      if (dy > 85 || (dy > 35 && velocity > 0.45)) {
        sh.style.transition = "transform 0.28s cubic-bezier(0.22, 1.15, 0.36, 1)";
        if (scrim) scrim.style.transition = "opacity 0.22s var(--ease)";
        if (ctx.busy) { reset(); return; }
        ctx.dismiss();
        y0 = null;
      } else reset();
    });
    h.addEventListener("touchcancel", reset, { passive: true });
  });
}

export function confirmDialog({ title = "确认", message = "", ok = "确定", cancel = "取消", danger = false } = {}) {
  return sheet({
    title,
    render(body, ctx) {
      body.innerHTML = `<div class="dialog"><p>${message}</p></div>`;
      ctx.setFoot(`<button class="btn grow" data-x>${esc(cancel)}</button>
        <button class="btn grow ${danger ? "btn-danger" : "btn-primary"}" data-ok>${esc(ok)}</button>`);
      $("[data-x]", ctx.foot).onclick = () => ctx.close(false);
      $("[data-ok]", ctx.foot).onclick = () => ctx.close(true);
    },
  }).then((r) => !!r);
}

export function promptDialog({ title, label = "", value = "", placeholder = "", ok = "确定", type = "text" }) {
  return sheet({
    title,
    render(body, ctx) {
      body.innerHTML = `<div class="field"><label>${esc(label)}</label>
        <input class="input" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}"></div>`;
      const inp = $("input", body);
      ctx.setFoot(`<button class="btn grow" data-x>取消</button><button class="btn btn-primary grow" data-ok>${esc(ok)}</button>`);
      $("[data-x]", ctx.foot).onclick = () => ctx.close(null);
      $("[data-ok]", ctx.foot).onclick = () => ctx.close(inp.value.trim());
      inp.addEventListener("keydown", (e) => e.key === "Enter" && ctx.close(inp.value.trim()));
      setTimeout(() => inp.focus(), 250);
    },
  });
}

/* ---------- 提示条 ---------- */

let toastRoot;
export function toast(text, { sub = "", action = null, actions = null, error = false, ms = 3200 } = {}) {
  if (!toastRoot) {
    toastRoot = document.createElement("div");
    toastRoot.className = "toast-root";
    document.body.appendChild(toastRoot);
  }
  const acts = actions || (action ? [action] : []);
  const el = document.createElement("div");
  el.className = "toast" + (error ? " error" : "");
  el.innerHTML = `<div class="t-body" role="${error ? "alert" : "status"}" aria-atomic="true">${esc(text)}${sub ? `<small>${esc(sub)}</small>` : ""}</div>
    ${acts.map((a, i) => `<button class="t-act" data-i="${i}">${esc(a.label)}</button>`).join("")}`;
  toastRoot.appendChild(el);
  let leaving = false;
  const remove = () => {
    if (leaving) return;
    leaving = true;
    clearTimeout(t);
    el.inert = true;
    el.classList.add("out");
    setTimeout(() => el.remove(), 200);
  };
  const t = setTimeout(remove, acts.length ? Math.max(ms, 6000) : ms);
  el.querySelectorAll(".t-act").forEach((b) => {
    b.onclick = async () => {
      if (el.inert) return;
      el.inert = true;
      clearTimeout(t);
      remove();
      try { await acts[+b.dataset.i].onClick(); }
      catch (err) { toastError(err); }
    };
  });
  return remove;
}
export const toastError = (e) => toast(e?.message || String(e), { error: true });

/* ---------- 小组件 ---------- */

export function avatar(u, cls = "") {
  if (!u) return "";
  return raw(`<span class="avatar ${cls}" style="background:${esc(u.color)}" title="${esc(u.name)}">${esc(initial(u.name))}</span>`);
}

export function qTag(q, err = null, showGrade = false) {
  if (!QUALITY_LABEL[q] || (!showGrade && q === "A")) return "";
  const text = q === "B" && err != null ? `估 ±${err}` : QUALITY_LABEL[q];
  return html`<span class="q-tag ${q}">${showGrade ? q + " · " : ""}${text}</span>`;
}

export function emptyState({ ico = "info", title = "", text = "", action = "" }) {
  return html`<div class="empty"><div class="ico brand">${raw(icon(ico, 26))}</div>
    ${title ? html`<h3>${title}</h3>` : ""}<p>${text}</p>${raw(action)}</div>`;
}

export function skeleton(n = 3, h = 72) {
  return raw(Array.from({ length: n }, () => `<div class="skeleton" style="height:${h}px;margin-bottom:12px"></div>`).join(""));
}

export function switchRow(name, label, checked, sub = "") {
  return html`<label class="switch"><span class="switch-text"><span>${label}</span>${sub ? html`<small>${sub}</small>` : ""}</span>
    <input type="checkbox" name="${name}" ${checked ? "checked" : ""}><span class="track"></span></label>`;
}

/** 分段控件：点击切换 .on 并平滑移动滑块，返回当前值的 getter。 */
export function bindSegmented(el, onChange) {
  const syncPressed = () => el.querySelectorAll("button[data-v]").forEach(x => x.setAttribute("aria-pressed",String(x.classList.contains("on"))));
  syncPressed();
  let ind = el.querySelector(".seg-ind");
  if (!ind && el.classList.contains("segmented")) {
    ind = document.createElement("span");
    ind.className = "seg-ind";
    ind.setAttribute("aria-hidden", "true");
    el.prepend(ind);
  }
  const sync = (instant = false) => {
    if (!ind) return;
    const active = el.querySelector("button.on");
    if (!active || !active.offsetWidth) return;
    if (instant) ind.style.transition = "none";
    ind.style.width = `${active.offsetWidth}px`;
    ind.style.transform = `translateX(${active.offsetLeft}px)`;
    el.classList.add("has-ind");
    if (instant) {
      void ind.offsetWidth;
      ind.style.transition = "";
    }
  };
  if (ind) {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => sync(true));
    else sync(true);
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => sync(true)).observe(el);
    }
  }
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-v]");
    if (!b || b.classList.contains("on")) return;
    el.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    syncPressed();
    sync(false);
    onChange?.(b.dataset.v);
  });
  return () => el.querySelector("button.on")?.dataset.v;
}

export function bindChips(el, { multi = false, onChange } = {}) {
  const sync = () => el.querySelectorAll(".chip[data-v]").forEach(x=>x.setAttribute("aria-pressed",String(x.classList.contains("on"))));
  sync();
  el.addEventListener("click", (e) => {
    const c = e.target.closest(".chip[data-v]");
    if (!c) return;
    if (multi) c.classList.toggle("on");
    else {
      const was = c.classList.contains("on");
      el.querySelectorAll(".chip[data-v]").forEach((x) => x.classList.remove("on"));
      if (!was || !c.dataset.toggle) c.classList.add("on");
    }
    sync();
    onChange?.(c.dataset.v, c);
  });
}

export function setLoading(btn, on) {
  if (!btn) return;
  btn.classList.toggle("loading", on);
  btn.disabled = on;
}

/** 环比的最小基数：上期里程不足 100km 或金额不足 100 元时百分比没有参考意义。 */
export const MIN_KM = 100;
export const MIN_CENTS = 10000;
export const HELP_CPK = "本期成本 ÷ 本期里程。保险按保障天数摊销（未填期间按一年），只计本期应摊部分；本期实付按实际付款计，因此不能直接用实付金额反推每公里成本。";

/** 和上一周期比的变化标签；neutral=true 时不分好坏（如里程）；上期基数小于 min 时不显示。 */
export function changeTag(cur, prev, { lowerIsBetter = true, neutral = false, digits = 0, min = 0 } = {}) {
  if (cur == null || prev == null || prev === 0 || Math.abs(prev) < min) return "";
  const ch = (cur - prev) / Math.abs(prev);
  if (Math.abs(ch) < 0.005) return raw(`<span class="delta flat">持平</span>`);
  const good = lowerIsBetter ? ch < 0 : ch > 0;
  return raw(`<span class="delta ${neutral ? "flat" : good ? "good" : "bad"}">${ch > 0 ? "↑" : "↓"}${Math.abs(ch * 100).toFixed(digits)}%</span>`);
}

/* ---------- 问号说明 ---------- */

/** 小问号：桌面悬停、手机点按时弹出说明文字。 */
export function helpTip(text, label = "说明") {
  return html`<button type="button" class="help-tip" data-help="${text}" aria-label="${label}" aria-expanded="false"><span aria-hidden="true">?</span></button>`;
}

let helpPop = null;
let helpBtn = null;
let helpPinned = false;
let helpHover = false;
let helpY = 0;
function hideHelp() {
  helpBtn?.setAttribute("aria-expanded", "false");
  helpBtn?.removeAttribute("aria-describedby");
  helpPop?.remove();
  helpPop = null;
  helpBtn = null;
  helpPinned = false;
  helpHover = false;
}
function showHelp(btn, { fromHover = false } = {}) {
  if (helpPop && helpBtn === btn) {
    if (!fromHover) helpPinned = true;
    return;
  }
  hideHelp();
  helpBtn = btn;
  helpHover = fromHover;
  helpPinned = !fromHover;
  helpPop = document.createElement("div");
  helpPop.className = "help-pop";
  helpPop.id = "active-help-tip";
  helpPop.setAttribute("role", "tooltip");
  btn.setAttribute("aria-expanded", "true");
  btn.setAttribute("aria-describedby", helpPop.id);
  helpPop.textContent = btn.dataset.help;
  document.body.appendChild(helpPop);
  const r = btn.getBoundingClientRect();
  const w = helpPop.offsetWidth;
  const h = helpPop.offsetHeight;
  const left = Math.min(Math.max(12, r.left + r.width / 2 - w / 2), window.innerWidth - w - 12);
  const below = r.bottom + 8 + h < window.innerHeight - 12;
  helpPop.style.left = left + "px";
  helpPop.style.top = (below ? r.bottom + 8 : Math.max(12, r.top - h - 8)) + "px";
  helpY = window.scrollY;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.(".help-tip");
  if (!b) return hideHelp();
  e.preventDefault();
  e.stopPropagation();
  if (helpPop && helpBtn === b) {
    if (helpHover && !helpPinned) {
      helpPinned = true;
    } else {
      hideHelp();
    }
  } else {
    showHelp(b, { fromHover: false });
  }
}, true);
document.addEventListener("mouseover", (e) => {
  const b = e.target.closest?.(".help-tip");
  if (b && matchMedia("(hover: hover)").matches) showHelp(b, { fromHover: true });
});
document.addEventListener("mouseout", (e) => {
  if (e.target.closest?.(".help-tip") && matchMedia("(hover: hover)").matches && !helpPinned) hideHelp();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideHelp();
});
// 点按时页面可能轻微抖动，滚动超过一点距离才收起
window.addEventListener("scroll", (e) => {
  if (helpPop && (e.target !== document || Math.abs(window.scrollY - helpY) > 24)) hideHelp();
}, { passive: true, capture: true });
