/* 行展示与点击委托；实际详情、编辑器、列表视图按需加载。 */
import { CATEGORY_ICON, icon } from "./icons.js";
import { confirmDuplicate, pending } from "./outbox.js";
import { chargeLabel, EXPENSE_LABEL, SNAPSHOT_TAGS, fuelLevelText, gradeLabel, state } from "./state.js";
import { avatar, confirmDialog, toastError } from "./ui.js";
import { fmtDate, html, km, money, num, raw, relDay } from "./util.js";

/* ---------- 条目 ---------- */

export function itemTitle(it) {
  if (it.type === "expense") return (EXPENSE_LABEL[it.category] || "费用") + (it.title ? ` · ${it.title}` : "");
  if (it.kind === "fuel") return `${gradeLabel(it.fuel_grade) || "加油"} ${it.fuel_liters != null ? num(it.fuel_liters) + " L" : ""}`.trim();
  if (it.kind === "charge") {
    if (it.status === "in_progress") return `${chargeLabel(it.charge_type) || "充电"} · 充电中`;
    return `${chargeLabel(it.charge_type) || "充电"} ${it.charge_kwh != null ? num(it.charge_kwh) + " kWh" : ""}`.trim();
  }
  const parts = [];
  if (it.soc_before_pct != null) parts.push(`电 ${num(it.soc_before_pct, 0)}%`);
  if (it.fuel_level_before_pct != null) parts.push(`油 ${fuelLevelText(it.fuel_level_before_pct, state.vehicles.find((x) => x.id === it.vehicle_id))}`);
  const tagText = it.snapshot_tag === "other" || !it.snapshot_tag ? "状态快照" : (SNAPSHOT_TAGS[it.snapshot_tag] || "状态快照");
  return `${tagText}${parts.length ? " · " + parts.join(" ") : ""}`;
}

export function itemIcon(it) {
  if (it.type === "expense") return raw(`<span class="ico expense">${icon(CATEGORY_ICON[it.category] || "receipt", 20)}</span>`);
  const map = { fuel: ["fuel", "fuel"], charge: ["elec", "bolt"], snapshot: ["snapshot", "gauge"] };
  const [tone, ic] = map[it.kind];
  return raw(`<span class="ico ${tone}">${icon(ic, 20)}</span>`);
}

function badgeHtml(b) {
  const unit = b.energy === "elec" ? "kWh/100 km" : b.energy === "combined" ? "L/100 km 折合" : "L/100 km";
  if (b.kind === "idle" && b.per_day != null) {
    if (b.per_day < 0.05 && !b.anomaly) return "";
    return html`<span class="badge ${b.anomaly ? "warn" : ""}" title="静置耗电">${b.anomaly ? raw("●") : ""}${num(b.per_day)} kWh/天</span>`;
  }
  if (b.per100 == null) return "";
  const cls = b.anomaly ? "warn" : b.energy === "fuel" ? "fuel" : "elec";
  return html`<span class="badge ${cls}">${b.anomaly ? raw("●") : ""}${num(b.per100)} ${unit}${b.quality !== "A" ? "·估" : ""}</span>`;
}

/** 多人共用的车才显示记录人头像。 */
function shared(vid) {
  return (state.vehicles.find((v) => v.id === vid)?.member_count ?? 1) > 1;
}

export function itemRow(it, { showDate = true } = {}) {
  const estimatedOdo = it.type === "record" && (it.odometer_estimated || it.odometer_km == null);
  const sub = [];
  const time = (showDate ? relDay(it.occurred_at, { week: false }) + " " : "") + it.occurred_at.slice(11, 16);
  if (it.odometer_km != null && !it.odometer_estimated) sub.push(km(it.odometer_km) + " km");
  if (it.place_name) sub.push(it.place_name);
  if (it.type === "expense" && it.vendor) sub.push(it.vendor);
  const cents = it.amount_cents;
  const tags = [];
  if (estimatedOdo) tags.push(html`<span class="badge warn">${it.odometer_km == null ? "里程未填" : "里程估算"}</span>`);
  if (it.kind === "fuel" && it.fuel_is_full) tags.push(html`<span class="badge fuel">满</span>`);
  if (it.source === "backfill" || it.source === "import") tags.push(raw(`<span class="src-ico" title="补录" aria-label="补录">${icon("history", 13)}</span>`));
  if (it.source === "auto_fix") tags.push(html`<span class="badge warn">自动补</span>`);
  if (it.pending) {
    tags.push(html`<span class="badge warn">${it.duplicate ? "可能重复 · 点此核对" : it.error || it.unconfirmed ? "入账待核对" : "待同步"}</span>`);
    if (it.error) sub.push(it.error);
  }
  const badges = (it.badges || []).map(badgeHtml).filter(Boolean);
  if ((it.badges || []).some(b => b.anomaly)) tags.push(html`<span class="badge warn rec-mobile-only">异常</span>`);
  const author = shared(it.vehicle_id) && it.created_by?.name;
  return html`<button class="list-item rec-row ${it.pending ? "pending" : ""}" data-type="${it.type}" data-id="${it.id ?? ""}" data-duplicate="${it.duplicate ? it.client_id : ""}">
    ${itemIcon(it)}
    <span class="grow"><span class="rec-title"><span class="t">${itemTitle(it)}</span> ${tags}</span>
      <span class="rec-sub">${author ? html`<span class="rec-mobile-only">${author} · </span>` : ""}<span class="rec-time">${time}</span>${sub.length ? html`<span class="rec-meta">${sub.join(" · ")}</span>` : ""}</span></span>
    <span class="rec-right">${cents != null ? html`<b class="num">${money(cents)}</b>` : it.kind === "snapshot" ? "" : html`<b class="faint">–</b>`}
      <span class="row ${badges.length > 1 ? "multi" : ""}" style="gap:4px;justify-content:flex-end">${badges}${shared(it.vehicle_id) ? avatar(it.created_by, "sm") : ""}</span></span>
  </button>`;
}

const boundRows = new WeakSet();

/** 绑定列表点击 → 打开详情。 */
export function bindRows(root, show = showDetail) {
  if (boundRows.has(root)) return;
  boundRows.add(root);
  root.addEventListener("click", (e) => {
    const r = e.target.closest(".rec-row");
    if (r?.dataset.duplicate) {
      const id = r.dataset.duplicate;
      const uid = state.user?.id;
      const snapshot = pending(uid).find(it => it.body.client_id === id && it.duplicate);
      if (!snapshot) return;
      confirmDialog({ title: "这是一笔不同的记录吗？", message: "已有相似记录。确认是另一笔才保存；取消会保留待同步记录。", ok: "仍然保存" })
        .then((yes) => yes && confirmDuplicate(id, uid, snapshot)).catch(toastError);
      return;
    }
    if (r?.classList?.contains("pending")) {
      import("./local-entries.js").then(m => m.openLocalEntries()).catch(toastError);
      return;
    }
    if (!r || !r.dataset.id) return;
    show(r.dataset.type, +r.dataset.id);
  });
}

export function showDetail(...args) {
  return import("./records.js").then(m => m.openDetail(...args)).catch(toastError);
}

export const TPL_ICON = {
  insurance: "shield", inspection: "clipboard", maintenance: "wrench", tires: "tire", brake_fluid: "drop",
  cabin_filter: "wash", battery_12v: "battery", loan: "wallet", license: "key", custom: "bell",
};
export const STATUS = { overdue: ["已过期", "danger"], soon: ["临近", "warn"], ok: ["正常", "ok"], inactive: ["已停用", ""] };

export function dueText(r) {
  const parts = [];
  if (r.days_left != null) parts.push(r.days_left < 0 ? `已过 ${-r.days_left} 天` : r.days_left === 0 ? "今天到期" : `还剩 ${r.days_left} 天`);
  if (r.km_left != null) parts.push(r.km_left < 0 ? `超出 ${km(-r.km_left)} km` : `还剩 ${km(r.km_left)} km`);
  if (r.km_left != null && r.km_left > 0 && r.eta_date && r.days_left == null) parts.push(`约 ${fmtDate(r.eta_date)}`);
  return parts.join(" · ") || "未设置到期";
}

function effectiveProgress(r) {
  const rawProg = Math.max(r.date_progress ?? -1, r.km_progress ?? -1);
  if (rawProg >= 0) return rawProg;
  if (r.days_left != null && r.status !== "inactive") {
    const total = (r.interval_months || 12) * 30.4375;
    return Math.max(0.04, Math.min(1, 1 - r.days_left / total));
  }
  return null;
}

export function reminderRow(r, { compact = false, card = false } = {}) {
  const [label, tone] = STATUS[r.status];
  const prog = effectiveProgress(r);
  const cls = card ? "card rem-card" : "list-item rem-row";
  return html`<button class="${cls}" data-rem="${r.id}">
    <span class="ico ${tone === "danger" ? "danger" : tone === "warn" ? "warn" : "brand"}">${raw(icon(TPL_ICON[r.template_key] || "bell", 20))}</span>
    <span class="grow"><span class="rec-title">${r.title}${r.personal ? html` <span class="badge">个人</span>` : ""}${!compact && r.vehicle_name && state.vehicles.length > 1 ? html` <span class="badge">${r.vehicle_name}</span>` : ""}${r.muted ? html` <span class="badge">已静音</span>` : ""}</span>
      <span class="rec-sub">${dueText(r)}${r.due_date && r.days_left != null && !compact ? html` · <span style="white-space:nowrap">${r.due_date}</span>` : ""}</span>
      ${!compact && prog != null ? html`<span class="progress ${r.status}" style="margin-top:8px"><i style="width:${Math.min(prog, 1) * 100}%"></i></span>` : ""}</span>
    ${tone ? html`<span class="badge ${tone}">${label}</span>` : html`<span class="badge">${label}</span>`}</button>`;
}
