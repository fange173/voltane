/* stats.js — 统计：能耗、花费、里程、日历（含月报）、年度报告 */
import { loadActivity } from "./year-activity.js";
import { barChart, donut, lineChart } from "./charts.js";
import { CATEGORY_ICON, icon } from "./icons.js";
import { navigate } from "./router.js";
import { listen, onLeave, resetView, setNav, setTitle, view } from "./shell.js";
import { CHARGE_LABEL, EXPENSE_LABEL, SEGMENT_TAGS, currentVehicle, forgetVehicle, gradeLabel, pref, savePref, state } from "./state.js";
import { bindRows, itemRow, showDetail as openDetail } from "./list-rows.js";
import { HELP_CPK, MIN_CENTS, MIN_KM, bindSegmented, changeTag, emptyState, helpTip, qTag, skeleton } from "./ui.js";
import { $, $$, api, esc, fixed, fmtDate, html, km, money, num, raw, segmentDuration, todayISO } from "./util.js";

const TABS = [["energy", "能耗"], ["cost", "花费"], ["mileage", "里程"], ["calendar", "日历"]];
const CAT_COLOR = { fuel: "fuel", elec: "elec", maintenance: "expense", insurance: "brand", other: "snapshot" };
const statsCache = new Map();
let statsReqId = 0;

async function loadStats(body, url, renderFn) {
  const reqId = ++statsReqId;
  const owner = state.user;
  const vid = Number(new URLSearchParams(url.split("?")[1]).get("vehicle_id"));
  const grant = state.vehicles.find(v => v.id === vid)?.cache_scope;
  // Aggregates spanning multiple memberships are not shown before revalidation.
  const key = owner?.id && grant ? grant + ":" + url : null;
  const entry = key ? statsCache.get(key) : null;
  const cached = entry?.data;
  const current = () => reqId === statsReqId && body.isConnected !== false && owner === state.user;
  if (cached) renderFn(cached);
  else if (body.dataset.statsUrl !== url) body.innerHTML = String(skeleton(3, 180));
  body.dataset.statsUrl = url;
  try {
    const d = await api(url, {headers: owner?.id ? {"X-Voltane-Account": String(owner.id)} : {}});
    if (current()) {
      body.querySelector("[data-retry-stats]")?.remove();
      if (key) {
        statsCache.set(key, {data:d,receivedAt:Date.now()});
        if (statsCache.size > 16) statsCache.delete(statsCache.keys().next().value);
      }
      if (cached && JSON.stringify(d) === JSON.stringify(cached)) return;
      renderFn(d);
    }
  } catch (e) {
    if (!current()) return;
    if (e.status === 403 || e.status === 404) {
      statsCache.clear();
      body.replaceChildren();
      if (vid) forgetVehicle(vid);
    }
    if (current() && e.status !== 403 && e.status !== 404) {
      if (!cached) body.replaceChildren();
      body.querySelector("[data-retry-stats]")?.remove();
      const retry=document.createElement("button"); retry.type="button"; retry.className="btn btn-block"; retry.dataset.retryStats="";
      retry.textContent = entry ? "上次更新 " + fmtDate(new Date(entry.receivedAt), {time:true}) + " · 重试" : "统计暂未加载 · 重试";
      retry.onclick = () => { retry.disabled=true; loadStats(body,url,renderFn); };
      body.prepend(retry);
    } else if (current()) {
      body.innerHTML = String(emptyState({ ico: "warning", title: "加载失败", text: e.message }));
    }
  }
}

function monthsAgo(n) {
  const d = new Date();
  d.setMonth(d.getMonth() - n + 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}
const RANGE_FROM = { "6m": () => monthsAgo(6), "12m": () => monthsAgo(12), year: () => `${new Date().getFullYear()}-01-01`, all: () => null };

function rangeSeg(id, cur, opts = [["6m", "近半年"], ["12m", "近一年"], ["all", "全部"]]) {
  return html`<div class="segmented range-seg" id="${id}">${opts.map(([k, l]) => html`<button data-v="${k}" class="${k === cur ? "on" : ""}">${l}</button>`)}</div>`;
}

export async function statsPage({ params }) {
  const tab = params.tab || pref("stats_tab", "energy");
  resetView();
  setNav(tab === "calendar" ? "calendar" : "stats");
  setTitle(tab === "calendar" ? "用车日历" : "统计");
  const v = currentVehicle();
  const el = view();
  if (!v) return navigate("/");
  el.innerHTML = String(html`<div class="stats-toolbar" id="stats-bar">
      <div class="segmented tabs-seg" id="stats-tabs">${TABS.map(([k, l]) => html`<button data-v="${k}" class="${k === tab ? "on" : ""}">${l}</button>`)}</div>
      <div id="stats-subbar"></div>
    </div>
    <div id="stats-body">${skeleton(3, 180)}</div>`);
  bindSegmented($("#stats-tabs"), (k) => {
    savePref("stats_tab", k);
    navigate("/stats/" + k, { replace: true });
  });
  listen("vehicle-changed", () => statsPage({ params }));
  const body = $("#stats-body");
  const run = () => ({ energy: energyTab, cost: costTab, mileage: mileageTab, calendar: calendarTab }[tab] || energyTab)(body, v);
  listen("data-changed", () => {
    statsCache.clear();
    run();
  });
  await run();
}

/* ---------- 能耗 ---------- */

async function energyTab(body, v) {
  const rk = pref("energy_range", "12m");
  const from = RANGE_FROM[rk]();
  await loadStats(body, `/api/stats/energy?compact=true&vehicle_id=${v.id}${from ? "&date_from=" + from : ""}`, (d) => {
    renderEnergyTab(body, v, rk, d);
  });
}

function renderEnergyTab(body, v, rk, d) {
  const trend = (segs) => segs.filter((s) => s.status === "ok" && s.kind === "drive" && !s.excluded && s.per100 != null);
  const fuelT = d.trends?.fuel ?? trend(d.segments.fuel || []);
  const elecT = d.trends?.elec ?? trend(d.segments.elec || []);
  const comb = (d.segments.combined || []).filter((s) => s.status === "ok");
  const tot = d.totals || {};
  const sharedDelta = v.has_elec && tot.elec?.drive?.reconciliation &&
    tot.elec.drive.reconciliation === tot.elec.overall?.reconciliation;
  const subbar = $("#stats-subbar");
  if (subbar) {
    subbar.innerHTML = String(rangeSeg("e-range", rk));
    bindSegmented($("#e-range", subbar), (k) => {
      savePref("energy_range", k);
      energyTab(body, v);
    });
  }
  body.innerHTML = String(html`
    <div class="kpi-grid stat-summary">
      ${v.has_fuel ? energyKpi("行驶油耗", tot.fuel?.drive, "L", "fuel") : ""}
      ${v.has_elec ? energyKpi("行驶电耗", tot.elec?.drive, "kWh", "elec", "", HELP.drive, sharedDelta) : ""}
      ${v.has_elec ? energyKpi("综合电耗", tot.elec?.overall, "kWh", "elec", "含静置", HELP.overall, sharedDelta) : ""}
      ${v.has_elec ? idleKpi(tot.elec?.idle) : ""}
    </div>
    ${sharedDelta ? html`<p class="tiny muted">行驶和综合电耗均含补能对账差额 ${num(tot.elec.drive.reconciliation)} kWh</p>` : ""}
    ${tot.elec?.overall?.parking_balance ? html`<p class="tiny muted">综合电耗含停车段对账余量 ${num(tot.elec.overall.parking_balance)} kWh，静置损耗未计这部分</p>` : ""}
    ${tot.elec?.idle?.balance_conflicts ? html`<p class="tiny muted">${tot.elec.idle.balance_conflicts} 段桩侧对账待确认，实录 SOC 观测仅计入静置损耗</p>` : ""}
    <nav class="stats-jumps" aria-label="能耗章节"><button type="button" class="jump-chip" data-jump="${v.has_fuel ? 'c-fuel' : 'c-elec'}">看趋势</button><button type="button" class="jump-chip" data-jump="seg-list">查分段</button>${d.charging ? html`<button type="button" class="jump-chip" data-jump="charge-calibration">充电校准</button>` : ""}</nav>
    <div class="chart-pair">
      ${v.has_fuel ? html`<div class="card chart-card"><div class="card-head"><span class="card-title"><i class="lg-dot fuel"></i>油耗趋势${helpTip("空心点表示估算段", "油耗趋势说明")}</span><span class="card-sub">${fuelT.length} 段 · L/100km</span></div>
        <div id="c-fuel" class="${fuelT.length < 2 ? "" : "chart-box"}"></div></div>` : ""}
      ${v.has_elec ? html`<div class="card chart-card"><div class="card-head"><span class="card-title"><i class="lg-dot elec"></i>电耗趋势${helpTip("仅统计行驶段，不含静置耗电", "电耗趋势说明")}</span><span class="card-sub">${elecT.length} 段 · kWh/100km</span></div>
        <div id="c-elec" class="${elecT.length < 2 ? "" : "chart-box"}"></div></div>` : ""}
    </div>
    <div class="card chart-card"><div class="card-head"><span class="card-title">每公里补能支出</span><span class="card-sub">当月油电实付 ÷ 里程，非行驶能耗</span></div><div id="c-cpk" class="${d.months.filter((m) => m.mileage > 0 && m.energy_cost_per_km != null).length < 2 ? "" : "chart-box"}"></div></div>
    ${d.charging ? chargingBlock(d.charging) : ""}
    ${comb.length ? html`<div class="section-title"><span>油电综合段</span><span>${d.combined_count ?? comb.length} 段</span></div>
      <div class="card flush list">${comb.slice().reverse().slice(0, 12).map((s) => html`<button class="list-item seg-row" data-energy="${s.energy}" data-start="${s.start_id}" data-end="${s.end_id}">
        <span class="grow"><span class="rec-title">${fmtDate(s.start_ts)} → ${fmtDate(s.end_ts)} <span class="muted tiny">${km(s.distance)} km · ${s.anchor === "full" ? "满到满" : "油表估算"}</span></span>
          <span class="rec-sub">${s.cost_per_km != null ? `¥${fixed(s.cost_per_km)}/km · ` : ""}${s.equiv_per100 != null ? `等效 ${num(s.equiv_per100)} L/100km · ` : ""}${s.elec_share != null ? `电能 ${num(s.elec_share * 100, 0)}%` : ""}</span></span>
        <span class="rec-right"><b class="num fuel-c">${num(s.per100)} L/100km</b><b class="num elec-c tiny">${s.elec_per100 != null ? num(s.elec_per100) + " kWh/100km" : "–"}</b></span></button>`)}</div>` : ""}
    <div class="section-title"><span>能耗分段</span><span class="tiny">点击可查看算式、标记场景或排除</span></div>
    ${rangeSeg("seg-filter", "all", [["all", "全部"], ["valid", "有效分段"], ["idle", "静置"], ["review", "待确认"]])}
    <div class="card flush list" id="seg-list">${segList(v, d)}</div>`);
  bindSegmented($("#seg-filter", body), (filter) => {
    $("#seg-list", body).innerHTML = String(html`${segList(v, d, filter)}`);
  });
  $(".stats-jumps", body).onclick = e => {
    const id = e.target.closest("[data-jump]")?.dataset.jump;
    if (!id) return;
    const target = body.querySelector("#" + id);
    if (target) { target.tabIndex = -1; target.focus({preventScroll:true}); target.scrollIntoView({block:"start"}); }
  };
  const lbl = (s) => fmtDate(s.end_ts);
  if (v.has_fuel && fuelT.length < 2) $("#c-fuel", body).innerHTML = trendEmpty(fuelT, "油耗", "L/100km", "两次加满之间");
  else if (v.has_fuel) lineChart($("#c-fuel", body), { labels: fuelT.map(lbl), series: [{ name: "油耗", color: "fuel", values: fuelT.map((s) => s.per100), hollow: fuelT.map((s) => s.quality !== "A") }], unit: " L/100km", tipLabel: (i) => `${fmtDate(fuelT[i].start_ts)} → ${fmtDate(fuelT[i].end_ts)} · ${km(fuelT[i].distance)}km` });
  if (v.has_elec && elecT.length < 2) $("#c-elec", body).innerHTML = trendEmpty(elecT, "电耗", "kWh/100km", "两条带电量的记录之间");
  else if (v.has_elec) lineChart($("#c-elec", body), { labels: elecT.map(lbl), series: [{ name: "电耗", color: "elec", values: elecT.map((s) => s.per100), hollow: elecT.map((s) => s.quality !== "A") }], unit: " kWh/100km", tipLabel: (i) => `${fmtDate(elecT[i].start_ts)} → ${fmtDate(elecT[i].end_ts)} · ${km(elecT[i].distance)}km` });
  const months = d.months;
  if (months.filter((m) => m.energy_cost_per_km != null).length < 2) $("#c-cpk", body).innerHTML = `<div class="trend-compact"><span class="muted">至少要有两个月的里程和花费才能画趋势</span></div>`;
  else lineChart($("#c-cpk", body), { labels: months.map((m) => m.month.slice(2).replace("-", "/")), series: [{ name: "每公里", color: "brand", values: months.map((m) => m.energy_cost_per_km) }], unit: " 元", area: false, fmt: (x) => (+x).toFixed(2) });
  if (d.charging) {
    const types = d.charging.types.filter((t) => t.kwh > 0);
    const colors = ["elec", "brand", "fuel", "expense", "snapshot"];
    donut($("#c-ctype", body), { items: types.map((t, i) => ({ label: CHARGE_LABEL[t.type], value: t.kwh, color: colors[i % colors.length] })), size: 140, thickness: 18,
      center: `<b class="num">${num(types.reduce((a, t) => a + t.kwh, 0), 0)}</b><small>kWh</small>` });
    if (d.charging.soc_start.some((x) => x > 0)) {
      barChart($("#c-soc", body), {
        labels: d.charging.soc_start.map((_, i) => `${i * 10}`),
        tipLabel: (i) => `电量 ${i * 10}%–${(i + 1) * 10}%`,
        series: [{ name: "充电", color: "elec", values: d.charging.soc_start }],
        unit: " 次",
        height: 156,
        fmt: (x) => Math.round(x),
      });
    } else {
      $("#c-soc", body).innerHTML = `<div class="chart-empty" style="height:156px">充电时填上开始电量，这里会显示你习惯在多少电量时充电</div>`;
    }
  }
  body.onclick = (event) => {
    const b = event.target.closest(".seg-row");
    if (!b?.dataset.end) return;
    openDetail("record", +b.dataset.end, {
      focusSegment: { energy: b.dataset.energy, start_id: +b.dataset.start, end_id: +b.dataset.end },
    });
  };
}

const HELP = {
  drive: "只算开车时的能耗：不含静置段，也不含你勾了「不计入行驶能耗」的段。有效短段仍计入行驶汇总。趋势仅显示达到最短里程的分段。有实测分段优先按各段归期；跨月行驶段按里程、静置按时间分摊。",
  overall: "所有段合计的用电 ÷ 里程，包括停着时的耗电（哨兵、空调等），反映实际花掉的电。",
  idle: "停车期间掉的电。里程几乎没动的段直接算静置。标成「哨兵/静置」且有行驶里程的段，按平时的行驶电耗估算并扣除行驶用电。缺少行驶基线时，整段用电计为静置。",
};

/** 趋势点少于 2 个时画不成线，改成紧凑信息条。 */
function trendEmpty(list, name, unit, how) {
  const one = list[0];
  if (!one) return String(html`<div class="trend-compact"><span class="muted">还没有可用的${name}段，${how}就是一段</span></div>`);
  return String(html`<div class="trend-compact">
    <span>第 1 段：<b class="num">${num(one.per100)}</b> <small class="muted">${unit}</small> <span class="tiny muted">（${fmtDate(one.start_ts)} → ${fmtDate(one.end_ts)} · ${km(one.distance)} km）</span></span>
    <span class="tiny muted">再多一段即可生成趋势线</span>
  </div>`);
}

function energyKpi(label, t, unit, tone, sub = "", help = "", sharedDelta = false) {
  return html`<div class="kpi card ${tone}"><div class="kpi-label">${raw(icon(tone === "fuel" ? "fuel" : "bolt", 16))}${label}${help ? helpTip(help, label + "说明") : ""}</div>
    <div class="kpi-value num">${t?.per100 != null ? num(t.per100) : "–"}<small>${unit}/100km</small></div>
    <div class="kpi-foot">${t ? html`<span class="tiny muted">${km(t.distance)} km${sub ? " · " + sub : ""}</span>${qTag(t.quality)}${t.reconciliation && !sharedDelta ? html`<span class="tiny muted">含补能对账差额 ${num(t.reconciliation)} ${unit}</span>` : ""}` : html`<span class="tiny muted">还没有可用的段</span>`}</div></div>`;
}

const isEstimatedOnlyIdle = (idle) => Boolean(idle?.estimated_amount > 0 && !(idle?.measured_amount > 0));

function idleQuantity(idle) {
  if (idle?.unresolved_count && !idle.amount) return "不可分辨";
  return (idle?.unresolved_count ? "已辨认约 " : "") + num(idle?.amount, 1) + " kWh";
}

function idleKpi(idle) {
  const estimatedOnly = isEstimatedOnlyIdle(idle);
  const parts = [];
  if (idle?.unresolved_count) parts.push(`${idle.unresolved_count} 段受总量封顶，静置余量不可分辨`);
  if (idle?.share != null) parts.push(`约占总用电 ${num(idle.share * 100, 1)}%`);
  if (idle?.per_day != null && idle.per_day > 0) parts.push(`快照日均 ${num(idle.per_day)} kWh`);
  const summary = idle?.estimated_amount > 0
    ? `其中估算 ${num(idle.estimated_amount, 1)} kWh` : idle?.amount != null ? "按本期静置段统计" : "还没有可用的静置段";
  const label = estimatedOnly ? "估算静置损耗" : "静置损耗";
  return html`<div class="kpi card"><div class="kpi-label">${raw(icon("gauge", 16))}${label}${helpTip([HELP.idle, ...parts].join(" "), "静置损耗说明")}</div>
    <div class="kpi-value num">${idle?.unresolved_count && !idle.amount ? "不可分辨" : idle?.amount != null ? html`${idle.estimated_amount > 0 || idle.unresolved_count ? "约 " : ""}${num(idle.amount, 1)}<small>kWh</small>` : "—"}</div>
    <div class="kpi-foot"><span class="tiny muted">${summary}</span></div></div>`;
}

function calibMetric(label, value, unit, digits) {
  return html`<div><span class="tiny muted">${label}</span><div class="num big-mid">${fixed(value, digits)} <small>${unit}</small></div></div>`;
}

function chargingBlock(c) {
  return html`<div class="grid-2 resp-2">
    <div class="card" style="display:flex;flex-direction:column"><div class="card-head"><span class="card-title">充电方式</span><span class="card-sub">按度数</span></div>
      <div class="donut-row" style="flex:1"><div id="c-ctype"></div><div class="legend">${c.types.map((t, i) => html`<div class="lg-row"><i class="lg-dot ${["elec", "brand", "fuel", "expense", "snapshot"][i % 5]}"></i><span class="grow">${CHARGE_LABEL[t.type]}</span><span class="num">${num(t.kwh, 0)}</span><span class="muted tiny">${t.avg_price != null ? "¥" + fixed(t.avg_price, 2) + "/度" : ""}</span></div>`)}</div></div></div>
    <div class="card"><div class="card-head"><span class="card-title">开始充电时的电量</span><span class="card-sub">次数分布 (%)</span></div><div id="c-soc" style="width:100%;min-height:156px"></div></div>
  </div>
  <div class="card k-card" id="charge-calibration"><div class="row between wrap"><span class="card-title">${raw(icon("battery", 18))}充电校准与容量${helpTip("每 1% 桩侧用电（系数 k）含充电损耗；满充预计用电 = k × 100；电池容量按 90% 效率估算，非实测容量。", "充电校准说明")}</span>${c.k_source === "default" ? html`<span class="badge">按电池容量估算</span>` : c.k_source === "none" ? html`<span class="badge warn">未校准</span>` : html`<span class="badge ok">已按 ${c.sample_count ?? c.samples?.length ?? 0} 次充电校准</span>`}</div>
    <div class="calib-grid">
      ${calibMetric("每 1% 桩侧用电", c.k, "kWh/%", 3)}
      ${c.k_ac != null ? calibMetric("慢充", c.k_ac, "kWh/%", 3) : ""}
      ${c.k_dc != null ? calibMetric("快充", c.k_dc, "kWh/%", 3) : ""}
      ${c.k != null ? calibMetric("满充预计用电（桩侧）", c.k * 100, "kWh", 1) : ""}
      ${c.capacity_est != null ? calibMetric("可用电池容量（估算）", c.capacity_est, "kWh", 1) : ""}
    </div></div>`;
}

function segList(v, d, filter = "all") {
  const recent = d.recent_segments ?? [...(d.segments.fuel || []), ...(d.segments.elec || [])].sort((a, b) => (a.end_ts < b.end_ts ? 1 : -1)).slice(0, 40);
  const usable = (s) => s.status === "ok" && (s.kind !== "idle" || !s.idle_soc_required || s.idle_amount != null);
  const filters = { valid: (s) => usable(s) && !s.excluded, idle: (s) => s.kind === "idle", review: (s) => !usable(s) || s.anomaly || s.idle_capped };
  const all = filter === "all" ? recent : d.filtered_segments?.[filter] ?? recent.filter(filters[filter]);
  if (!all.length && filter !== "all") return emptyState({ ico: "chart", title: "当前范围没有符合条件的分段" });
  const guide = [v.has_fuel && "两次「加满」之间", v.has_elec && "两条带电量的记录之间"].filter(Boolean);
  if (!all.length) return emptyState({ ico: "chart", title: "还没有能耗段", text: `${guide.join("、或")}就是一段` });
  return all.map((s) => {
    const quantityUnit = s.energy === "fuel" ? "L" : "kWh";
    const unit = `${quantityUnit}/100km`;
    const uncertain = s.energy === "elec" ? "SOC 不足以判定" : s.energy === "fuel" && s.amount != null && Math.abs(s.amount) <= s.err ? "低于油表分辨率" : "误差大或未知";
    const splitIdle = s.status === "ok" && s.kind === "idle" && s.drive_part != null;
    const val = s.idle_balance_conflict
      ? html`<span class="badge warn">桩侧对账待确认</span><span class="tiny muted">静置约 ${num(s.idle_amount)} kWh</span>`
      : s.idle_soc_required && s.idle_amount == null && ["ok", "uncertain", "negative", "net_gain"].includes(s.status)
      ? html`<span class="badge warn">静置耗电待确认</span>` : !usable(s) ? html`<span class="badge warn">${{ missed: "漏记", negative: "异常", net_gain: "净回升·来源待确认", odo_conflict: "里程冲突", incomplete: "含汇总", uncertain }[s.status] || "–"}</span>`
      : splitIdle ? html`<b class="num">${s.idle_capped ? "静置不可分辨" : `约 ${num(s.idle_amount)} ${quantityUnit}`}</b><span class="tiny muted">共耗 ${num(s.amount)} ${quantityUnit}</span>`
      : s.kind === "idle" ? html`<b class="num">共耗 ${num(s.idle_amount ?? s.amount)} ${quantityUnit}</b>` : html`<b class="num ${s.energy === "fuel" ? "fuel-c" : "elec-c"}">${s.kind === "short" ? `共耗 ${num(s.amount)} ${quantityUnit}` : `${num(s.per100)} ${unit}`}</b>`;
    const tags = [];
    // 静置段只出一个徽章；只有拆出了行驶部分的段，「不计入行驶能耗」才有意义
    if (s.kind === "idle") tags.push(html`<span class="badge">静置${s.per_day != null ? ` ${num(s.per_day)} ${quantityUnit}/天` : ""}</span>`);
    if (s.kind === "short") tags.push(html`<span class="badge">短段</span>`);
    if (s.tag !== "normal" && s.tag !== "idle") tags.push(html`<span class="badge brand">${SEGMENT_TAGS[s.tag]}</span>`);
    if (s.excluded && (s.kind !== "idle" || s.drive_part != null)) tags.push(html`<span class="badge">已排除</span>`);
    if (s.anomaly) tags.push(html`<span class="badge warn">${{ high: "偏高", low: "偏低", parked: "停放", idle_high: "耗电偏高" }[s.anomaly]}</span>`);
    const subParts = splitIdle
      ? [`行驶 ${km(s.distance)} km`, s.energy === "fuel" ? "估算静置耗油" : "估算静置耗电", segmentDuration(s)]
      : [`${km(s.distance)} km`, segmentDuration(s), s.may_include_parking && s.anomaly !== "parked" ? "可能含停车耗电" : "", s.quality !== "A" ? "估算" : ""];
    return html`<button class="list-item seg-row" data-energy="${s.energy}" data-start="${s.start_id}" data-end="${s.end_id}">
      <span class="ico sm ${s.energy === "fuel" ? "fuel" : "elec"}">${raw(icon(s.energy === "fuel" ? "fuel" : "bolt", 16))}</span>
      <span class="grow"><span class="rec-title">${fmtDate(s.start_ts)} → ${fmtDate(s.end_ts)} ${tags}</span><span class="rec-sub">${subParts.filter(Boolean).join(" · ")}</span></span>
      <span class="rec-right">${val}</span></button>`;
  });
}

/* ---------- 花费 ---------- */

let costView = "bars";
async function costTab(body, v) {
  const rk = pref("cost_range", "12m");
  const scope = pref("cost_scope", "vehicle");
  const from = RANGE_FROM[rk]();
  await loadStats(body, `/api/stats/cost?${scope === "vehicle" ? "vehicle_id=" + v.id + "&" : ""}${from ? "date_from=" + from : ""}`, (d) => {
    renderCostTab(body, v, rk, scope, d);
  });
}

function renderCostTab(body, v, rk, scope, d) {
  const months = d.months || [];
  const hasSummary = months.some((m) => m.summary > 0);
  const paidTotal = amountText(d.total_cents, d.energy_cost_missing, false);
  const paidNote = d.energy_cost_missing ? `${d.energy_cost_missing} 笔金额未填` : (d.from ? `${d.from} 起` : "");
  const mMode = pref("cost_month_mode", "all");
  const subbar = $("#stats-subbar");
  if (subbar) {
    subbar.innerHTML = String(html`
      ${state.vehicles.length > 1 ? html`<div class="segmented range-seg" id="c-scope"><button data-v="vehicle" class="${scope === "vehicle" ? "on" : ""}">当前车辆</button><button data-v="all" class="${scope === "all" ? "on" : ""}">全部车辆</button></div>` : ""}
      ${rangeSeg("c-range", rk, [["year", "今年"], ["12m", "近一年"], ["all", "全部"]])}
    `);
    bindSegmented($("#c-range", subbar), (k) => {
      savePref("cost_range", k);
      costTab(body, v);
    });
    const sc = $("#c-scope", subbar);
    if (sc) bindSegmented(sc, (k) => {
      savePref("cost_scope", k);
      costTab(body, v);
    });
  }
  body.innerHTML = String(html`
    <div class="kpi-grid stat-summary">
      <div class="kpi card"><div class="kpi-label">${raw(icon("wallet", 16))}本期实付</div>
        <div class="kpi-value num" id="cost-paid"></div><div class="kpi-foot"><span class="tiny muted" id="cost-paid-note"></span></div></div>
      <div class="kpi card"><div class="kpi-label">每公里成本${helpTip(HELP_CPK, "每公里成本说明")}</div><div class="kpi-value num">${d.cost_per_km != null ? "¥" + fixed(d.cost_per_km) : "–"}</div><div class="kpi-foot"><span class="tiny muted">含摊销 · ${d.cost_per_km != null && d.amortized_cents != null ? money(d.amortized_cents) + " ÷ " : ""}${km(d.mileage)} km</span></div></div>
    </div>
    <div class="card chart-card">
      <div class="card-head wrap"><span class="card-title monthly-title">${d.energy_cost_missing ? "月度已知实付" : "月度实付"}<span class="tiny muted">元${hasSummary ? "（含历史汇总）" : ""}</span></span>
        <div class="segmented chart-switch" id="c-view" aria-label="图表类型"><button class="${costView === "bars" ? "on" : ""}" data-v="bars">柱状图</button><button class="${costView === "heat" ? "on" : ""}" data-v="heat">热力图</button></div>
      </div>
      <div class="segmented chart-switch" id="c-mmode"><button data-v="all" class="${mMode === "all" ? "on" : ""}">全部</button><button data-v="energy" class="${mMode === "energy" ? "on" : ""}">仅油电</button></div>
      <div id="cost-heat" hidden></div>
      <div id="c-month" class="chart-box"></div>
      <div class="legend inline" id="c-mleg"></div></div>
    <div class="grid-2 resp-2">
      <div class="card" id="cost-categories">
        <div class="card-head wrap">
          <span class="card-title">${d.energy_cost_missing ? "已知实付分类" : "花费分类"}</span>
          <div class="segmented chart-switch" id="cat-view"><button class="on" data-v="ring">环图</button><button data-v="rank">排行</button></div>
        </div>
        <div class="donut-row">
          <div id="c-donut"></div>
          <div class="legend">${d.categories.map(c => html`<div class="lg-row" style="--share:${(c.share || 0) * 100}%;--tone:var(--${catTone(c.key)})">
            <i class="lg-dot ${catTone(c.key)}"></i><span class="grow">${c.label}</span>
            <span class="num">${money(c.cents, { digits: 2 })}</span>
            <span class="muted tiny">${c.share != null ? num(c.share * 100, 1) + "%" : "–"}</span>
          </div>`)}</div>
        </div>
        ${d.categories.length > 7 ? html`<p class="tiny muted cat-more">图例显示前7类，排行可查全部${d.categories.length}类</p>` : ""}
      </div>
      <div class="card chart-card"><div class="card-head"><span class="card-title">累计实付</span></div><div id="c-cum" class="chart-box"></div></div>
    </div>
    <div class="chart-pair">
      ${d.prices?.fuel?.length > 1 ? html`<div class="card chart-card"><div class="card-head"><span class="card-title"><i class="lg-dot fuel"></i>油价走势</span><span class="card-sub">元/L（实付）</span></div><div id="c-pf" class="chart-box"></div></div>` : ""}
      ${d.prices?.elec?.length > 1 ? html`<div class="card chart-card"><div class="card-head"><span class="card-title"><i class="lg-dot elec"></i>电价走势</span><span class="card-sub">元/度（实付）</span></div><div id="c-pe" class="chart-box"></div></div>` : ""}
    </div>
    ${d.places?.length ? html`<div class="section-title"><span>常去的地点</span></div><div class="card flush list">${d.places.slice(0, 8).map((p) => html`<div class="list-item">
      <span class="ico sm ${p.kind === "fuel" ? "fuel" : "elec"}">${raw(icon(p.kind === "fuel" ? "fuel" : "bolt", 16))}</span><span class="grow">${p.name}<div class="tiny muted">${p.count} 次 · ${money(p.cents, { digits: 0 })}</div></span>
      <span class="num">${p.avg_price != null ? "¥" + fixed(p.avg_price, p.kind === "fuel" ? 2 : 3) : "–"}<small class="muted">/${p.kind === "fuel" ? "L" : "度"}</small></span></div>`)}</div>` : ""}`);
  $("#cost-paid", body).textContent = paidTotal;
  $("#cost-paid-note", body).textContent = paidNote;
  const labels = months.map((m) => m.month.slice(2).replace("-", "/"));
  const yuan = (x) => (x / 100);
  const matrix = $("#cost-heat", body);
  const bars = $("#c-month", body);
  const legend = $("#c-mleg", body);
  const drawMonthChart = (mode) => {
    const allCats = [
      { name: "加油", color: "fuel", values: months.map((m) => yuan(m.fuel)) },
      { name: "充电", color: "elec", values: months.map((m) => yuan(m.elec)) },
      { name: "保养维修", color: "expense", values: months.map((m) => yuan(m.maintenance)) },
      { name: "保险", color: "brand", values: months.map((m) => yuan(m.insurance)) },
      { name: "其他", color: "snapshot", values: months.map((m) => yuan(m.other)) },
    ];
    const ser = mode === "energy" ? allCats.slice(0, 2) : allCats;
    matrix.hidden = costView !== "heat";
    bars.hidden = legend.hidden = !matrix.hidden;
    if (!matrix.hidden) {
      drawCostHeat(matrix, months, ser, scope === "vehicle" ? v.id : null);
      return;
    }
    barChart(bars, {
      labels, stacked: true, fmt: (x) => (x >= 1000 ? (x / 1000).toFixed(1) + "k" : Math.round(x)), tipFmt: (x) => "¥" + num(x),
      series: ser,
    });
    legend.innerHTML = String(html`${ser.map((s) => html`<span><i class="lg-dot ${s.color}"></i>${s.name}</span>`)}`);
  };
  drawMonthChart(mMode);
  const currentMode = bindSegmented($("#c-mmode", body), (mode) => {
    savePref("cost_month_mode", mode);
    drawMonthChart(mode);
  });
  bindSegmented($("#c-view", body), (type) => {
    costView = type;
    drawMonthChart(currentMode());
  });
  bindSegmented($("#cat-view", body), type => {
    $("#cost-categories", body).classList.toggle("ranked", type === "rank");
  });
  donut($("#c-donut", body), { items: d.categories.filter(c => c.cents > 0).map(c => ({ label: c.label, value: c.cents, color: catTone(c.key) })), size: 140, thickness: 18,
    center: `<b class="num">${esc(money(d.total_cents, { digits: 0 }))}</b><small>合计</small>` });
  const cumulative = months.map((m) => yuan(m.cumulative));
  const partial = months.map((m) => Boolean(m.cumulative_missing));
  const cumulativeBox = $("#c-cum", body);
  lineChart(cumulativeBox, { labels, series: [{ name: partial.some(Boolean) ? "累计已知实付" : "累计", color: "brand", values: cumulative }], fmt: (x) => (x >= 1000 ? (x / 1000).toFixed(1) + "k" : num(x)),
    tipLabel: (i) => [labels[i], partial[i] ? `${months[i].cumulative_missing} 笔金额未填` : ""].filter(Boolean).join(" · ") });
  if (partial.some(Boolean)) cumulativeBox.closest(".card")?.querySelector(".card-title")?.replaceChildren("累计已知实付");
  const priceChart = (id, rows, groups, labelOf) => {
    const box = $(id, body);
    if (!box) return;
    const g = Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
    const ts = [...new Set(rows.map((r) => r.ts.slice(0, 10)))].sort();
    const colors = ["fuel", "brand", "elec"];
    lineChart(box, {
      labels: ts.map((t) => fmtDate(t)), area: g.length === 1, fmt: (x) => (+x).toFixed(2),
      series: g.map((k, i) => ({ name: labelOf(k), color: colors[i], values: ts.map((t) => rows.find((r) => r.group === k && r.ts.startsWith(t))?.price ?? null) })),
    });
  };
  const count = (rows) => rows.reduce((a, r) => ((a[r.group] = (a[r.group] || 0) + 1), a), {});
  if (d.prices?.fuel?.length > 1) priceChart("#c-pf", d.prices.fuel, count(d.prices.fuel), gradeLabel);
  if (d.prices?.elec?.length > 1) priceChart("#c-pe", d.prices.elec, count(d.prices.elec), (k) => CHARGE_LABEL[k] || k);
}

// 与堆叠柱共用月份和分类，所有行使用同一金额标尺。
function drawCostHeat(box, months, series, vehicleId) {
  if (!months.length) {
    box.innerHTML = '<p class="muted small">暂无月度数据</p>';
    return;
  }
  const peak = Math.max(0, ...series.flatMap(s => s.values));
  box.innerHTML = String(html`
    <div class="heat-scroll"><table class="cost-matrix" style="min-width:${72 + months.length * 52}px">
      <thead><tr><th scope="col">分类</th>${months.map(m => html`<th scope="col">${m.month.slice(2).replace("-", "/")}${m.energy_cost_missing ? "*" : ""}</th>`)}</tr></thead>
      <tbody>${series.map(s => html`<tr style="--tone:var(--${s.color})">
        <th scope="row">${s.name}</th>${s.values.map((x, i) => {
          const m = months[i];
          const note = m.energy_cost_missing ? ` · 当月有${m.energy_cost_missing}笔补能金额未填` : "";
          const label = `${m.month} · ${s.name} · ${x > 0 ? "¥" + fixed(x) : "无已知支出"}${note}`;
          const level = x > 0 ? 15 + 85 * Math.sqrt(x / peak) : 0;
          return html`<td><button data-month="${m.month}" tabindex="-1" title="${label}" style="--level:${level.toFixed(1)}%" aria-label="${label}"></button></td>`;
        })}
      </tr>`)}</tbody>
    </table></div>
    <div class="heat-detail">
      <output class="small num"></output>
      ${vehicleId ? html`<button class="link-btn">查看该月日历 ›</button>` : ""}
    </div>
    <p class="tiny muted">颜色越深，已知实付越高。空白表示无已知支出。${months.some(m => m.energy_cost_missing) ? "* 当月有补能金额未填。" : ""}</p>`);
  const scroll = $(".heat-scroll", box);
  const output = $("output", box);
  const cells = $$("td button", box);
  const reveal = cell => {
    const rect = cell.getBoundingClientRect();
    const left = rect.left - scroll.getBoundingClientRect().left;
    if (left < 70 || left + rect.width > scroll.clientWidth) {
      scroll.scrollLeft += left + rect.width / 2 - (scroll.clientWidth + 70) / 2;
    }
  };
  let selected;
  const select = cell => {
    if (selected) {
      selected.tabIndex = -1;
      selected.classList.remove("selected");
    }
    selected = cell;
    selected.tabIndex = 0;
    reveal(cell);
    selected.classList.add("selected");
    output.textContent = selected.getAttribute("aria-label");
  };
  // 默认选中最近有支出的月份中金额最高的类别。
  const last = months.findLastIndex((_, i) => series.some(s => s.values[i] > 0));
  const col = last < 0 ? months.length - 1 : last;
  const row = series.reduce((best, s, i) => s.values[col] > series[best].values[col] ? i : best, 0);
  select(cells[row * months.length + col]);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => reveal(selected)).observe(scroll);
  scroll.onclick = e => {
    const cell = e.target.closest("td button");
    if (cell) select(cell);
  };
  scroll.onkeydown = e => {
    const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -months.length, ArrowDown: months.length }[e.key];
    if (!delta || !e.target.matches("td button")) return;
    e.preventDefault();
    const i = cells.indexOf(e.target);
    if (e.key === "ArrowLeft" && i % months.length === 0) return;
    if (e.key === "ArrowRight" && (i + 1) % months.length === 0) return;
    if (cells[i + delta]) {
      select(cells[i + delta]);
      selected.focus();
    }
  };
  if (vehicleId) $(".heat-detail button", box).onclick = () => {
    calendarVehicle = vehicleId;
    calMonth = selected.dataset.month;
    selectedDay = returnToDay = null;
    navigate("/stats/calendar");
  };
}

function catTone(key) {
  if (key === "fuel") return "fuel";
  if (key === "elec") return "elec";
  if (["maintenance", "repair", "tires"].includes(key)) return "expense";
  if (key === "insurance") return "brand";
  return "snapshot";
}

/* ---------- 里程 ---------- */

async function mileageTab(body, v) {
  await loadStats(body, `/api/stats/mileage?vehicle_id=${v.id}`, (d) => {
    renderMileageTab(body, d);
  });
}

function renderMileageTab(body, d) {
  const subbar = $("#stats-subbar");
  if (subbar) subbar.innerHTML = "";
  const months = (d.months || []).slice(-24);
  const hasLy = months.some((m) => m.last_year);
  const thisMonth = months[months.length - 1];
  body.innerHTML = String(html`
    <div class="kpi-grid">
      <div class="kpi card"><div class="kpi-label">${raw(icon("gauge", 16))}当前里程</div><div class="kpi-value num">${km(d.latest_odo)}<small>km</small></div></div>
      <div class="kpi card"><div class="kpi-label">${raw(icon("road", 16))}本月</div><div class="kpi-value num">${km(thisMonth?.km)}<small>km</small></div>
        <div class="kpi-foot"><span class="tiny muted">比上个整月</span>${changeTag(thisMonth?.km, months[months.length - 2]?.km, { neutral: true, min: MIN_KM })}</div></div>
      <div class="kpi card"><div class="kpi-label">${raw(icon("route", 16))}近 60 天日均</div><div class="kpi-value num">${num(d.recent_daily, 1)}<small>km</small></div></div>
      <div class="kpi card"><div class="kpi-label">${raw(icon("history", 16))}长期日均</div><div class="kpi-value num">${num(d.daily_avg, 1)}<small>km</small></div></div>
    </div>
    <div class="chart-pair">
      <div class="card chart-card"><div class="card-head"><span class="card-title">月度里程</span>${hasLy ? html`<span class="card-sub">虚线为去年同月</span>` : ""}</div><div id="c-mk" class="chart-box"></div></div>
      <div class="card chart-card"><div class="card-head"><span class="card-title">累计里程</span></div><div id="c-odo" class="chart-box"></div></div>
    </div>`);
  barChart($("#c-mk", body), {
    labels: months.map((m) => m.month.slice(2).replace("-", "/")),
    series: [{ name: "里程", color: "brand", values: months.map((m) => m.km) }],
    line: hasLy ? { name: "去年同月", color: "snapshot", values: months.map((m) => m.last_year ?? null) } : null,
    unit: " km", fmt: (x) => Math.round(x),
  });
  const pts = d.points || [];
  lineChart($("#c-odo", body), { labels: pts.map((p) => fmtDate(p.ts)), series: [{ name: "里程", color: "brand", values: pts.map((p) => p.odo) }], unit: " km", fmt: (x) => (x >= 10000 ? (x / 10000).toFixed(1) + "万" : Math.round(x)) });
}

/* ---------- 日历 ---------- */

let calMonth = null, selectedDay = null, calendarVehicle = null, returnToDay = null;

let calendarMetric = "amount";
async function calendarTab(body, v) {
  const subbar = $("#stats-subbar");
  if (subbar) subbar.innerHTML = "";
  if (calendarVehicle !== v.id) { calendarVehicle = v.id; selectedDay = calMonth = null; }
  if (!calMonth) calMonth = todayISO().slice(0, 7);
  await loadStats(body, `/api/stats/calendar?vehicle_id=${v.id}&month=${calMonth}`, (d) => {
    renderCalendarTab(body, v, d);
  });
}

// 沿用服务端日合计，只区分未填、零元和没有支出的记录。
export function calendarAmount(day) {
  let missing = 0, known = false;
  for (const item of day.items) {
    if (item.type === "expense") known = true;
    else if (item.status === "done") {
      if (item.extra_fee_cents != null) known = true;
      if (item.kind !== "fuel" && item.kind !== "charge") continue;
      if (item.amount_cents == null) missing++;
      else known = true;
    }
  }
  if (!known) return missing ? "金额未填" : "";
  const amount = money(day.cents, { digits: 2 });
  return missing ? `已知 ${amount}，${missing} 笔未填` : amount;
}

export function spendSplit(rep) {
  if (!(rep.total_cents > 0)) return "";
  const parts = [
    ["fuel", "加油", rep.fuel_cents],
    ["elec", "充电", rep.elec_cents],
    ["expense", "其他", rep.other_cents],
  ].filter(([, , value]) => value > 0);
  return html`<div class="spend-split">
    <span class="small muted">${rep.energy_cost_missing ? "已知实付" : "实付合计"}</span>
    <b class="num">${money(rep.total_cents, { digits: 2 })}</b>
    <div class="split-track" aria-hidden="true">${parts.map(([tone, , value]) => html`<i style="flex:${value};background:var(--${tone})"></i>`)}</div>
    <div class="legend inline">${parts.map(([tone, label, value]) => html`<span><i class="lg-dot ${tone}"></i>${label} ${money(value, { digits: 2 })}</span>`)}</div>
  </div>`;
}

function renderCalendarTab(body, v, d) {
  const [y, m] = calMonth.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const daysIn = new Date(y, m, 0).getDate();
  const lead = (first.getDay() + 6) % 7;
  const byCount = calendarMetric === "count";
  const metric = info => byCount ? info.items.length : info.cents;
  const peak = Math.max(1, ...Object.values(d.days).map(metric));
  const today = todayISO();
  const sel = selectedDay?.startsWith(calMonth) ? selectedDay : null;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(html`<div class="cal-cell blank"></div>`);
  for (let day = 1; day <= daysIn; day++) {
    const key = `${calMonth}-${String(day).padStart(2, "0")}`;
    const info = d.days[key];
    const heat = info ? Math.sqrt(metric(info) / peak) : 0;
    const amount = info ? calendarAmount(info) : "";
    const label = info ? [info.items.length + "条记录", amount].filter(Boolean).join("，") : "无记录";
    const compact = info?.cents ? (info.cents < 100 ? "<¥1" : "¥" + num(info.cents / 100, 0)) : "";
    cells.push(html`<button class="cal-cell ${info ? "has" : ""} ${key === today ? "today" : ""}" data-day="${key}" aria-label="${fmtDate(key,{year:true,week:true})}，${label}" aria-pressed="false" style="--heat:${heat.toFixed(2)}">
      <span class="cal-num">${day}</span>
      <span class="cal-dots">${(info?.kinds || []).map(k => {
        const glyph = { charge: "bolt", expense: "wallet", fuel: "fuel", snapshot: "snapshot" }[k];
        return html`<i class="lg-dot ${k === "charge" ? "elec" : k}">${glyph ? raw(icon(glyph, 13)) : ""}</i>`;
      })}</span>
      <span class="cal-amt num">${byCount && info ? info.items.length + "笔" : compact}</span></button>`);
  }
  const rep = d.report.report;
  const prev = d.report.prev;
  body.innerHTML = String(html`
    <div class="cal-layout">
      <div class="card cal-card">
        <div class="cal-head"><button class="icon-btn" data-mv="-1" aria-label="上个月">${raw(icon("left"))}</button>
          <b>${y} 年 ${m} 月</b><button class="icon-btn" data-mv="1" aria-label="下个月">${raw(icon("right"))}</button></div>
        <div class="cal-options">
          <div class="segmented chart-switch" id="cal-metric"><button data-v="amount" class="${byCount ? "" : "on"}">花费</button><button data-v="count" class="${byCount ? "on" : ""}">笔数</button></div>
          <button class="chip sm" id="cal-today">今天</button>
        </div>
        <div class="cal-week">${["一", "二", "三", "四", "五", "六", "日"].map((w) => html`<span>${w}</span>`)}</div>
        <div class="cal-grid">${cells}</div>
        <div class="legend inline tiny"><span><i class="lg-dot fuel"></i>加油</span><span><i class="lg-dot elec"></i>充电</span><span><i class="lg-dot expense"></i>费用</span><span><i class="lg-dot snapshot"></i>快照</span><span class="muted">底色越深${byCount ? "笔数越多" : "已知花费越高"}</span></div>
      </div>
      <div class="stack">
        <div id="cal-day"></div>
        <div class="card month-report">
          <div class="card-head"><span class="card-title">${raw(icon("sparkle", 18))}${m} 月月报</span><a class="link-btn" data-link href="/stats/year/${y}">${y} 年度报告 ›</a></div>
          ${spendSplit(rep)}
          <p class="report-sentence">${d.report.sentence}</p>${rep.summary_cents ? html`<details class="audit-fold"><summary>含账单补差 ${money(rep.summary_cents)}</summary><p class="small muted">逐笔支出按付款日，补差按账期分摊。本月补差 ${money(rep.summary_cents)}，不是实际消耗成本。</p></details>` : ""}
          <div class="report-grid">
            ${repItem("里程 · 比上月同期", km(rep.mileage) + " km", changeTag(rep.mileage, prev.mileage, { neutral: true, min: MIN_KM }))}
            ${rep.energy_cost_missing ? repItem("全部实付", amountText(rep.total_cents, rep.energy_cost_missing)) : ""}
            ${repItem("本月补能支出", amountText(rep.energy_cents, rep.energy_cost_missing), rep.energy_cost_missing || prev.energy_cost_missing ? "" : changeTag(rep.energy_cents, prev.energy_cents, { min: MIN_CENTS }))}
            ${repItem("其他花费", money(rep.other_cents), changeTag(rep.other_cents, prev.other_cents, { min: MIN_CENTS }))}
            ${repItem("每公里补能支出", rep.energy_cost_per_km != null ? "¥" + fixed(rep.energy_cost_per_km) : "–", changeTag(rep.energy_cost_per_km, prev.mileage >= MIN_KM ? prev.energy_cost_per_km : null))}
            ${v.has_fuel ? repItem("加油", `${rep.fuel_count} 次 · ${quantityText(rep.fuel_l, "L", rep.fuel_qty_missing, "油量")}`) : ""}
            ${v.has_elec ? repItem("充电", `${rep.elec_count} 次 · ${quantityText(rep.elec_kwh, "kWh", rep.elec_qty_missing, "电量")}`) : ""}
            ${v.has_fuel && rep.fuel?.drive ? repItem("平均油耗", `${num(rep.fuel.drive.per100)} L/100km · ${km(rep.fuel.drive.distance)} km`) : ""}
            ${v.has_elec && rep.elec?.drive ? repItem("平均电耗", `${num(rep.elec.drive.per100)} kWh/100km · ${km(rep.elec.drive.distance)} km`) : ""}
            ${v.has_elec && rep.home_share != null ? repItem("家充占比", num(rep.home_share * 100, 0) + "%") : ""}
            ${rep.elec?.idle ? repItem(isEstimatedOnlyIdle(rep.elec.idle) ? "估算静置损耗" : "静置损耗", idleQuantity(rep.elec.idle)) : ""}
          </div></div>
      </div></div>`);
  bindSegmented($("#cal-metric", body), mode => {
    calendarMetric = mode;
    const expanded = $(".month-report details", body)?.open;
    renderCalendarTab(body, v, d);
    if (expanded) $(".month-report details", body).open = true;
    $(`#cal-metric [data-v="${mode}"]`, body).focus({ preventScroll: true });
  });
  $("#cal-today", body).onclick = () => {
    if (calMonth === today.slice(0, 7)) return showDay(today);
    selectedDay = today;
    calMonth = today.slice(0, 7);
    calendarTab(body, v);
  };
  body.querySelectorAll("[data-mv]").forEach((b) => b.addEventListener("click", () => {
    const dd = new Date(y, m - 1 + +b.dataset.mv, 1);
    calMonth = `${dd.getFullYear()}-${String(dd.getMonth() + 1).padStart(2, "0")}`;
    calendarTab(body, v);
  }));
  const showDay = (key) => {
    selectedDay = key;
    $$("button.cal-cell", body).forEach(c => { c.classList.toggle("sel", c.dataset.day === key); c.setAttribute("aria-pressed", String(c.dataset.day === key)); });
    const info = d.days[key];
    const box = $("#cal-day", body);
    box.innerHTML = String(info
      ? html`<div class="section-title" style="margin-top:0"><span>${fmtDate(key, { week: true })}</span><span>${calendarAmount(info)}</span></div><div class="card flush list">${info.items.map((it) => itemRow(it, { showDate: false }))}</div>`
      : html`<div class="card"><p class="muted small">${fmtDate(key, { week: true })} 没有记录</p></div>`);
    bindRows(box);
  };
  body.querySelector('a[href^="/stats/year/"]')?.addEventListener("click", () => {
    returnToDay = { vehicle: v.id, month: calMonth, y: window.scrollY };
  });
  body.querySelector(".cal-grid").addEventListener("click", (e) => {
    const c = e.target.closest("[data-day]");
    if (!c) return;
    showDay(c.dataset.day);
    const day = $("#cal-day", body);
    const nav = $("#bottom-nav")?.getBoundingClientRect();
    const bottom = nav?.height ? nav.top : window.innerHeight;
    if (day.getBoundingClientRect().top + 44 > bottom) {
      day.scrollIntoView({ block: "start" });
    }
  });
  const lastDay = Object.keys(d.days).sort().pop();
  showDay(sel || (calMonth === today.slice(0, 7) && d.days[today] ? today : lastDay || (calMonth === today.slice(0, 7) ? today : `${calMonth}-01`)));
  if (returnToDay) {
    const saved = returnToDay;
    returnToDay = null;
    if (saved.vehicle === v.id && saved.month === calMonth) window.scrollTo(0, saved.y);
  }
}

function quantityText(value, unit, missing, label) {
  const quantity = `${num(value)} ${unit}`;
  return missing ? `已知 ${quantity}，${missing} 笔${label}未填` : quantity;
}

function amountText(cents, missing, includeCount = true) {
  const amount = money(cents, { digits: 2 });
  return missing ? `已知 ${amount}${includeCount ? `，${missing} 笔金额未填` : ""}` : amount;
}

function repItem(label, value, delta = "") {
  return html`<div class="rep-item"><span class="tiny muted">${label}</span><b class="num">${value}</b>${delta}</div>`;
}

/* ---------- 年度报告 ---------- */

export async function yearPage({ params }) {
  resetView();
  setNav("stats");
  const year = +params.year || new Date().getFullYear();
  setTitle(`${year} 年度报告`);
  const v = currentVehicle();
  const el = view();
  if (!v) return navigate("/");
  el.innerHTML = String(skeleton(3, 160));
  let active = true, controller;
  onLeave(() => { active = false; controller?.abort(); });
  listen("vehicle-changed", () => yearPage({ params }));
  let seq = 0, lastSuccess = null;
  const owner = state.user;
  listen("data-changed", refresh);
  return refresh();

  async function refresh() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const headers = { "X-Voltane-Account": String(owner.id) };
    const id = ++seq;
    const current = () => active && id === seq && owner === state.user && currentVehicle()?.id === v.id;
    const denied = () => {
      controller.abort();
      el.replaceChildren();
      forgetVehicle(v.id);
    };
    try {
      const d = await api(`/api/stats/yearly-report?vehicle_id=${v.id}&year=${year}`, {
        headers, signal
      });
      if (current()) {
        renderYear(el, year, d, v);
        const activity = $("#year-activity", el);
        if (activity && d.has_activity !== false) {
          loadActivity(activity, d, v, {
            headers, signal, current, denied,
            calendar(month) {
              calendarVehicle = v.id;
              calMonth = month;
              selectedDay = returnToDay = null;
              navigate("/stats/calendar");
            },
          });
        }
        lastSuccess = fmtDate(new Date(), { time:true });
      }
    } catch (e) {
      if (!current()) return;
      if (e.status === 403 || e.status === 404) return denied();
      $("#year-activity", el)?.remove();
      const previous = el.querySelector(".year-head");
      if (!previous) el.replaceChildren();
      el.querySelector("[data-year-retry]")?.remove();
      const btn = document.createElement("button");
      btn.dataset.yearRetry = "";
      btn.className = "btn btn-block";
      btn.textContent = previous && lastSuccess ? "更新于 " + lastSuccess + " · 重试" : "年报未加载 · 重试";
      btn.onclick = () => { btn.disabled = true; refresh(); };
      el.prepend(btn);
    }
  }
}

function renderYear(el, year, d, v) {
  const r = d.report;
  const top = d.top_item;
  const firstActive = d.months.findIndex((m) => m.mileage > 0 || m.total_cents > 0 || m.energy_cost_missing);
  const activeMonths = firstActive > 0 ? d.months.slice(firstActive) : d.months;
  const yearNav = html`<div class="year-head">
      <div class="chips">${d.years.map((yy) => html`<a class="chip sm ${yy === year ? "on" : ""}" data-link href="/stats/year/${yy}">${yy} 年</a>`)}</div>
      <a class="btn btn-sm btn-ghost" data-link href="/stats/calendar">${raw(icon("left", 16))}返回月报</a>
    </div>`;
  if (d.has_activity === false) {
    el.innerHTML = String(html`${yearNav}<p class="card small muted" role="status">${year} 年还没有记录</p>`);
    return;
  }
  el.innerHTML = String(html`${yearNav}
    <div class="year-hero card">
      <h2>${v.name} 的一年</h2>
      <div class="year-big">
        <div><b class="num">${r.mileage_known === false ? "—" : km(r.mileage)}</b><span>公里</span></div>
        <div><b class="num">${amountText(r.total_cents, r.energy_cost_missing, false)}</b><span>全年实付${r.energy_cost_missing ? ` · ${r.energy_cost_missing} 笔金额未填` : ""}</span></div>
        <div><b class="num">${r.total_cost_per_km != null ? "¥" + fixed(r.total_cost_per_km) : "–"}</b><span>每公里成本<wbr>（含摊销）</span></div>
      </div></div>
    <div class="kpi-grid" style="margin-top:14px">
      <div data-year-fuel ${v.has_fuel ? "" : "hidden"}></div>
      <div data-year-elec ${v.has_elec ? "" : "hidden"}></div>
      ${v.has_fuel && r.fuel?.drive ? html`<div class="kpi card"><div class="kpi-label">${raw(icon("fuel", 16))}平均油耗</div><div class="kpi-value num">${r.fuel?.drive ? num(r.fuel.drive.per100) : "–"}<small>L/100km</small></div></div>` : ""}
      ${v.has_elec && r.elec?.drive ? html`<div class="kpi card"><div class="kpi-label">${raw(icon("bolt", 16))}平均电耗</div><div class="kpi-value num">${r.elec?.drive ? num(r.elec.drive.per100) : "–"}<small>kWh/100km</small></div></div>` : ""}
    </div>
    <section id="year-activity" aria-label="记账活动">正在加载记账日历…</section>
    <div class="grid-2 resp-2">
      <div class="card"><div class="card-head"><span class="card-title">每月里程</span><span class="card-sub">km</span></div><div id="y-km" class="chart-box"></div></div>
      <div class="card"><div class="card-head"><span class="card-title">${r.energy_cost_missing ? "月度已知实付" : "月度实付"}</span><span class="card-sub">元</span></div><div id="y-cost" class="chart-box"></div>
        <div class="legend inline"><span><i class="lg-dot elec"></i>油电补能</span><span><i class="lg-dot expense"></i>其他费用</span></div></div>
    </div>
    <div class="grid-2 resp-2">
      ${d.best_month ? html`<div class="card highlight"><span class="tiny muted">跑得最多的月份</span><b class="num">${+d.best_month.month.slice(5)} 月 · ${km(d.best_month.mileage)} km</b></div>` : ""}
      ${top ? html`<div class="card highlight"><span class="tiny muted">${r.energy_cost_missing ? "已知金额最高的一笔" : "最贵的一笔"}</span><b>${top.type === "expense" ? EXPENSE_LABEL[top.category] + (top.title ? " · " + top.title : "") : { fuel: "加油", charge: "充电", snapshot: "快照附加费" }[top.kind]} · <span class="num">${money(top.paid_cents, { digits: 2 })}</span></b><span class="tiny muted">${fmtDate(top.occurred_at, { year: true })}</span></div>` : ""}
      ${r.elec?.idle ? html`<div class="card highlight"><span class="tiny muted">${isEstimatedOnlyIdle(r.elec.idle) ? "全年估算静置损耗" : "全年静置损耗"}</span><b class="num">${idleQuantity(r.elec.idle)}</b><span class="tiny muted">${r.elec.idle.share != null ? "约占用电 " + num(r.elec.idle.share * 100, 1) + "%" : "无法确定占比"}</span></div>` : ""}
      ${r.home_share != null ? html`<div class="card highlight"><span class="tiny muted">家充占比</span><b class="num">${num(r.home_share * 100, 0)}%</b></div>` : ""}
    </div>`);
  for (const [side, label, iconName, unit, value, qtyMissing, qtyLabel] of [
    ["fuel", "加油", "fuel", "L", r.fuel_l, r.fuel_qty_missing, "油量"],
    ["elec", "充电", "bolt", "kWh", r.elec_kwh, r.elec_qty_missing, "电量"],
  ]) {
    const card = $(`[data-year-${side}]`, el);
    if (!card || card.hidden) continue;
    card.className = `kpi card ${side}`;
    card.innerHTML = '<div class="kpi-label"></div><div class="kpi-value num"></div><div class="kpi-foot"><span class="tiny muted"></span></div>';
    const cardLabel = $(".kpi-label", card);
    cardLabel.innerHTML = icon(iconName, 16);
    cardLabel.append(label);
    $(".kpi-value", card).textContent = `${r[side + "_count"]} 次`;
    $(".kpi-foot span", card).textContent = [quantityText(value, unit, qtyMissing, qtyLabel), amountText(r[side + "_cents"], r[side + "_cost_missing"], false)].join(" · ");
  }
  if (firstActive < 0 && !top && !r.fuel_count && !r.elec_count) {
    $("#y-km", el).closest(".resp-2").remove();
    return;
  }
  const labels = activeMonths.map((m) => +m.month.slice(5) + "月");
  barChart($("#y-km", el), { labels, series: [{ name: "里程", color: "brand", values: activeMonths.map((m) => m.mileage) }], unit: " km", fmt: (x) => Math.round(x) });
  barChart($("#y-cost", el), {
    labels, stacked: true, fmt: (x) => (x >= 1000 ? (x / 1000).toFixed(1) + "k" : Math.round(x)), tipFmt: (x) => "¥" + num(x),
    series: [
      { name: "能源", color: "elec", values: activeMonths.map((m) => m.energy_cents / 100) },
      { name: "其他", color: "expense", values: activeMonths.map((m) => (m.total_cents - m.energy_cents) / 100) },
    ],
  });
}
