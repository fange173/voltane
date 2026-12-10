/* main.js — 启动：登录态检查、路由注册、外壳装配、离线发件箱与 Service Worker */
import { homePage } from "./home.js";
import { startOutbox } from "./outbox.js";
import { currentRoute, fallback, navigate, onBeforeRender, render, route, startRouter } from "./router.js";
import { buildShell, refreshChrome, setNav } from "./shell.js";
import { applyTheme, canEdit, currentVehicle, forgetOffline, lastOffline, loadVehicles, setVehicle, state } from "./state.js";
import { toast } from "./ui.js";
import { api, restrictToLocal, setUnauthorizedHandler, store } from "./util.js";

const lazy = (loader, pick) => async (ctx) => {
  let mod;
  try { mod = await loader(); }
  catch {
    if (currentRoute() === ctx) {
      const el = document.querySelector("#view");
      if (el) el.textContent = "页面模块暂时无法加载。请检查网络，或刷新以使用新版本。";
    }
    return;
  }
  if (currentRoute() === ctx) return mod[pick](ctx);
};

route("/", homePage, { nav: "home" });
route("/records", lazy(() => import("./records.js"), "recordsPage"), { nav: "records" });
route("/records/:id", lazy(() => import("./records.js"), "recordPermalink"), { nav: "records" });
route("/stats", lazy(() => import("./stats.js"), "statsPage"), { nav: "stats" });
route("/stats/year/:year", lazy(() => import("./stats.js"), "yearPage"), { nav: "stats" });
route("/stats/:tab", lazy(() => import("./stats.js"), "statsPage"), { nav: "stats" });
route("/calendar", () => navigate("/stats/calendar", { replace: true }));
route("/reminders", lazy(() => import("./reminders.js"), "remindersPage"), { nav: "reminders" });
route("/vehicle", lazy(() => import("./vehicles.js"), "vehiclePage"), { nav: "vehicle" });
route("/vehicles/new", lazy(() => import("./vehicles.js"), "wizardPage"), { nav: "vehicle" });
route("/me", lazy(() => import("./me.js"), "mePage"), { nav: "me" });
route("/me/join", lazy(() => import("./me.js"), "joinPage"), { nav: "me" });
route("/join/:code", lazy(() => import("./me.js"), "joinPage"), { nav: "me" });
route("/me/places", lazy(() => import("./me.js"), "placesPage"), { nav: "me" });
route("/me/data", lazy(() => import("./me.js"), "dataPage"), { nav: "me" });
route("/admin", lazy(() => import("./me.js"), "adminPage"), { nav: "me" });
route("/new/:kind", async ({ params, started }) => {
  const owner = state.user, vehicle = currentVehicle();
  navigate("/", { replace: true });
  if (owner?.must_change_password) return;
  if (!vehicle) return navigate("/vehicles/new", { replace: true });
  if (!canEdit(vehicle)) return toast(vehicle.is_archived ? "这辆车已归档，只能查看" : "你在这辆车只有查看权限");
  const home = currentRoute();
  try {
    const { openRecordForm } = await import("./record-form.js");
    if (currentRoute() === home && state.user === owner && currentVehicle() === vehicle) {
      openRecordForm({ kind: params.kind, vehicle, started });
    }
  } catch {
    if (currentRoute() === home) toast("记账表单暂时无法加载，请刷新重试", { error: true });
  }
});
fallback(() => navigate("/", { replace: true }));
onBeforeRender((r) => {
  if (r?.meta?.nav) setNav(r.meta.nav);
});

async function enter(user, { joined = false, vehicles = null } = {}) {
  const previous = lastOffline();
  if (user.must_change_password || (previous && (previous.user.id !== user.id || previous.user.username !== user.username))) forgetOffline();
  state.user = user;
  applyTheme();
  await loadVehicles(vehicles);
  buildShell();
  startOutbox();
  const m = location.pathname.match(/^\/join\/([A-Za-z0-9]+)$/);
  if (m && joined) {
    const last = state.vehicles[state.vehicles.length - 1];
    if (last) setVehicle(last.id);
    refreshChrome();
    toast("已加入");
    history.replaceState({}, "", "/");
  }
  await startRouter();
  if (user.must_change_password) {
    const { changePassword } = await import("./me.js");
    changePassword(true);
  }
}

async function bootstrap() {
  applyTheme(store.get("theme-cache", "auto"));
  setUnauthorizedHandler(() => {
    if (!state.user || lastOffline()?.user?.id === state.user.id) forgetOffline();
    if (state.user) location.reload();
  });
  try {
    const { user, vehicles } = await api("/api/bootstrap");
    store.set("theme-cache", user.settings?.theme || "auto");
    await enter(user, { vehicles });
  } catch (error) {
    const ctx = lastOffline();
    if ([0, 502, 503, 504].includes(error.status) && ctx && (!state.user || state.user.id === ctx.user.id)) {
      state.offlineOnly = true;
      restrictToLocal();
      const { offlinePage } = await import("./local-entries.js");
      offlinePage(ctx);
      return;
    }
    if (error.status !== 401) {
      const app = document.querySelector("#app");
      app.innerHTML = '<main class="welcome"><h1>暂时无法加载账本</h1><p>请检查网络或稍后重试。</p><button class="btn btn-primary" data-retry>重新加载</button></main>';
      app.querySelector("[data-retry]").onclick = () => location.reload();
      return;
    }
    const m = location.pathname.match(/^\/join\/([A-Za-z0-9]+)$/);
    const { loginPage } = await import("./auth.js");
    loginPage((user, opts) => enter(user, opts), { code: m ? m[1].toUpperCase() : null });
  }
}

window.addEventListener("storage", (e) => {
  if (!state.user || (e.key !== null && e.key !== "vt:offline-context-v1")) return;
  const ctx = lastOffline();
  if (ctx?.user.id !== state.user.id || ctx?.user.username !== state.user.username ||
      (state.offlineOnly && state.vehicles.some(v => !ctx.vehicles.some(allowed => allowed.id === v.id)))) {
    location.reload();
  }
});

const bootDone = bootstrap();

// PWA：只在安全上下文（https / localhost）注册；http://局域网 IP 下不生效属预期
if ("serviceWorker" in navigator && window.isSecureContext) {
  const loaded = document.readyState === "complete" ? Promise.resolve()
    : new Promise(resolve => window.addEventListener("load", resolve, { once: true }));
  // Install the complete offline graph only after the initial view is ready.
  Promise.all([bootDone, loaded]).then(() => navigator.serviceWorker.register("/sw.js")).catch(() => {});
}

export { render };
