/* shell.js — 登录后的整体布局：PC 侧栏、顶栏、底部导航、右侧栏、车辆切换与「＋」面板 */
import { icon } from "./icons.js";
import { currentRoute, navigate } from "./router.js";
import { ENERGY_LABEL, canEdit, currentVehicle, on, setVehicle, state } from "./state.js";
import { avatar, sheet, toastError } from "./ui.js";
import { $, $$, api, esc, html, raw, visibleTiming } from "./util.js";

const NAV = [
  { key: "home", href: "/", label: "概览", ico: "home" },
  { key: "records", href: "/records", label: "记录", ico: "list" },
  { key: "stats", href: "/stats", label: "统计", ico: "chart" },
  { key: "calendar", href: "/stats/calendar", label: "日历", ico: "calendar", side: true },
  { key: "reminders", href: "/reminders", label: "提醒", ico: "bell", side: true },
  { key: "vehicle", href: "/vehicle", label: "车辆", ico: "car", side: true },
  { key: "me", href: "/me", label: "我的", ico: "user" },
];

let built = false;

export function vehicleDot(v, size = 16) {
  if (!v) return "";
  return raw(`<span class="v-dot" style="background:${esc(v.color || "#4F46E5")}">${icon(v.energy_type === "bev" ? "bolt" : v.energy_type === "ice" || v.energy_type === "hev" ? "fuel" : "car", size)}</span>`);
}

const plateTail = (p) => (p ? p.replace(/\s/g, "").slice(-3) : "");

export function buildShell() {
  const app = $("#app");
  app.innerHTML = `
    <div class="layout" id="layout">
      <aside class="sidebar" id="sidebar"></aside>
      <div class="main">
        <header class="topbar" id="topbar">
          <button class="top-back" id="top-back" aria-label="返回">${icon("left", 20)}<span>返回</span></button>
          <button class="vehicle-pill" id="vpill"></button>
          <div class="page-title" id="page-title"></div>
          <div class="top-spacer"></div>
          <button class="icon-btn" id="bell" aria-label="提醒">${icon("bell")}<span class="dot hidden" id="bell-dot"></span></button>
        </header>
        <main class="view" id="view"></main>
      </div>
      <aside class="aside" id="aside"></aside>
    </div>
    <div class="bottom-fade" aria-hidden="true"></div>
    <nav class="bottom-nav" id="bottom-nav">
      <span class="nav-ind" aria-hidden="true"></span>
      ${navItem(NAV[0])}${navItem(NAV[1])}
      <button class="nav-fab" id="fab" aria-label="记一笔">${icon("plus", 28)}</button>
      ${navItem(NAV[2])}${navItem(NAV[6])}
    </nav>`;
  $("#vpill").addEventListener("click", openVehicleSwitcher);
  $("#top-back").addEventListener("click", () => {
    if (history.length > 1) history.back();
    else {
      const p = location.pathname;
      if (p.startsWith("/stats/")) navigate("/stats/calendar");
      else if (p.startsWith("/me/") || p === "/admin") navigate("/me");
      else navigate("/");
    }
  });
  $("#bell").addEventListener("click", () => navigate("/reminders"));
  $("#fab").addEventListener("click", () => openQuickAdd());
  bindFastNav($("#bottom-nav"));
  bindPrefetch($("#bottom-nav"));
  bindPrefetch($("#sidebar"));
  initLiquidGlassNav($("#bottom-nav"));
  window.addEventListener("scroll", () => $("#topbar")?.classList.toggle("scrolled", window.scrollY > 4), { passive: true });
  on("vehicle-changed", refreshChrome);
  built = true;
  refreshChrome();
}

/** 移动端惯性滚动未结束时，浏览器会吞掉首次 click；同时支持在底栏上横向滑动拖拽水滴滑块切换 Tab。 */
function bindFastNav(nav) {
  let startX = 0;
  let startY = 0;
  let startT = 0;
  let target = null;
  let dragging = false;
  let lastTouchAct = 0;
  const ind = $(".nav-ind", nav);
  const clearPress = () => {
    target?.classList.remove("pressing");
    target = null;
  };
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    ind?.classList.remove("dragging");
    nav.style.removeProperty("--nav-x");
  };
  const cancelGesture = () => {
    clearPress();
    endDrag();
  };
  const slots = () => [...nav.children].filter(c => !c.hidden && !c.classList.contains("nav-ind"));
  const activate = (el) => {
    if (!el) return;
    if (el.id === "fab") openQuickAdd();
    else {
      const href = el.getAttribute("href");
      if (!href) return;
      if (href === location.pathname && window.scrollY > 40) {
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        navigate(href);
      }
    }
  };
  nav.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) return cancelGesture();
    const el = e.target.closest(".nav-item, #fab");
    if (!el) return;
    target = el;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startT = Date.now();
    el.classList.add("pressing");
  }, { passive: true });
  nav.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 1) return cancelGesture();
    if (!target) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (!dragging && Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
      clearPress();
      return;
    }
    if (!dragging && Math.abs(dx) > 10 && Math.abs(dx) >= Math.abs(dy) && ind) {
      dragging = true;
      target.classList.remove("pressing");
      ind.classList.add("dragging");
    }
    if (dragging) {
      const rect = nav.getBoundingClientRect();
      const slotW = (rect.width - 10) / slots().length;
      const relX = Math.max(0, Math.min(rect.width - 10 - slotW, e.touches[0].clientX - rect.left - 5 - slotW / 2));
      nav.style.setProperty("--nav-x", `${relX.toFixed(1)}px`);
    }
  }, { passive: true });
  nav.addEventListener("touchcancel", cancelGesture, { passive: true });
  nav.addEventListener("touchend", (e) => {
    const el = target;
    const wasDragging = dragging;
    cancelGesture();
    if (e.touches.length || !e.changedTouches.length) return;
    const t = e.changedTouches[0];
    if (wasDragging) {
      e.preventDefault();
      lastTouchAct = Date.now();
      const rect = nav.getBoundingClientRect();
      const items = slots();
      const idx = Math.max(0, Math.min(items.length - 1, Math.floor(((t.clientX - rect.left - 5) / (rect.width - 10)) * items.length)));
      const slot = items[idx];
      if (slot && slot.classList.contains("nav-item")) activate(slot);
      return;
    }
    if (!el || Date.now() - startT > 350 || Math.hypot(t.clientX - startX, t.clientY - startY) > 12) return;
    e.preventDefault();
    lastTouchAct = Date.now();
    activate(el);
  }, { passive: false });
  nav.addEventListener("click", (e) => {
    if (Date.now() - lastTouchAct < 450) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
}

/** 仅在支持 backdrop-filter: url() 的 Chromium 浏览器上，为底栏胶囊生成边缘 SDF 折射滤镜。 */
function initLiquidGlassNav(nav) {
  if (!nav || window.matchMedia("(prefers-reduced-transparency: reduce)").matches) return;
  const ua = navigator.userAgent;
  const isChromium = /Chrome|Chromium|Edg|OPR/.test(ua) && !/CriOS|FxiOS/.test(ua);
  if (!isChromium || !CSS.supports("backdrop-filter", "url(#x)")) return;

  const SVG_NS = "http://www.w3.org/2000/svg";
  let svg = document.getElementById("voltane-lg-svg");
  if (!svg) {
    svg = document.createElementNS(SVG_NS, "svg");
    svg.id = "voltane-lg-svg";
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "position:fixed;width:0;height:0;pointer-events:none;opacity:0;";
    svg.innerHTML = `<defs><filter id="voltane-lg-nav" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feImage id="voltane-lg-map" x="0" y="0" width="1" height="1" preserveAspectRatio="none" result="map"/><feDisplacementMap in="SourceGraphic" in2="map" scale="12" xChannelSelector="R" yChannelSelector="G"/></filter></defs>`;
    document.body.appendChild(svg);
  }
  const feImg = svg.querySelector("#voltane-lg-map");
  const canvas = document.createElement("canvas");
  let lastKey = "";

  const updateMap = () => {
    const rect = nav.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (w < 40 || h < 20) return;
    const key = `${w}x${h}`;
    if (key === lastKey) return;
    lastKey = key;

    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(w, h);
    const data = img.data;
    const r = h / 2;
    const rim = 11;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const cx = Math.max(r, Math.min(w - r, x));
        const dx = x - cx;
        const dy = y - r;
        const distFromCenter = Math.hypot(dx, dy);
        const edgeDist = Math.max(0, r - distFromCenter);
        let vx = 128;
        let vy = 128;
        if (edgeDist < rim && distFromCenter > 0.001) {
          const t = 1 - edgeDist / rim;
          const strength = t * t * 115;
          vx = Math.round(128 + (dx / distFromCenter) * strength);
          vy = Math.round(128 + (dy / distFromCenter) * strength);
        }
        const idx = (y * w + x) * 4;
        data[idx] = Math.max(0, Math.min(255, vx));
        data[idx + 1] = Math.max(0, Math.min(255, vy));
        data[idx + 2] = 128;
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    feImg.setAttribute("width", String(w));
    feImg.setAttribute("height", String(h));
    feImg.setAttribute("href", canvas.toDataURL());
    nav.classList.add("lg-refract");
  };

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(updateMap).observe(nav);
  } else {
    updateMap();
  }
}

const prefetched = new Set();
const ROUTE_LOADERS = {
  records: () => import("./records.js"),
  stats: () => import("./stats.js"),
  calendar: () => import("./stats.js"),
  reminders: () => import("./reminders.js"),
  vehicle: () => import("./vehicles.js"),
  me: () => import("./me.js"),
  fab: () => import("./record-form.js"),
};

function prefetchKey(key) {
  if (!key || prefetched.has(key) || !ROUTE_LOADERS[key]) return;
  prefetched.add(key);
  ROUTE_LOADERS[key]().catch(() => prefetched.delete(key));
}

function bindPrefetch(container) {
  if (!container) return;
  const onHint = (e) => {
    const el = e.target.closest("[data-nav], #fab, #side-new");
    if (!el) return;
    prefetchKey(el.id === "fab" || el.id === "side-new" ? "fab" : el.dataset.nav);
  };
  container.addEventListener("pointerdown", onHint, { passive: true });
  container.addEventListener("mouseenter", onHint, { passive: true, capture: true });
}

function navItem(n) {
  return `<a class="nav-item" data-link data-nav="${n.key}" href="${n.href}">${icon(n.ico, 24)}<span>${n.label}</span></a>`;
}

export function refreshChrome() {
  if (!built) return;
  const v = currentVehicle();
  const fab = $("#fab");
  fab.hidden = !!v && !canEdit(v);
  fab.setAttribute("aria-label", v ? "记一笔" : "添加车辆");
  $("#bottom-nav").toggleAttribute("data-readonly", fab.hidden);
  const pill = $("#vpill");
  if (v) {
    pill.innerHTML = String(html`${vehicleDot(v)}<span class="ellipsis">${v.name}</span>${v.plate ? html`<span class="v-plate">${plateTail(v.plate)}</span>` : ""}${state.vehicles.length > 1 ? raw(icon("down", 16)) : ""}`);
    pill.classList.toggle("static", false);
  } else {
    pill.innerHTML = `${icon("car", 18)}<span>添加车辆</span>`;
  }
  renderSidebar();
  setNav(currentRoute()?.meta?.nav);
  updateBell();
}

function renderSidebar() {
  const v = currentVehicle();
  const u = state.user;
  $("#sidebar").innerHTML = String(html`
    <div class="side-brand"><img class="side-brand-logo" src="/static/icon.svg" alt="">
      <div><div class="side-brand-name">油电簿</div><div class="side-brand-sub">VOLTANE</div></div></div>
    <button class="side-vehicle" id="side-vehicle">
      ${v ? html`${vehicleDot(v, 20)}<span class="grow"><b class="ellipsis">${v.name}</b><small>${ENERGY_LABEL[v.energy_type]}${v.plate ? " · " + v.plate : ""}</small></span>${raw(icon("down", 16))}`
        : html`<span class="ico sm brand">${raw(icon("plus", 18))}</span><b>添加车辆</b>`}
    </button>
    ${canEdit(v) ? html`<button class="btn btn-primary side-new" id="side-new">${raw(icon("plus", 18))}记一笔</button>` : ""}
    ${NAV.map((n) => html`<a class="side-link" data-link data-nav="${n.key}" href="${n.href}">${raw(icon(n.ico, 20))}<span>${n.label}</span></a>`)}
    <a class="side-foot" data-link href="/me">${avatar(u)}<span class="grow"><b class="small">${u?.name}</b><div class="tiny muted">${u?.is_admin ? "管理员" : "成员"}</div></span>${raw(icon("settings", 18))}</a>`);
  $("#side-vehicle").onclick = openVehicleSwitcher;
  const nb = $("#side-new");
  if (nb) nb.onclick = () => openQuickAdd();
}

export function setNav(key) {
  const mark = (a, active) => {
    a.classList.toggle("on", active);
    if (active) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  };
  $$("#sidebar [data-nav]").forEach(a => mark(a, a.dataset.nav === key));
  const bottomKey = key === "calendar" ? "stats" : key;
  const nav = $("#bottom-nav");
  if (!nav) return;
  $$("[data-nav]", nav).forEach(a => mark(a, a.dataset.nav === bottomKey));
  const idx = [...nav.children].filter(c => !c.hidden && !c.classList.contains("nav-ind")).findIndex((c) => c.classList.contains("on"));
  if (idx < 0) delete nav.dataset.idx;
  else if (String(idx) !== nav.dataset.idx) {
    nav.dataset.idx = idx;
    nav.style.setProperty("--nav-idx", idx);
  }
}

const PRIMARY_PATHS = new Set(["/", "/records", "/stats", "/stats/energy", "/stats/cost", "/stats/mileage", "/stats/calendar", "/me"]);

export function setTitle(t) {
  const el = $("#page-title");
  if (el) el.textContent = t || "";
  document.title = t ? `${t} · 油电簿` : "油电簿";
  const topbar = $("#topbar");
  if (topbar) topbar.classList.toggle("subpage", !PRIMARY_PATHS.has(location.pathname));
}

export function setAside(content) {
  const layout = $("#layout");
  const aside = $("#aside");
  if (!layout) return;
  layout.classList.toggle("with-aside", !!content);
  aside.innerHTML = content ? String(content) : "";
}

export function view() {
  return $("#view");
}

let cleanups = [];
/** 当前页面离开时要执行的清理（取消事件订阅等）。 */
export function onLeave(fn) {
  cleanups.push(fn);
}
/** 订阅事件，离开页面时自动取消。 */
export function listen(name, fn) {
  onLeave(on(name, fn));
}

/** 每次切页：执行上一页的清理，重置视图动画与滚动。 */
export function resetView() {
  cleanups.forEach((f) => f());
  cleanups = [];
  const el = $("#view");
  el.style.animation = "none";
  void el.offsetWidth;
  el.style.animation = "";
  window.scrollTo(0, 0);
  $("#topbar")?.classList.toggle("scrolled", window.scrollY > 4);
  setAside(null);
}

export async function updateBell() {
  try {
    const r = await api("/api/reminders/due?count_only=true", {headers: {"X-Voltane-Account": String(state.user.id)}});
    state.dueCount = r.count;
  } catch {
    return;
  }
  const dot = $("#bell-dot");
  if (!dot) return;
  dot.textContent = state.dueCount > 9 ? "9+" : state.dueCount;
  dot.classList.toggle("hidden", !state.dueCount);
}

export function openVehicleSwitcher() {
  if (!state.vehicles.length) return navigate("/vehicles/new");
  sheet({
    title: "切换车辆",
    render(body, ctx) {
      body.innerHTML = String(html`<div class="list card flush">
        ${state.vehicles.map((v) => html`<button class="list-item" data-id="${v.id}">
          <span class="vehicle-pill static" style="padding:0;border:0;box-shadow:none;background:none">${vehicleDot(v, 20)}</span>
          <span class="grow"><b>${v.name}</b> ${v.is_archived ? html`<span class="badge">已归档</span>` : ""}
            <div class="tiny muted">${ENERGY_LABEL[v.energy_type]}${v.plate ? " · " + v.plate : ""} · ${v.member_count} 人共享</div></span>
          ${v.id === state.vid ? raw(`<span class="ok-c">${icon("check")}</span>`) : ""}</button>`)}
      </div>
      <div class="grid-2" style="margin-top:14px">
        <button class="btn" data-go="/vehicles/new">${raw(icon("plus", 18))}添加车辆</button>
        <button class="btn" data-go="/me/join">${raw(icon("key", 18))}加入车辆</button>
      </div>`);
      body.addEventListener("click", (e) => {
        const b = e.target.closest("[data-id]");
        if (b) {
          setVehicle(+b.dataset.id);
          ctx.close();
          return;
        }
        const g = e.target.closest("[data-go]");
        if (g) {
          ctx.close();
          navigate(g.dataset.go);
        }
      });
    },
  });
}

/** 「＋」面板：按车型只显示可用的补能类型。 */
export async function openQuickAdd() {
  const opened = performance.now();
  const v = currentVehicle();
  if (!v) return navigate("/vehicles/new");
  if (!canEdit(v)) {
    const { toast } = await import("./ui.js");
    toast(v.is_archived ? "车辆已归档，只能查看" : "你在这辆车是「只看」角色");
    return;
  }
  const tiles = [];
  if (v.has_fuel) tiles.push(["fuel", "fuel", "加油", "满到满算油耗"]);
  if (v.has_elec) tiles.push(["charge", "elec", "充电", "支持分两步记"]);
  const snapshotHint = v.has_fuel && v.has_elec ? "记录里程与油电量" : v.has_fuel ? "记录里程和油表读数" : "停车前后记一下电量";
  tiles.push(["snapshot", "snapshot", "状态快照", snapshotHint]);
  tiles.push(["expense", "expense", "记费用", "保险、保养、停车等"]);
  sheet({
    title: "记一笔", subtitle: v.name,
    render(body, ctx) {
      body.innerHTML = `<div class="action-grid">${tiles
        .map(([k, tone, label, sub]) => `<button class="action-tile" data-k="${k}">
          <span class="ico ${tone}">${icon(k === "fuel" ? "fuel" : k === "charge" ? "bolt" : k === "expense" ? "receipt" : "gauge")}</span>
          <span><b>${label}</b><br><small>${sub}</small></span></button>`)
        .join("")}</div>`;
      visibleTiming("quick-add-visible", opened, () => body.isConnected);
      let opening = false;
      body.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-k]");
        if (!b || opening) return;
        opening = true;
        const started = performance.now();
        try {
          const { openRecordForm } = await import("./record-form.js");
          if (!body.isConnected || ctx.root.querySelector(".sheet.closing")) return;
          ctx.close();
          if (currentVehicle()?.id === v.id && canEdit()) openRecordForm({ kind: b.dataset.k, started, opened });
        } catch (err) { toastError(err); }
        finally { opening = false; }
      });
    },
  });
}
