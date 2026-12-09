/* state.js — 全局状态、枚举文案、事件 */
import { api, store } from "./util.js";

export const state = {
  user: null,
  offlineOnly: false,
  vehicles: [],
  vid: null,
  dueCount: 0,
};

export const ENERGY_LABEL = { ice: "燃油", hev: "油混", phev: "插混", erev: "增程", bev: "纯电" };
export const CHARGE_LABEL = { home: "家充", public_ac: "公共慢充", dc: "快充", swap: "换电" };
/** 旧数据里的「超充」并入「快充」。 */
export const chargeLabel = (k) => CHARGE_LABEL[k === "super" ? "dc" : k];
export const FUEL_GRADES = ["92", "95", "98", "0", "E92", "E95"];
export const gradeLabel = (g) => (g === "0" ? "0# 柴油" : g ? `${g}#` : "");
export const SNAPSHOT_TAGS = {
  before_park: "停车前",
  after_park: "停车后",
  month_start: "月初",
  other: "日常快照",
  ledger_start: "记账起点",
  delivery: "提车",
};
export const SEGMENT_TAGS = {
  normal: "正常",
  idle: "哨兵/静置",
  winter: "冬季/空调",
  highway: "高速",
  load: "拉货/满载",
  abnormal: "异常",
};
export const EXPENSE_LABEL = {
  insurance: "保险",
  maintenance: "保养",
  repair: "维修",
  inspection: "年检",
  tires: "轮胎",
  wash: "洗车美容",
  parking: "停车",
  toll: "通行费",
  fine: "违章",
  accessory: "用品/改装",
  loan: "车贷",
  other: "其他",
};
export const ROLE_LABEL = { owner: "车主", editor: "共同记录", viewer: "只看" };
export const PLACE_KIND = {
  home_charger: "家充桩",
  charge_station: "充电站",
  gas_station: "加油站",
  other: "其他",
};
export const QUALITY_LABEL = { A: "精确", B: "估", C: "粗略", D: "不足" };

/** 按车辆的油表显示方式把油量百分比换成「40%」「19.2 L」「3/8 格」。 */
export function fuelLevelText(pct, v) {
  if (pct == null) return "";
  if (v?.fuel_gauge_mode === "liters" && v.tank_capacity_l) return `${+((pct / 100) * v.tank_capacity_l).toFixed(1)} L`;
  if (v?.fuel_gauge_mode === "bars" && v.fuel_gauge_bars) return `${Math.round((pct / 100) * v.fuel_gauge_bars)}/${v.fuel_gauge_bars} 格`;
  return `${Math.round(pct)}%`;
}

export function currentVehicle() {
  return state.vehicles.find((v) => v.id === state.vid) || null;
}

export function canEdit(v = currentVehicle()) {
  return !!v && (v.role === "owner" || v.role === "editor") && !v.is_archived;
}

const LOCAL_IDENTITY = "offline-context-v1";
export function rememberOffline(user, vehicles) {
  if (!user?.id || user.must_change_password) { forgetOffline(); return; }
  const fields = ["id", "name", "has_fuel", "has_elec", "record_style", "charge_limit_pct",
    "battery_usable_kwh", "tank_capacity_l", "fuel_gauge_mode", "fuel_gauge_bars", "default_fuel_grade", "default_charge_type"];
  store.set(LOCAL_IDENTITY, { user: { id: user.id, username: user.username, name: user.name },
    vehicles: vehicles.filter(v => canEdit(v)).map(v => Object.fromEntries(fields.map(k => [k, v[k]]))) });
}

export function lastOffline() {
  const ctx = store.get(LOCAL_IDENTITY);
  return Number.isSafeInteger(ctx?.user?.id) && ctx.user.id > 0 && typeof ctx.user.username === "string" && Array.isArray(ctx.vehicles) ? ctx : null;
}
// Use the latest local grant, not the vehicle array captured before another tab revoked access.
export function offlineCanEdit(vid) {
  const ctx = lastOffline();
  return !!ctx && ctx.user.id === state.user?.id && ctx.user.username === state.user?.username
    && ctx.vehicles.some(v => v.id === vid);
}

// Only retain activity summaries belonging to memberships just confirmed by the server.
function retainHomeCaches(vehicles) {
  const scopes = new Set(vehicles.map(v => v.cache_scope).filter(Boolean));
  try {
    const prefix = "vt:home-cache-";
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(prefix) && !scopes.has(k.slice(prefix.length).split(":")[0])) localStorage.removeItem(k);
    }
  } catch { /* Optional cache; never touch outbox entries or drafts. */ }
}

export function forgetOffline() {
  store.del(LOCAL_IDENTITY);
  retainHomeCaches([]);
}

export function forgetVehicle(id) {
  const visible = state.vehicles.filter(v => v.id !== id);
  if (visible.length === state.vehicles.length) return;
  state.vehicles = visible;
  if (state.vid === id) state.vid = (visible.find(v => !v.is_archived) || visible[0])?.id ?? null;
  retainHomeCaches(visible);
  rememberOffline(state.user, visible);
  emit("vehicle-changed");
}

export async function loadVehicles(prefetched = null) {
  const uid = state.user?.id;
  const vehicles = prefetched || (await api("/api/vehicles?web=true", { headers: uid ? { "X-Voltane-Account": String(uid) } : {} }));
  if (uid !== state.user?.id) throw new Error("账号已切换，请重新打开");
  state.vehicles = vehicles;
  retainHomeCaches(state.user?.must_change_password ? [] : vehicles);
  rememberOffline(state.user, state.vehicles);
  const saved = store.get("vid") ?? state.user?.settings?.default_vehicle_id;
  const ok = (id) => state.vehicles.some((v) => v.id === id);
  if (!ok(state.vid)) {
    const active = state.vehicles.filter((v) => !v.is_archived);
    state.vid = ok(saved) ? saved : active[0]?.id ?? state.vehicles[0]?.id ?? null;
  }
  return state.vehicles;
}

export function applyTheme(t = pref("theme", "auto")) {
  if (t === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = t;
  const dark = t === "dark" || (t === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0b0d14" : "#f3f4f8");
}

export function setVehicle(id) {
  if (state.vid === id) return;
  state.vid = id;
  store.set("vid", id);
  savePref("default_vehicle_id", id);
  emit("vehicle-changed");
}

export async function savePref(key, value) {
  if (!state.user) return;
  state.user.settings = { ...(state.user.settings || {}), [key]: value };
  try {
    await api("/api/auth/settings", { method: "PUT", body: { [key]: value } });
  } catch {
    /* 偏好保存失败不影响使用 */
  }
}
export const pref = (key, d) => state.user?.settings?.[key] ?? d;

/* 事件：data-changed（记录增删改后刷新视图）、vehicle-changed */
const bus = new EventTarget();
export const emit = (name, detail) => bus.dispatchEvent(new CustomEvent(name, { detail }));
export const on = (name, fn) => {
  bus.addEventListener(name, fn);
  return () => bus.removeEventListener(name, fn);
};
