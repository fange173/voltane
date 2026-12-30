/* records.js — 时间线（记录 + 费用）、条目渲染、详情面板（含能耗算式与段标签） */
import { icon } from "./icons.js";
import { pending } from "./outbox.js";
import { currentRoute, navigate } from "./router.js";
import { listen, onLeave, resetView, setNav, setTitle, view } from "./shell.js";
import {
  chargeLabel,
  EXPENSE_LABEL,
  SEGMENT_TAGS,
  SNAPSHOT_TAGS,
  canEdit,
  currentVehicle,
  emit,
  forgetVehicle,
  fuelLevelText,
  gradeLabel,
  state,
} from "./state.js";
import { avatar, confirmDialog, emptyState, helpTip, qTag, sheet, skeleton, toast, toastError } from "./ui.js";
import { $, $$, api, esc, fixed, fmtDate, html, km, money, num, raw, segmentDuration, visibleTiming } from "./util.js";

import { bindRows as bindListRows, itemIcon, itemRow, itemTitle } from "./list-rows.js";
export { itemIcon, itemRow, itemTitle };
export const bindRows = (root) => bindListRows(root, openDetail);

/* ---------- 时间线页 ---------- */

export function localTimelineRows(entries, vehicleId, filter, query) {
  return entries.filter((x) => x.vehicle_id === vehicleId).map((x) => ({
    ...x.body, type: x.url.includes("expenses") ? "expense" : "record", pending: true, unconfirmed: x.unconfirmed, duplicate: x.duplicate, error: x.error, id: null,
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

export async function recordsPage({ query: routeQuery, started = performance.now() } = {}) {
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
  if (!filters.some(([k]) => k === filter)) filter = savedFilter = "";
  const primary = filters.filter(([k]) => ["", "fuel", "charge", "expense"].includes(k));
  const secondary = filters.filter(([k]) => !primary.some(([p]) => p === k));
  el.innerHTML = String(html`
    <div class="toolbar">
      <div class="rec-filterbar" id="rec-filters">${primary.map(([k,l]) => html`<button class="chip sm" data-v="${k}">${l}</button>`)}
        <select class="chip sm" id="rec-extra" aria-label="其他筛选条件"><option value="">筛选…</option>${secondary.map(([k,l]) => html`<option value="${k}">${l}</option>`)}</select>
      </div>
      <div class="search-box"><span class="muted">${raw(icon("search",18))}</span><input class="input" id="rec-q" aria-label="搜索地点、备注" placeholder="搜索地点、备注" value="${query}"></div>
      <button type="button" class="link-btn" id="rec-clear" hidden>清除筛选</button>
    </div>
    <button class="btn btn-sm" id="rec-local" hidden></button>
    <div id="rec-list">${skeleton(6,64)}</div>`);
  const extra = $("#rec-extra", el), clear = $("#rec-clear", el), localButton = $("#rec-local", el);
  localButton.onclick = () => import("./local-entries.js").then(m => m.openLocalEntries()).catch(toastError);
  function syncControls() {
    $$("#rec-filters button", el).forEach(b => {
      const selected = b.dataset.v === filter;
      b.classList.toggle("on", selected);
      b.setAttribute("aria-pressed", String(selected));
    });
    extra.value = secondary.some(([k]) => k === filter) ? filter : "";
    extra.classList.toggle("on", !!extra.value);
    clear.hidden = !(filter || query);
  }
  const input = $("#rec-q", el);
  let searchTimer;
  onLeave(() => clearTimeout(searchTimer));
  function selectFilter(value) {
    clearTimeout(searchTimer);
    query = input.value.trim();
    savedFilter = value;
    savedQuery = query;
    if (estimatedOnly && value !== ESTIMATED_ODO) return navigate("/records", { replace:true });
    filter = value;
    syncControls();
    load(true);
  }
  syncControls();
  $("#rec-filters").onclick = e => {
    const b = e.target.closest("button[data-v]");
    if (b && b.dataset.v !== filter) selectFilter(b.dataset.v);
  };
  extra.onchange = () => selectFilter(extra.value);
  clear.onclick = () => { input.value = ""; selectFilter(""); };
  function scheduleSearch(e) {
    clearTimeout(searchTimer);
    if (e.isComposing) return;
    searchTimer = setTimeout(() => {
      if (!live() || query === input.value.trim()) return;
      query = input.value.trim();
      syncControls();
      if (!estimatedOnly) savedQuery = query;
      load(true);
    }, 300);
  }
  input.addEventListener("input", scheduleSearch);
  input.addEventListener("compositionstart", () => clearTimeout(searchTimer));
  input.addEventListener("compositionend", scheduleSearch);
  const list = $("#rec-list");
  bindRows(list);
  const owner = state.user?.id;
  const live = () => list.isConnected && state.user?.id === owner && currentVehicle()?.id === v.id;
  let items = null;
  let remoteError = "";
  let next = null;
  let request = 0;
  let monthKm = {};
  const groups = new Map();
  let pager, pendingCount = 0;
  let firstPageStarted = started;
  const load = async (reset = false) => {
    if (!live()) return;
    const id = ++request;
    if (reset) {
      items = null;
      monthKm = {};
      if (id > 1) firstPageStarted = performance.now();
      next = null;
      list.innerHTML = String(skeleton(6, 64));
    }
    const p = new URLSearchParams({ vehicle_id: v.id, limit: 60, compact: true });
    if (["fuel", "charge", "snapshot", "expense", "estimated", ESTIMATED_ODO].includes(filter)) p.set("kind", filter);
    if (filter === "mine") p.set("mine", "true");
    if (filter === "anomaly") p.set("anomaly", "true");
    if (query) p.set("q", query);
    if (next) p.set("cursor", next);
    try {
      const r = await api("/api/records?" + p, { headers: { "X-Voltane-Account": String(owner) } });
      if (id !== request || !live()) return;
      const append = !reset && !!next && !!pager;
      const wasPartial = !!next;
      remoteError = "";
      items ??= [];
      for (const row of r.items) items.push(row);
      Object.assign(monthKm, r.month_km);
      next = r.next;
      if (append) {
        addRows(r.items);
        if (wasPartial !== !!next) groups.forEach(updateHead);
        drawPager();
      } else draw();
      if (reset && items.length) visibleTiming("records-interactive", firstPageStarted, live);
    } catch (e) {
      if (id === request && live()) {
        if (e.status === 403 || e.status === 404) {
          list.replaceChildren();
          forgetVehicle(v.id);
          return;
        }
        items ??= [];
        remoteError = e.message || "网络连接失败";
        if (next && pager) drawPager(); else draw();
      }
    }
  };
  function groupFor(m) {
    if (groups.has(m)) return groups.get(m);
    const section = document.createElement("section");
    section.className = "month-group";
    section.innerHTML = `<div class="month-head"><b></b><span></span>
      <div class="ledger-columns"><div>记录</div><div>时间</div><div>里程与详情</div><div>能耗与记录人</div><div>金额</div></div>
    </div><div class="card flush list"></div>`;
    section.querySelector("b").textContent = m.replace("-", " 年 ") + " 月";
    // A pending entry may predate the entire next server page.
    const after = [...groups.keys()].filter(key => key < m).sort().at(-1);
    list.insertBefore(section, groups.get(after)?.section ?? pager);
    const g = { m, section, head: section.querySelector(".month-head span"),
      body: section.querySelector(".list"), values: [], pins: [] };
    groups.set(m, g);
    return g;
  }
  function updateHead(g) {
    const text = monthSummary(g.values, monthKm[g.m], { partial: Boolean(filter || query || next) });
    g.head.replaceChildren(...text.split(" · ").filter(Boolean).map(part => {
      const el = document.createElement("span");
      el.className = "mh-part";
      el.textContent = part;
      return el;
    }));
  }
  function addRows(page, local = false) {
    const months = new Map();
    for (const it of page) {
      const m = it.occurred_at.slice(0, 7);
      if (!months.has(m)) months.set(m, []);
      months.get(m).push(it);
    }
    for (const [m, added] of months) {
      const g = groupFor(m);
      for (const it of added) g.values.push(it);
      let i = 0;
      for (const pin of g.pins) {
        const start = i;
        while (i < added.length && added[i].occurred_at > pin.time) i++;
        if (i > start) pin.node.insertAdjacentHTML("beforebegin", added.slice(start, i).map(it => String(itemRow(it))).join(""));
      }
      if (i < added.length) g.body.insertAdjacentHTML("beforeend", added.slice(i).map(it => String(itemRow(it))).join(""));
      if (local) g.pins = Array.from(g.body.children, (node, j) => ({node, time: added[j].occurred_at}));
      updateHead(g);
    }
  }
  function drawPager() {
    pager.replaceChildren();
    if (remoteError) {
      const note = document.createElement("p");
      note.className = "callout warn";
      note.textContent = remoteError;
      pager.appendChild(note);
    }
    if (remoteError || next) {
      const b = document.createElement("button");
      b.className = "btn btn-block btn-ghost";
      b.textContent = remoteError ? (next ? "重试加载下一页" : "重试读取服务器记录") : "加载更多";
      b.onclick = () => { b.disabled = true; load(!next); };
      pager.appendChild(b);
    } else if (items.length || pendingCount) {
      const end = document.createElement("p");
      end.className = "end-mark";
      end.textContent = pendingCount ? "— 服务器 " + items.length + " 条 · 本机待同步 " + pendingCount + " 条 —"
        : "— 共 " + items.length + " 条 —";
      pager.appendChild(end);
    }
  }
  function draw() {
    if (!live() || !items) return;
    let entries = [], localUnreadable = false;
    const bad = [];
    try { entries = pending(owner, bad); localUnreadable = bad.length > 0; } catch { localUnreadable = true; }
    localButton.hidden = !entries.length && !localUnreadable;
    localButton.textContent = localUnreadable ? "核对本机队列" : `本机全部待处理 ${entries.length} 笔`;
    const local = localTimelineRows(entries, v.id, filter, query).sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
    pendingCount = local.length;
    list.replaceChildren();
    groups.clear();
    if (localUnreadable) list.insertAdjacentHTML("afterbegin", '<p class="callout warn">本机有记录无法读取，请核对队列并备份。</p>');
    if (!items.length && !local.length) list.insertAdjacentHTML("beforeend", String(emptyState({
      ico: "list", title: remoteError ? "服务器记录暂不可用" : estimatedOnly && !query ? "没有里程估算的记录" : filter || query ? "没有符合条件的记录" : "还没有记录",
      text: remoteError || filter || query || !canEdit(v) ? "" : "点「＋」记第一笔",
    })));
    pager = document.createElement("div");
    list.appendChild(pager);
    addRows(local, true);
    addRows(items);
    drawPager();
  }
  listen("data-changed", async () => {
    const anchor = Array.from(list.querySelectorAll(".rec-row[data-id]")).find(row =>
      row.dataset.id && row.getBoundingClientRect().bottom > 80);
    const top = anchor?.getBoundingClientRect().top;
    const pages = Math.min(3, Math.ceil((items?.length || 0) / 60));
    let expected = request + 1;
    await load(true);
    for (let page = 1; anchor && live() && request === expected; page++) {
      const row = list.querySelector(`.rec-row[data-type="${anchor.dataset.type}"][data-id="${anchor.dataset.id}"]`);
      if (row) { window.scrollBy(0, row.getBoundingClientRect().top - top); break; }
      if (!next || remoteError || page >= pages) break;
      expected++;
      await load();
    }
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

export async function recordPermalink(ctx) {
  const owner = state.user, vid = state.vid;
  await recordsPage(ctx);
  if (currentRoute() === ctx && state.user === owner && state.vid === vid) {
    return openDetail("record", +ctx.params.id);
  }
}

export async function openDetail(type, id, { focusSegment = null } = {}) {
  const route = currentRoute(), owner = state.user, vid = state.vid;
  let d;
  try {
    d = await api(type === "expense" ? `/api/expenses/${id}` : `/api/records/${id}`, {
      headers: owner?.id ? { "X-Voltane-Account": String(owner.id) } : {},
    });
  } catch (e) {
    return toastError(e);
  }
  if (currentRoute() !== route || state.user !== owner || state.vid !== vid) return;
  d.type = type;
  const v = state.vehicles.find((x) => x.id === d.vehicle_id);
  if (!v) return;
  sheet({
    subtitle: v.name,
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
  const extra = [];
  const balance = [];
  const add = (k, val) => val != null && val !== "" && kv.push([k, val]);
  const addExtra = (k, val) => val != null && val !== "" && extra.push([k, val]);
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
      addExtra("加油前油量", fuelLevelText(d.fuel_level_before_pct, v) || null);
      addExtra("加油后油量", fuelLevelText(d.fuel_level_after_pct, v) || null);
      addExtra("当前电量", d.soc_before_pct != null ? num(d.soc_before_pct, 0) + "%" : null);
    }
    if (d.kind === "charge") {
      add("方式", chargeLabel(d.charge_type));
      add("电量", d.soc_before_pct != null || d.soc_after_pct != null ? `${d.soc_before_pct != null ? num(d.soc_before_pct, 0) + "%" : "?"} → ${d.soc_after_pct != null ? num(d.soc_after_pct, 0) + "%" : d.charge_to_limit ? "上限" : "?"}` : null);
      add("充电量", d.charge_kwh != null ? num(d.charge_kwh) + " kWh" + (d.estimated_fields?.includes("charge_kwh") ? "（推算）" : "") : null);
      if (d.charge_balance) {
        const b = d.charge_balance;
        balance.push(["SOC 折算", `${num(b.soc_kwh)} kWh（当时 k=${fixed(b.k, 4)} kWh/%${b.inferred_soc ? "，含推算读数" : ""}）`]);
        if (b.difference != null) balance.push(["桩表 − SOC 折算", `${num(b.difference)} kWh（对账差额，不等同于充电损耗）`]);
      }
      add("单价", d.charge_unit_price != null ? fixed(d.charge_unit_price, 3) + " 元/度" : null);
      addExtra("时长", d.charge_minutes != null ? Math.floor(d.charge_minutes / 60) + "小时" + (d.charge_minutes % 60) + "分" : null);
      if (d.energy_fee_cents != null) addExtra("电费 / 服务费", `${money(d.energy_fee_cents)} / ${money(d.service_fee_cents)}`);
      addExtra("当前油量", fuelLevelText(d.fuel_level_before_pct, v) || null);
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
  addExtra("备注", d.note);
  const who = d.created_by ? html`${avatar(d.created_by, "sm")} ${d.created_by.name} 记录${d.updated_by && d.updated_by.id !== d.created_by.id ? html` · ${d.updated_by.name} 修改过` : ""}` : "";
  const rawSegs = d.segments || [];
  const selected = focusSegment && rawSegs.find((s) =>
    s.start_id === focusSegment.start_id && s.end_id === focusSegment.end_id && s.energy === focusSegment.energy);
  const segments = focusSegment ? (selected ? [selected] : []) : dedupeSegments(rawSegs);
  // 先给票据事实（时间、数量、单价、金额），再给由它推出的分段能耗；进段看算式是第二层。
  const rows = items => items.map(([k, val]) => html`<div class="kv"><span>${k}</span><span>${val}</span></div>`);
  const compact = window.matchMedia?.("(max-width: 767px)").matches;
  const showExtra = !compact || !segments.length;
  const receipt = html`<div class="card receipt">${rows(kv)}
    ${showExtra ? rows(extra) : extra.length ? html`<details class="audit-fold"><summary>补充信息</summary>${rows(extra)}</details>` : ""}
    ${balance.length ? html`<details class="audit-fold"><summary>电量对账</summary>${rows(balance)}</details>` : ""}
  </div>`;
  const energy = segments.length ? html`<div class="detail-segments">${segments.map(s => segmentCard(s, d, v, { focused: s === selected }))}</div>` : "";
  return html`
    <div class="detail-hero">${itemIcon(d)}<div class="grow"><div class="detail-title">${itemTitle(d)}</div>
      <div class="tiny muted row">${who}</div></div>
      ${cents != null ? html`<div class="detail-amount num">${money(cents)}</div>` : ""}</div>
    ${focusSegment && !selected ? html`<div class="callout warn" style="margin-top:12px">${raw(icon("warning", 18))}<span>所选分段已变化，请刷新能耗列表后重新选择。</span></div>` : ""}
    <div class="detail-panels">${focusSegment ? [energy, receipt] : [receipt, energy]}</div>`;
}

/** 综合段和同区间的油段重复时只显示综合段，并过滤掉无意义的 0 耗电静置段。 */
export function dedupeSegments(segs) {
  const displayed = segs.filter((s) => s.kind !== "idle" || s.status !== "ok" || s.anomaly || s.idle_capped || s.idle_soc_required ||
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
  const duration = segmentDuration(s);
  const idleSub = [duration,
    s.per_day != null && `${num(s.per_day)} ${unit}/天`,
    s.drive_part != null ? "拆分估算" : s.distance >= 1 ? "含行驶里程，整段计静置" : "",
  ].filter(Boolean).join(" · ");
  const idleUnverified = s.idle_soc_required && s.idle_amount == null &&
    ["ok", "uncertain", "negative", "net_gain"].includes(s.status);
  const hasIdleReading = s.idle_soc_required && s.idle_amount != null;
  const head = idleUnverified ? html`<span class="badge warn">静置耗电待确认</span><span class="muted small">${duration}</span>`
    : s.status !== "ok" && !hasIdleReading
    ? html`<span class="badge warn">${{ missed: "有漏记，未计算", negative: "数据异常（消耗为负）", net_gain: "电量净回升，来源待确认（不推定漏充）", odo_conflict: "里程序列冲突，不计算", incomplete: "期间有汇总补能，不单独计算", uncertain }[s.status] || "无法计算"}</span>`
    : s.kind === "idle"
      ? html`<b class="num seg-big">${s.idle_capped ? "不可分辨" : num(s.idle_amount ?? s.amount)} <small>${s.idle_capped ? "静置余量" : unit}</small></b>
        ${isComb && s.elec_kwh != null ? html`<b class="num seg-big elec-c">${num(s.elec_kwh)} <small>${s.distance < 1 ? "kWh" : "kWh（本段用电）"}</small></b>` : ""}
        <span class="muted small">${idleSub}</span>${unit === "kWh" ? helpTip(IDLE_HELP) : ""}`
      : isComb
        ? html`<b class="num seg-big fuel-c">${num(s.per100)} <small>L</small></b><b class="num seg-big elec-c">${s.elec_per100 != null ? num(s.elec_per100) : "–"} <small>kWh</small></b><span class="muted small">/100km</span>`
        : html`<b class="num seg-big ${s.energy === "fuel" ? "fuel-c" : "elec-c"}">${num(s.per100)} <small>${unit}/100km</small></b>${qTag(s.quality, s.err100)}`;
  const parts = s.explain?.parts || [];
  const children = s.subsegments || [];
  const childBalance = s.subsegment_balance || 0;
  const childRemainder = s.subsegment_remainder || 0;
  const childDigits = childBalance || childRemainder ? 3 : 2;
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
    ${s.idle_balance_conflict ? html`<p class="tiny muted"><span class="badge warn">桩侧对账待确认</span> 本段仅计入静置损耗</p>` : ""}
    ${isComb && s.status === "ok" ? html`<div class="row wrap tiny muted" style="gap:12px">
      ${s.cost_per_km != null ? html`<span>每公里 ¥${fixed(s.cost_per_km)}</span>` : ""}
      ${s.equiv_per100 != null ? html`<span>等效油耗 ${num(s.equiv_per100)} L</span>` : ""}
      ${s.elec_share != null ? html`<span>电能占比 ${num(s.elec_share * 100, 0)}%</span>` : ""}</div>` : ""}
    ${s.may_include_parking ? html`<p class="tiny muted">${duration} · 可能含停车耗电</p>` : ""}
    ${children.length ? html`<details class="audit-fold"><summary>查看合并前的 ${children.length} 个子段</summary>
      <ul class="small muted">${children.map((p) => html`<li>${p.start_ts.slice(5).replace("T", " ")} → ${p.end_ts.slice(5).replace("T", " ")}<br>
        ${km(p.distance)} km · ${num(p.amount, childDigits)} kWh${p.per100 != null ? ` · ${num(p.per100)} kWh/100km` : ""}</li>`)}
        ${childBalance ? html`<li>补能对账差额 ${num(childBalance, 3)} kWh</li>` : ""}
        ${childRemainder ? html`<li>合并重算差额 ${num(childRemainder, 3)} kWh</li>` : ""}
      </ul>${childDigits === 3 ? html`<p class="small muted">合并用电 ${num(s.amount, 3)} kWh</p>` : ""}</details>` : ""}
    ${parts.length ? html`<details class="audit-fold" ${focused ? "open" : ""}><summary>计算依据</summary><div class="formula">${formula}${s.kind === "idle" ? "" : html`<div>÷ ${km(s.distance)} km × 100</div>`}</div></details>` : ""}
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
