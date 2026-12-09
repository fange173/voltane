/* main.js — 启动：登录态检查、路由注册、外壳装配、离线发件箱与 Service Worker */
import { homePage } from "./home.js";
import { startOutbox } from "./outbox.js";
import { fallback, navigate, onBeforeRender, render, route, startRouter } from "./router.js";
import { buildShell, refreshChrome, setNav } from "./shell.js";
import { applyTheme, forgetOffline, lastOffline, loadVehicles, setVehicle, state } from "./state.js";
import { toast } from "./ui.js";
import { api, restrictToLocal, setUnauthorizedHandler, store } from "./util.js";

const lazy = (loader, pick) => async (ctx) => {
  const mod = await loader();
  return mod[pick](ctx);
};

route("/", homePage, { nav: "home" });
route("/records", lazy(() => import("./records.js"), "recordsPage"), { nav: "records" });
route("/records/:id", async ({ params }) => {
  const { recordsPage, openDetail } = await import("./records.js");
  await recordsPage();
  openDetail("record", +params.id);
}, { nav: "records" });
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
route("/new/:kind", async ({ params }) => {
  navigate("/", { replace: true });
  const { openRecordForm } = await import("./record-form.js");
  setTimeout(() => openRecordForm({ kind: params.kind === "charge" ? "charge" : params.kind }), 300);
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
    await loadVehicles();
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
    forgetOffline();
    if (state.user) location.reload();
  });
  try {
    const user = await api("/api/auth/me");
    store.set("theme-cache", user.settings?.theme || "auto");
    await enter(user);
  } catch (error) {
    const ctx = lastOffline();
    if ([0, 502, 503, 504].includes(error.status) && ctx && (!state.user || state.user.id === ctx.user.id)) {
      state.offlineOnly = true;
      restrictToLocal();
      const { offlinePage } = await import("./local-entries.js");
      offlinePage(ctx);
      return;
    }
    const m = location.pathname.match(/^\/join\/([A-Za-z0-9]+)$/);
    const { loginPage } = await import("./auth.js");
    loginPage((user, opts) => enter(user, opts), { code: m ? m[1].toUpperCase() : null });
  }
}

window.addEventListener("storage", (e) => {
  if (!state.user || (e.key !== null && e.key !== "vt:offline-context-v1")) return;
  const owner = lastOffline()?.user;
  if (owner?.id !== state.user.id || owner?.username !== state.user.username) location.reload();
});

bootstrap();

// PWA：只在安全上下文（https / localhost）注册；http://局域网 IP 下不生效属预期
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}

export { render };
