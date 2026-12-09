/* records.js — 时间线（记录 + 费用）、条目渲染、详情面板（含能耗算式与段标签） */
import { CATEGORY_ICON, icon } from "./icons.js";
import { confirmDuplicate, pending } from "./outbox.js";
import { navigate } from "./router.js";
import { listen, resetView, setNav, setTitle, view } from "./shell.js";
import {
  chargeLabel,
  EXPENSE_LABEL,
  SEGMENT_TAGS,
  SNAPSHOT_TAGS,
  canEdit,
  currentVehicle,
  emit,
  fuelLevelText,
  gradeLabel,
  state,
} from "./state.js";
import { avatar, confirmDialog, emptyState, helpTip, qTag, sheet, skeleton, toast, toastError } from "./ui.js";
import { $, $$, api, debounce, esc, fixed, fmtDate, html, km, money, num, raw, relDay } from "./util.js";

/* ---------- 条目 ---------- */

export function itemTitle(it) {
  if (it.type === "expense") return (EXPENSE_LABEL[it.category] || "费用") + (it.title ? ` · ${it.title}` : "");
  if (it.kind === "fuel") return `${gradeLabel(it.fuel_grade) || "加油"} ${it.fuel_liters != null ? num(it.fuel_liters) + "L" : ""}`.trim();
  if (it.kind === "charge") {
    if (it.status === "in_progress") return `${chargeLabel(it.charge_type) || "充电"} · 充电中`;
    return `${chargeLabel(it.charge_type) || "充电"} ${it.charge_kwh != null ? num(it.charge_kwh) + "kWh" : ""}`.trim();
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
  const unit = b.energy === "elec" ? "kWh/百km" : b.energy === "combined" ? "L/百km 折合" : "L/百km";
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
  if (showDate) sub.push(relDay(it.occurred_at, { week: false }) + " " + it.occurred_at.slice(11, 16));
  else sub.push(it.occurred_at.slice(11, 16));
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
    tags.push(html`<span class="badge warn">${it.duplicate ? "可能重复 · 点此核对" : "待同步"}</span>`);
    if (it.error) sub.push(it.error);
  }
  const badges = (it.badges || []).map(badgeHtml).filter(Boolean);
  return html`<button class="list-item rec-row ${it.pending ? "pending" : ""}" data-type="${it.type}" data-id="${it.id ?? ""}" data-duplicate="${it.duplicate ? it.client_id : ""}">
    ${itemIcon(it)}
    <span class="grow"><span class="rec-title"><span class="t">${itemTitle(it)}</span> ${tags}</span>
      <span class="rec-sub">${sub.join(" · ")}</span></span>
    <span class="rec-right">${cents != null ? html`<b class="num">${money(cents)}</b>` : it.kind === "snapshot" ? "" : html`<b class="faint">–</b>`}
      <span class="row ${badges.length > 1 ? "multi" : ""}" style="gap:4px;justify-content:flex-end">${badges}${shared(it.vehicle_id) ? avatar(it.created_by, "sm") : ""}</span></span>
  </button>`;
}

const boundRows = new WeakSet();

/** 绑定列表点击 → 打开详情。 */
export function bindRows(root) {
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
    openDetail(r.dataset.type, +r.dataset.id);
  });
}

/* ---------- 时间线页 ---------- */

export function localTimelineRows(entries, vehicleId, filter, query) {
  return entries.filter((x) => x.vehicle_id === vehicleId).map((x) => ({
    ...x.body, type: x.url.includes("expenses") ? "expense" : "record", pending: true, duplicate: x.duplicate, error: x.error, id: null,
  })).filter(row => {
    const type = row.type === "expense" ? "expense" : row.kind;
    if (filter && filter !== "mine" && filter !== type) return false;
    const fields = row.type === "expense" ? [row.note, row.title, row.vendor] : [row.note, row.place_name];
    return !query || fields.some(value => value?.toLowerCase().includes(query.toLowerCase()));
  });
}

const ESTIMATED_ODO = "estimated_odometer";
const FILTERS = [
  ["", "全部"],
  ["fuel", "加油"],
  ["charge", "充电"],
  ["snapshot", "快照"],
  ["expense", "费用"],
  ["mine", "我记的"],
  ["anomaly", "有异常"],
  ["estimated", "补录/估算"],
  [ESTIMATED_ODO, "里程估算"],
];

let savedFilter = "";
let savedQuery = "";

export async function recordsPage({ query: routeQuery } = {}) {
  resetView();
  setNav("records");
  setTitle("记录");
  const v = currentVehicle();
  const el = view();
  if (!v) return navigate("/");
  const estimatedOnly = routeQuery?.filter === ESTIMATED_ODO;
  let filter = estimatedOnly ? ESTIMATED_ODO : savedFilter;
  let query = estimatedOnly ? "" : savedQuery;
  const filters = FILTERS.filter(([k]) => (k === "fuel" ? v.has_fuel : k === "charge" ? v.has_elec : true));
  el.innerHTML = String(html`
    <div class="toolbar">
      <div class="chips" id="rec-filters">${filters.map(([k, l]) => html`<button class="chip sm ${k === filter ? "on" : ""}" data-v="${k}" aria-pressed="${k === filter ? "true" : "false"}">${l}</button>`)}</div>
      <div class="search-box"><span class="muted">${raw(icon("search", 18))}</span><input class="input" id="rec-q" placeholder="搜索地点、备注" value="${query}"></div>
    </div>
    ${estimatedOnly ? html`<p class="tiny muted">筛选：里程估算</p>` : ""}
    <button class="btn btn-sm" id="rec-local">本机待同步记录</button>
    <div id="rec-list">${skeleton(6, 64)}</div>`);
  $("#rec-local").onclick = () => import("./local-entries.js").then(m => m.openLocalEntries()).catch(toastError);
  $("#rec-filters").addEventListener("click", (e) => {
    const c = e.target.closest("[data-v]");
    if (!c || c.dataset.v === filter) return;
    if (c.dataset.v === ESTIMATED_ODO) return navigate("/records?filter=" + ESTIMATED_ODO);
    savedFilter = c.dataset.v;
    if (estimatedOnly) {
      savedQuery = query;
      return navigate("/records", { replace: true });
    }
    filter = savedFilter;
    $$("#rec-filters .chip").forEach((x) => {
      x.classList.toggle("on", x === c);
      x.setAttribute("aria-pressed", String(x === c));
    });
    load(true);
  });
  $("#rec-q").addEventListener("input", debounce((e) => {
    query = e.target.value.trim();
    if (!estimatedOnly && list.isConnected) savedQuery = query;
    load(true);
  }, 300));
  const list = $("#rec-list");
  bindRows(list);
  let items = null;
  let remoteError = "";
  let next = null;
  let request = 0;
  // 月份里程用统计接口的口径（按里程表插值分摊），和概览、里程页一致
  let monthKm = {};
  const loadMonthKm = () => api(`/api/stats/mileage?vehicle_id=${v.id}`).then((r) => {
    monthKm = Object.fromEntries((r.months || []).map((m) => [m.month, m.km]));
    draw();
  }).catch(() => {});
  loadMonthKm();
  const load = async (reset = false) => {
    if (!list.isConnected) return;
    const id = ++request;
    if (reset) {
      items = null;
      next = null;
      list.innerHTML = String(skeleton(6, 64));
    }
    const p = new URLSearchParams({ vehicle_id: v.id, limit: 60 });
    if (["fuel", "charge", "snapshot", "expense", "estimated", ESTIMATED_ODO].includes(filter)) p.set("kind", filter);
    if (filter === "mine") p.set("mine", "true");
    if (filter === "anomaly") p.set("anomaly", "true");
    if (query) p.set("q", query);
    if (next) p.set("cursor", next);
    try {
      const r = await api("/api/records?" + p);
      if (id !== request || !list.isConnected) return;
      remoteError = "";
      items = (items || []).concat(r.items);
      next = r.next;
      draw();
    } catch (e) {
      if (id === request && list.isConnected) {
        items ??= [];
        remoteError = e.message || "网络连接失败";
        draw();
      }
    }
  };
  const appendFeedback = localUnreadable => {
    if (localUnreadable) {
      const note = document.createElement("p");
      note.className = "callout warn";
      note.textContent = "无法读取本机待同步记录，下方只显示服务器结果。请勿清除网站数据。";
      list.prepend(note);
    }
    if (!remoteError) return;
    const retry = document.createElement("button");
    retry.className = "btn btn-block btn-ghost";
    retry.textContent = next ? "重试加载下一页" : "重试读取服务器记录";
    retry.onclick = () => { retry.disabled = true; load(!next); };
    list.appendChild(retry);
  };
  const draw = () => {
    if (!list.isConnected || !items) return;
    let entries = [], localUnreadable = false;
    try { entries = pending(); } catch { localUnreadable = true; }
    const pend = localTimelineRows(entries, v.id, filter, query);
    const all = pend.concat(items).sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
    if (!all.length) {
      list.innerHTML = String(emptyState({
        ico: "list",
        title: remoteError ? "服务器记录暂不可用" : estimatedOnly && !query ? "没有里程估算的记录" : filter || query ? "没有符合条件的记录" : "还没有记录",
        text: remoteError ? "本机待同步记录仍可从上方入口查看" : filter || query ? "换个筛选条件试试" : "点下方「＋」记第一笔，建议从一次「加满」或「状态快照」开始",
      }));
      appendFeedback(localUnreadable);
      return;
    }
    const groups = new Map();
    for (const it of all) {
      const m = it.occurred_at.slice(0, 7);
      if (!groups.has(m)) groups.set(m, []);
      groups.get(m).push(it);
    }
    list.innerHTML = String(html`${remoteError ? html`<p class="callout warn">未能读取服务器记录：${remoteError}</p>` : ""}${[...groups].map(([m, arr]) => html`
      <section class="month-group">
        <div class="month-head"><b>${m.replace("-", " 年 ")} 月</b><span>${monthSummary(arr, monthKm[m], { partial: Boolean(filter || query || next) })}</span></div>
        <div class="card flush list">${arr.map((it) => itemRow(it))}</div>
      </section>`)}
      ${remoteError ? "" : next ? html`<button class="btn btn-block btn-ghost" id="more">加载更多</button>` : html`<p class="end-mark">— ${pend.length ? "服务器 " + items.length + " 条 · 本机待同步 " + pend.length + " 条" : "共 " + all.length + " 条"} —</p>`}`);
    appendFeedback(localUnreadable);
    $("#more", list)?.addEventListener("click", (e) => {
      e.currentTarget.disabled = true;
      load();
    });
  };
  listen("data-changed", () => {
    load(true);
    loadMonthKm();
  });
  listen("outbox-changed", draw);
  listen("vehicle-changed", () => recordsPage({ query: routeQuery }));
  await load(true);
}

export function monthSummary(arr, mk, { partial = false } = {}) {
  let cents = 0;
  let hasAmount = false;
  let missing = 0;
  let fuel = 0;
  let kwh = 0;
  const odos = [];
  for (const it of arr) {
    if (it.pending || it.status === "in_progress") continue;
    if (it.odometer_km != null && !it.odometer_estimated) odos.push(it.odometer_km);
    if (it.type === "expense" || it.kind === "fuel" || it.kind === "charge") {
      if (it.amount_cents == null) missing++;
      else {
        cents += it.amount_cents;
        hasAmount = true;
      }
    }
    if (it.extra_fee_cents != null) {
      cents += it.extra_fee_cents;
      hasAmount = true;
    }
    if (it.kind === "fuel") fuel += it.fuel_liters || 0;
    if (it.kind === "charge") kwh += it.charge_kwh || 0;
  }
  const subtotal = money(cents, { digits: 2 });
  const parts = missing ? [hasAmount ? `已知 ${subtotal}，${missing} 笔未填` : "金额未填"]
    : hasAmount ? [subtotal] : [];
  if (fuel) parts.push(num(fuel) + "L");
  if (kwh) parts.push(num(kwh) + "kWh");
  if (mk != null) {
    if (mk > 0) parts.push(km(mk) + "km");
  } else if (odos.length > 1) parts.push(km(Math.max(...odos) - Math.min(...odos)) + "km");
  if (partial && parts.length) parts.unshift("当前列表");
  return parts.join(" · ");
}

/* ---------- 详情 ---------- */

export async function openDetail(type, id, { focusSegment = null } = {}) {
  let d;
  try {
    d = await api(type === "expense" ? `/api/expenses/${id}` : `/api/records/${id}`);
  } catch (e) {
    return toastError(e);
  }
  d.type = type;
  const v = state.vehicles.find((x) => x.id === d.vehicle_id) || currentVehicle();
  sheet({
    title: type === "expense" ? "费用详情" : d.kind === "fuel" ? "加油详情" : d.kind === "charge" ? "充电详情" : "快照详情",
    render(body, ctx) {
      body.innerHTML = String(detailHtml(d, v, focusSegment));
      const btns = [];
      if (d.status === "in_progress" && d.can_edit) btns.push(`<button class="btn btn-elec grow" data-finish>${icon("check", 18)}结束充电</button>`);
      if (d.can_edit) btns.push(`<button class="btn grow" data-edit>${icon("edit", 18)}编辑</button>`);
      if (d.can_delete) btns.push(`<button class="btn btn-danger" data-del aria-label="删除">${icon("trash", 18)}</button>`);
      ctx.setFoot(btns.join(""));
      $("[data-edit]", ctx.foot)?.addEventListener("click", async () => {
        ctx.close();
        const { openRecordForm } = await import("./record-form.js");
        setTimeout(() => openRecordForm({ record: d, vehicle: v }), 200);
      });
      $("[data-finish]", ctx.foot)?.addEventListener("click", async () => {
        ctx.close();
        const { openRecordForm } = await import("./record-form.js");
        setTimeout(() => openRecordForm({ record: d, vehicle: v, finish: true }), 200);
      });
      $("[data-del]", ctx.foot)?.addEventListener("click", async () => {
        const ok = await confirmDialog({ title: "删除这条记录？", message: "删除后会进入回收站，30 天内可以恢复。", ok: "删除", danger: true });
        if (!ok) return;
        try {
          await api(type === "expense" ? `/api/expenses/${id}` : `/api/records/${id}`, { method: "DELETE" });
          ctx.close();
          emit("data-changed");
          toast("已删除", { action: { label: "撤销", onClick: async () => {
            await api(type === "expense" ? `/api/expenses/${id}/restore` : `/api/records/${id}/restore`, { method: "POST" });
            emit("data-changed");
          } } });
        } catch (e) {
          toastError(e);
        }
      });
      bindSegmentMarks(body, d, v, focusSegment);
      $(".seg-card.focused", body)?.scrollIntoView?.({ block: "nearest" });
    },
  });
}

export function detailHtml(d, v, focusSegment = null) {
  const cents = d.amount_cents;
  const kv = [];
  const add = (k, val) => val != null && val !== "" && kv.push([k, val]);
  add("时间", fmtDate(d.occurred_at, { time: true, year: true, week: true }));
  if (d.odometer_km != null) add("里程", (d.odometer_estimated ? "估算 " : "") + km(d.odometer_km) + " km");
  else if (d.type !== "expense") add("里程", "未填（按前后记录推算）");
  if (d.type === "expense") {
    add("分类", EXPENSE_LABEL[d.category]);
    add("名称", d.title);
    add("商家", d.vendor);
    for (const s of d.sub_items || []) add(s.name, money(s.cents));
    if (d.period_start && d.period_end) add("保险期间", `${d.period_start} 至 ${d.period_end}`);
    else if (d.period_start) add("保险起期", d.period_start);
    else if (d.period_end) add("保险止期", d.period_end);
  } else {
    if (d.kind === "fuel") {
      add("标号", gradeLabel(d.fuel_grade));
      add("加油量", d.fuel_liters != null ? num(d.fuel_liters) + " L" + (d.estimated_fields?.includes("fuel_l") ? "（推算）" : "") : null);
      add("单价", d.fuel_unit_price != null ? fixed(d.fuel_unit_price) + " 元/L" : null);
      add("加满", d.fuel_is_full ? "是" : "否");
      add("加油前油量", fuelLevelText(d.fuel_level_before_pct, v) || null);
      add("加油后油量", fuelLevelText(d.fuel_level_after_pct, v) || null);
      add("当前电量", d.soc_before_pct != null ? num(d.soc_before_pct, 0) + "%" : null);
    }
    if (d.kind === "charge") {
      add("方式", chargeLabel(d.charge_type));
      add("电量", d.soc_before_pct != null || d.soc_after_pct != null ? `${d.soc_before_pct != null ? num(d.soc_before_pct, 0) + "%" : "?"} → ${d.soc_after_pct != null ? num(d.soc_after_pct, 0) + "%" : d.charge_to_limit ? "上限" : "?"}` : null);
      add("充电量", d.charge_kwh != null ? num(d.charge_kwh) + " kWh" + (d.estimated_fields?.includes("charge_kwh") ? "（推算）" : "") : null);
      if (d.charge_balance) {
        const b = d.charge_balance;
        add("SOC 折算", `${num(b.soc_kwh)} kWh（当时 k=${fixed(b.k, 4)} kWh/%${b.inferred_soc ? "，含推算读数" : ""}）`);
        if (b.difference != null) add("桩表 − SOC 折算", `${num(b.difference)} kWh（对账差额，不等同于充电损耗）`);
      }
      add("单价", d.charge_unit_price != null ? fixed(d.charge_unit_price, 3) + " 元/度" : null);
      add("时长", d.charge_minutes != null ? Math.floor(d.charge_minutes / 60) + "小时" + (d.charge_minutes % 60) + "分" : null);
      if (d.energy_fee_cents != null) add("电费 / 服务费", `${money(d.energy_fee_cents)} / ${money(d.service_fee_cents)}`);
      add("当前油量", fuelLevelText(d.fuel_level_before_pct, v) || null);
    }
    if (d.kind === "snapshot") {
      add("标签", SNAPSHOT_TAGS[d.snapshot_tag]);
      add("电量", d.soc_before_pct != null ? num(d.soc_before_pct, 0) + "%" : null);
      add("油量", fuelLevelText(d.fuel_level_before_pct, v) || null);
    }
    if (d.extra_fee_cents) add("附加费", money(d.extra_fee_cents));
    add("地点", d.place_name);
    if (d.missed_before) add("漏记", "上次补能没记");
  }
  add("备注", d.note);
  const who = d.created_by ? html`${avatar(d.created_by, "sm")} ${d.created_by.name} 记录${d.updated_by && d.updated_by.id !== d.created_by.id ? html` · ${d.updated_by.name} 修改过` : ""}` : "";
  const rawSegs = d.segments || [];
  const selected = focusSegment && rawSegs.find((s) =>
    s.start_id === focusSegment.start_id && s.end_id === focusSegment.end_id && s.energy === focusSegment.energy);
  const segments = focusSegment ? (selected ? [selected] : []) : dedupeSegments(rawSegs);
  return html`
    <div class="detail-hero">${itemIcon(d)}<div class="grow"><div class="detail-title">${itemTitle(d)}</div>
      <div class="tiny muted row">${who}</div></div>
      ${cents != null ? html`<div class="detail-amount num">${money(cents)}</div>` : ""}</div>
    ${focusSegment && !selected ? html`<div class="callout warn" style="margin-top:12px">${raw(icon("warning", 18))}<span>所选分段已变化，请刷新能耗列表后重新选择。</span></div>` : ""}
    ${segments.map((s) => segmentCard(s, d, v, { focused: s === selected }))}
    <div class="card" style="margin-top:12px">${kv.map(([k, val]) => html`<div class="kv"><span>${k}</span><span>${val}</span></div>`)}</div>`;
}

/** 综合段和同区间的油段重复时只显示综合段，并过滤掉无意义的 0 耗电静置段。 */
export function dedupeSegments(segs) {
  const displayed = segs.filter((s) => s.kind !== "idle" || s.status !== "ok" || s.anomaly || s.idle_capped ||
    (s.idle_amount ?? s.amount ?? 0) > 0.05 || (s.energy === "combined" && s.elec_kwh > 0.05));
  const comb = displayed.filter((s) => s.energy === "combined" && s.status === "ok" &&
    (s.kind === "idle" ? s.elec_kwh != null : s.per100 != null && s.elec_per100 != null));
  return displayed.filter((s) => s.energy !== "fuel" || !comb.some((c) => c.start_id === s.start_id && c.end_id === s.end_id));
}

function fmtVal(x, unit) {
  return `${num(x)}${unit === "L" ? "L" : "kWh"}`;
}

function segmentCard(s, d, v, { focused = false } = {}) {
  const isComb = s.energy === "combined";
  const unit = s.energy === "fuel" || isComb ? "L" : "kWh";
  const title = isComb ? "本段综合能耗" : s.energy === "fuel" ? (s.kind === "idle" ? "本段静置耗油" : "本段油耗") : s.kind === "idle" ? (s.drive_part != null ? "本段静置耗电（拆分估算）" : "本段静置耗电") : "本段电耗";
  const uncertain = s.energy === "elec" ? "不确定：SOC 变化不足或估算误差过大" :
    s.energy === "fuel" && s.err != null && s.amount != null && Math.abs(s.amount) <= s.err
      ? "油量变化未超过油表分辨率" : "误差过大或未知，不显示单值";
  const idleSub = s.per_day != null
    ? `${num(s.days, 1)} 天 · ${num(s.per_day)} ${unit}/天${isComb && s.elec_kwh != null && s.days > 0 ? ` · ${num(s.elec_kwh / s.days)} kWh/天` : ""}`
    : s.drive_part != null
      ? (s.days > 0 ? `${num(s.days, 1)} 天 · 拆分估算` : "拆分估算")
      : s.distance >= 1
        ? "含行驶里程，整段计静置"
        : "估算 · 停车时长未知";
  const head = s.status !== "ok"
    ? html`<span class="badge warn">${{ missed: "有漏记，未计算", negative: "数据异常（消耗为负）", net_gain: "电量净回升，来源待确认（不推定漏充）", odo_conflict: "里程序列冲突，不计算", incomplete: "期间有汇总补能，不单独计算", uncertain }[s.status] || "无法计算"}</span>`
    : s.kind === "idle"
      ? html`<b class="num seg-big">${s.idle_capped ? "不可分辨" : num(s.idle_amount ?? s.amount)} <small>${s.idle_capped ? "静置余量" : unit}</small></b>
        ${isComb && s.elec_kwh != null ? html`<b class="num seg-big elec-c">${num(s.elec_kwh)} <small>${s.distance < 1 ? "kWh" : "kWh（本段用电）"}</small></b>` : ""}
        <span class="muted small">${idleSub}</span>${unit === "kWh" ? helpTip(IDLE_HELP) : ""}`
      : isComb
        ? html`<b class="num seg-big fuel-c">${num(s.per100)} <small>L</small></b><b class="num seg-big elec-c">${s.elec_per100 != null ? num(s.elec_per100) : "–"} <small>kWh</small></b><span class="muted small">/100km</span>`
        : html`<b class="num seg-big ${s.energy === "fuel" ? "fuel-c" : "elec-c"}">${num(s.per100)} <small>${unit}/100km</small></b>${qTag(s.quality, s.err100)}`;
  const parts = s.explain?.parts || [];
  const formula = parts.map((p) => {
    const evidence = p.metered != null ? html`<div class="tiny muted">区间内实录 ${num(p.metered)} ${p.unit || "kWh"} · 推算 ${num(p.estimated)} ${p.unit || "kWh"}</div>` : "";
    if (p.text) return html`<div>${p.text}</div>${evidence}`;
    const kText = p.k ? html`<span class="faint">（当时 k：${p.start_k && p.start_k !== p.k ? fixed(p.start_k, 4) + " → " : ""}${fixed(p.k, 4)} kWh/%${p.k_source === "default" ? "，按容量估算" : ""}）</span>` : "";
    return html`<div><b>${p.energy === "fuel" ? "油" : "电"}</b>：起点 ${p.start}（${fmtVal(p.start_value, p.unit)}）− 终点 ${p.end}（${fmtVal(p.end_value, p.unit)}）+ 期间补能 ${fmtVal(p.added, p.unit)} ${p.basis_adjustment ? `+ 校准基准修正 (${num(p.basis_adjustment)} kWh)` : ""}= <b>${fmtVal(p.amount, p.unit)}</b> ${kText}</div>${evidence}`;
  });
  const canMark = d.can_edit && s.end_id != null;
  // 里程几乎没动的段本来就只算静置，「不计入行驶能耗」对它没有意义
  const pureIdle = s.kind === "idle" && s.distance < 1;
  return html`<div class="card seg-card ${s.energy}${focused ? " focused" : ""}">
    <div class="row between"><span class="card-title">${title}</span><span class="tiny muted">${fmtDate(s.start_ts)} → ${fmtDate(s.end_ts)} · ${km(s.distance)} km</span></div>
    <div class="row wrap seg-head">${head}${s.anomaly ? html`<span class="badge warn">${{ high: "偏高", low: "偏低", parked: "疑似停放耗电", idle_high: "停车耗电偏高" }[s.anomaly]}</span>` : ""}</div>
    ${isComb && s.status === "ok" ? html`<div class="row wrap tiny muted" style="gap:12px">
      ${s.cost_per_km != null ? html`<span>每公里 ¥${fixed(s.cost_per_km)}</span>` : ""}
      ${s.equiv_per100 != null ? html`<span>等效油耗 ${num(s.equiv_per100)} L</span>` : ""}
      ${s.elec_share != null ? html`<span>电能占比 ${num(s.elec_share * 100, 0)}%</span>` : ""}</div>` : ""}
    ${parts.length ? html`<div class="formula">${formula}${s.kind === "idle" ? "" : html`<div>÷ ${km(s.distance)} km × 100</div>`}</div>` : ""}
    ${canMark ? html`<div class="seg-marks" data-energy="${s.energy}" data-start="${s.start_id}" data-end="${s.end_id}">
      <span class="tiny muted">标记这段的用车场景</span>
      <div class="chips wrap">${Object.entries(SEGMENT_TAGS).map(([k, l]) => html`<button class="chip sm ${s.tag === k ? "on" : ""}" data-tag="${k}">${l}</button>`)}</div>
      <label class="mini-check" ${pureIdle ? "hidden" : ""}><input type="checkbox" data-excl ${s.excluded ? "checked" : ""}> <span data-excl-text>${exclText(s.tag)}</span></label></div>` : ""}
  </div>`;
}

const IDLE_HELP = "停着时掉的电（哨兵、空调、自放电）。标成「哨兵/静置」且有行驶里程的段，按平时的行驶电耗估算并扣除行驶用电。缺少行驶基线时，整段用电计为静置。";

function exclText(tag) {
  return tag === "idle" ? "行驶部分也不计入「平时行驶能耗」均值（仍计入总能耗与花费）" : "不计入「平时行驶能耗」均值（仍计入总能耗与花费）";
}

function bindSegmentMarks(body, d, v, focusSegment = null) {
  $$(".seg-marks", body).forEach((box) => {
    const send = async (tag, excluded) => {
      const controls = $$("button, input", box);
      controls.forEach((control) => { control.disabled = true; });
      try {
        await api("/api/segments", { method: "PATCH", body: { vehicle_id: v.id, end_record_id: +box.dataset.end, start_record_id: +box.dataset.start, energy: box.dataset.energy, tag, excluded } });
        emit("data-changed");
        const latest = await api(`/api/records/${d.id}`);
        latest.type = "record";
        body.innerHTML = String(detailHtml(latest, v, focusSegment));
        bindSegmentMarks(body, latest, v, focusSegment);
        toast("已更新这段的标签");
      } catch (e) {
        toastError(e);
      } finally {
        controls.forEach((control) => { control.disabled = false; });
      }
    };
    const checkbox = $("[data-excl]", box);
    box.addEventListener("click", (e) => {
      const c = e.target.closest("[data-tag]");
      if (c) send(c.dataset.tag, checkbox.checked);
    });
    checkbox.addEventListener("change", () => {
      const checked = checkbox.checked;
      checkbox.checked = !checked;
      send($("[data-tag].on", box)?.dataset.tag || "normal", checked);
    });
  });
}

export function canEditCurrent() {
  return canEdit(currentVehicle());
}
