/* home.js — 概览：最近能耗、本期 KPI、快捷记录、待确认、提醒、提车至今、最近记录 */
import { icon } from "./icons.js";
import { navigate } from "./router.js";
import { sparkline } from "./sparkline.js";
import { listen, openQuickAdd, resetView, setAside, setNav, setTitle, view } from "./shell.js";
import { canEdit, currentVehicle, emit, forgetVehicle, pref, savePref, state } from "./state.js";
import { bindRows, itemRow, reminderRow, showDetail } from "./list-rows.js";
import { HELP_CPK, MIN_CENTS, MIN_KM, avatar, bindSegmented, changeTag, emptyState, helpTip, qTag, skeleton, toast, toastError } from "./ui.js";
import { $, $$, ago, api, durationText, esc, fixed, fmtDate, html, km, money, num, parseLocal, raw, store, visibleTiming } from "./util.js";

const RANGES = [["month", "本月"], ["30d", "近30天"], ["year", "今年"], ["all", "全部"]];
let costScopeSaving = false;
let costData = null;
let overviewRequestId = 0;
const HINT = {
  statement_reconciled: "完整总账已补齐该期间缺量，仅提供长期粗估",
  need_start: "还没有记录：先记一条「状态快照」或一次「加满」作为起点",
  need_full: "两次加满并记下升数、里程后，就能算油耗。",
  missed: "区间内已标记漏记，没有足以补齐缺口的账单，无法计算",
  balance_conflict: "桩表与库存读数无法对平，不显示负能耗率",
  net_gain: "本段电量净回升，不能只凭 SOC 判断是回充还是漏充",
  odo_conflict: "时间和里程矛盾，相关区间已暂停计算",
  below_soc_resolution: "SOC 变化不足以分辨本段电耗",
  gauge_range_only: "油表相对误差过大，本段仅展示估算范围",
  below_gauge_resolution: "油量变化低于油表分辨率，暂不显示油耗",
  need_second_full: "再加满一次，就能算出第一段准确油耗",
  need_soc: "充电时填一下开始和结束电量，电耗会更准",
  need_more: "再多记几次就有结果了",
};

export async function homePage({ started = performance.now() } = {}) {
  resetView();
  setNav("home");
  setTitle("概览");
  const el = view();
  const v = currentVehicle();
  if (!v) return welcome(el);
  const owner = state.user;
  const onPage = () => state.user === owner && location.pathname === "/" && currentVehicle()?.id === v.id;
  const cacheKey = (vv, range) => `home-cache-${vv.cache_scope}:${range}`;
  const initRange = pref("home_range", "month");
  let hasRendered = false;
  let renderedJson = "";
  const cacheAllowed = Boolean(owner?.id && v.cache_scope && !owner.must_change_password);
  const cached = cacheAllowed ? store.get(cacheKey(v, initRange), null) : null;
  let receivedAt = cached ? store.get(cacheKey(v,initRange) + ":time", null) : null;
  let shownRange = cached?.range?.key;
  let asideDirty = true;
  listen("data-changed", () => { asideDirty = true; load(); });
  listen("vehicle-changed", () => homePage());
  const load = async (since = performance.now()) => {
    const vv = currentVehicle();
    if (!vv) return;
    const range = pref("home_range", "month");
    if (hasRendered && shownRange !== range) {
      hasRendered = false; receivedAt = null; renderedJson = "";
      el.innerHTML = String(skeleton(3,96));
    }
    const id = ++overviewRequestId;
    const isCurrent = () => id === overviewRequestId && onPage();
    try {
      const d = await api(`/api/stats/overview?vehicle_id=${vv.id}&range=${range}`, {
        headers: owner?.id ? { "X-Voltane-Account": String(owner.id) } : {},
      });
      if (isCurrent()) {
        el.querySelector("[data-overview-retry]")?.remove();
        receivedAt = Date.now();
        shownRange = range;
        if (cacheAllowed) store.set(cacheKey(vv,range) + ":time",receivedAt);
        const nextJson = JSON.stringify(d);
        if (!hasRendered || nextJson !== renderedJson) {
          if (cacheAllowed) store.set(cacheKey(vv, range), d);
          hasRendered = true;
          renderedJson = nextJson;
          render(el, vv, d, load);
        }
        visibleTiming("home-current-visible", since, isCurrent);
        if (asideDirty) {
          asideDirty = false;
          renderAside(vv, owner);
        }
      }
    } catch (e) {
      if (isCurrent()) {
        if (e.status === 403 || e.status === 404) {
          el.replaceChildren();
          setAside(null);
          forgetVehicle(vv.id);
          return;
        }
        if (!hasRendered) el.replaceChildren();
        el.querySelector("[data-overview-retry]")?.remove();
        const retry = document.createElement("button");
        retry.type = "button"; retry.className = "btn btn-block"; retry.dataset.overviewRetry = "";
        retry.textContent = hasRendered ? (receivedAt ? "上次更新 " + fmtDate(new Date(receivedAt), {time:true}) : "上次数据") + " · 重试" : "账本暂未加载 · 重试";
        retry.onclick = () => { retry.disabled = true; load(); };
        el.prepend(retry);
      }
    }
  };
  if (cached) {
    hasRendered = true;
    renderedJson = JSON.stringify(cached);
    render(el, v, cached, load);
    visibleTiming("home-cached-visible", started, onPage);
  } else {
    el.innerHTML = String(skeleton(4, 120));
  }
  await load(started);
}

function welcome(el) {
  el.innerHTML = String(html`<div class="welcome">
    <img src="/static/icon.svg" alt="" class="welcome-logo">
    <h1>欢迎使用油电簿</h1>
    <p class="muted">一车两能，一本算清。记录加油、充电和用车花费，算准混动车的油耗和电耗。</p>
    <div class="stack" style="width:min(360px,100%)">
      <a class="btn btn-primary btn-block" data-link href="/vehicles/new">${raw(icon("plus", 18))}添加我的车</a>
      <a class="btn btn-block" data-link href="/me/join">${raw(icon("key", 18))}用邀请码加入家人的车</a>
    </div></div>`);
}

function isEmptyMonth(d) {
  const p = d.period || {};
  const hasRecentInRange = d.recent?.some((it) => {
    const day = it.occurred_at?.slice(0, 10);
    return day && d.range?.from && d.range?.to && day >= d.range.from && day <= d.range.to;
  });
  return (
    d.range?.key === "month" &&
    p.mileage_known === false &&
    !p.mileage &&
    !p.fuel_count &&
    !p.elec_count &&
    !p.fuel_l &&
    !p.elec_kwh &&
    !p.total_cents &&
    !p.energy_cost_missing &&
    !p.summary_cents &&
    !hasRecentInRange &&
    !d.in_progress?.length
  );
}

function render(el, v, d, reload) {
  const p = d.period;
  const prev = d.prev;
  costData = { p, prev };
  const emptyMonth = isEmptyMonth(d);
  const hasHistoryRecords = (d.recent?.length ?? 0) > 0;
  const mileage = p.mileage_known === false ? null : p.mileage;
  const prevMileage = prev?.mileage_known === false ? null : prev?.mileage;
  const editable = canEdit(v);
  const pending = pendingCard(d.pending, editable);
  const reminders = remindersCard(d.reminders?.filter(r => r.status === "soon" || r.status === "overdue"));
  const history = historyCard(v, d.history);
  el.innerHTML = String(html`
    ${d.in_progress.map((r) => chargingCard(r, editable))}
    <div class="home-grid">
      ${heroCard(v, d)}
      <section class="period-summary stack" aria-label="本期账单"><div class="row between range-row">
        <div class="period-heading"><strong>用车账单</strong><span class="small muted num">${fmtDate(d.range.from)} – ${fmtDate(d.range.to)}</span></div>
        <div class="segmented range-seg" id="range-seg">${RANGES.map(([k, l]) => html`<button data-v="${k}" class="${k === d.range.key ? "on" : ""}">${l}</button>`)}</div>
      </div>
      ${emptyMonth ? html`<div class="card empty-month-bar">
          <span class="small muted">本月暂无记录</span>
          ${hasHistoryRecords ? html`<button type="button" class="link-btn" data-switch-range="30d">查看近 30 天 ›</button>` : ""}
        </div>`
        : html`<div class="card period-ledger"><div class="kpi-grid">
          ${kpi("里程", mileage == null ? "—" : km(mileage), mileage == null ? "" : "km", changeTag(mileage, prevMileage, { neutral: true, min: MIN_KM }), "road", mileage == null ? "里程数据不足" : "")}
          <div id="home-cost-card">${costCard(p, prev)}</div>
          ${v.has_fuel ? quantityCard(p, "fuel") : ""}
          ${v.has_elec ? quantityCard(p, "elec") : ""}
        </div>
        <details class="audit-fold cost-breakdown"><summary>每公里成本</summary>
          <div class="kpi-grid">${perKmCard(p, prev, true)}${perKmCard(p, prev, false)}</div>
        </details></div>`}
      </section>
      ${pending}${reminders}
      <div class="section-title"><span>最近记录</span><a data-link href="/records" class="link-btn">全部</a></div>
      ${d.recent.length ? html`<div class="card flush list" id="recent">${d.recent.map((it) => itemRow(it))}</div>`
        : html`<div class="card">${emptyState({ ico: "list", title: "还没有记录", text: editable ? "点「＋」记第一笔" : "" })}</div>`}
      ${history ? html`<div class="home-side stack">${history}</div>` : ""}
    </div>
  `);
  bindSegmented($("#range-seg", el), (k) => {
    savePref("home_range", k);
    reload();
  });
  $("[data-switch-range]", el)?.addEventListener("click", (e) => {
    e.currentTarget.disabled = true;
    savePref("home_range", e.currentTarget.dataset.switchRange);
    reload();
  });
  bindCostCard(el);
  $("#recent") && bindRows($("#recent"));
  $$("[data-finish]", el).forEach((b) => b.addEventListener("click", async () => {
    const r = d.in_progress.find((x) => x.id === +b.dataset.finish);
    const { openRecordForm } = await import("./record-form.js");
    openRecordForm({ record: { ...r, type: "record" }, vehicle: v, finish: true });
  }));
  $("[data-hero-action]", el)?.addEventListener("click", async (e) => {
    const started = performance.now();
    const k = e.currentTarget.dataset.heroAction;
    const { openRecordForm } = await import("./record-form.js");
    openRecordForm({ kind: k, started });
  });
  bindPending($(".home-grid", el), v, d.pending);
  $("#history-hide", el)?.addEventListener("click", () => {
    savePref("hide_history", true);
    $("#history-card")?.remove();
    toast("已隐藏，可在「我的」里重新打开");
  });
  $$("[data-rem]", el).forEach((b) => b.addEventListener("click", () => navigate("/reminders")));

}

function chargingCard(r, editable) {
  const mins = Math.max(0, Math.round((Date.now() - parseLocal(r.occurred_at).getTime()) / 60000));
  return html`<div class="charging-card">
    <span class="pulse-dot"></span>
    <div class="grow"><b>充电中 · 已 ${durationText(mins)}</b>
      <div class="tiny">${fmtDate(r.occurred_at, { time: true })} 开始${r.soc_before_pct != null ? ` · 开始电量 ${num(r.soc_before_pct, 0)}%` : ""}${r.place_name ? " · " + r.place_name : ""}</div></div>
    ${editable ? html`<button class="btn btn-sm" data-finish="${r.id}">结束充电</button>` : ""}</div>`;
}

function quantityCard(p, energy) {
  const fuel = energy === "fuel";
  const count = p[energy + "_count"] ?? 0;
  const missing = p[energy + "_qty_missing"] ?? 0;
  const amount = fuel ? p.fuel_l : p.elec_kwh;
  const known = amount != null && (count > missing || amount > 0);
  const foot = [`${count} 次`];
  if (missing) foot.push(`${known ? "含 " : ""}${missing} 笔未填`);
  if (fuel && count && !p.energy_cost_missing) foot.push(money(p.fuel_cents));
  if (!fuel && p.home_share > 0 && !missing) foot.push(`家充 ${num(p.home_share * 100, 0)}%`);
  return kpi(fuel ? "加油" : "充电", known ? num(amount, 2) : missing ? "未填" : "—", known ? (fuel ? "L" : "kWh") : "", "",
    fuel ? "fuel" : "bolt", foot.join(" · "), energy);
}

function perKmCard(p, prev, energyOnly) {
  const key = energyOnly ? "energy_cost_per_km" : "total_cost_per_km";
  const costMissing = p.energy_cost_missing ?? 0;
  const value = p.mileage_known === false || costMissing ? null : p[key];
  const comparable = prev && prev.mileage_known !== false && prev.mileage >= MIN_KM && !prev.energy_cost_missing;
  return kpi(energyOnly ? "每公里补能支出" : "每公里总成本", value == null ? "—" : "¥" + fixed(value), "",
    changeTag(value, comparable ? prev[key] : null), energyOnly ? "coin" : "receipt",
    costMissing ? `${costMissing} 笔补能金额未填` : energyOnly ? "按当期油电付款计算，可能含尚未消耗的补能" : "含摊销", "", energyOnly ? "" : HELP_CPK);
}

function costCard(p, prev) {
  const energyOnly = pref("home_cost_scope", "all") === "energy";
  const key = energyOnly ? "energy_cents" : "total_cents";
  const missing = p.energy_cost_missing ?? 0;
  const count = (p.fuel_count ?? 0) + (p.elec_count ?? 0);
  const amount = p[key];
  const parts = [];
  let value = money(amount, { digits: amount >= 1000000 ? 0 : 2 });
  if (missing) {
    if (amount) parts.push("已知小计");
    else if (count > missing) {
      value = "待补全";
      parts.push("已填补能金额均为零");
    } else value = "未填";
    parts.push(`${missing} 笔补能金额未填`);
  } else if (!count && !amount) value = "—";
  if (p.summary_cents) parts.push("含汇总分摊");
  return kpi(energyOnly ? "本期油电实付" : "本期实付", value, "",
    !missing && !prev?.energy_cost_missing && value !== "—" ? changeTag(amount, prev?.[key], { min: MIN_CENTS }) : "", "wallet", parts.join(" · "), "", "",
    html`<button type="button" class="cost-scope-toggle" aria-label="${energyOnly ? "切换为本期实付" : "切换为本期油电实付"}" ${costScopeSaving ? "disabled" : ""}>${energyOnly ? "看全部" : "看油电"}</button>`);
}

function bindCostCard(el) {
  const card = $("#home-cost-card", el);
  card?.addEventListener("click", async (e) => {
    if (!e.target.closest(".cost-scope-toggle") || costScopeSaving || !state.user) return;
    const user = state.user;
    const previous = user.settings?.home_cost_scope;
    const next = previous === "energy" ? "all" : "energy";
    costScopeSaving = true;
    user.settings = { ...(user.settings || {}), home_cost_scope: next };
    updateCostCard(el);
    try {
      await api("/api/auth/settings", { method: "PUT", body: { home_cost_scope: next } });
    } catch (ex) {
      if (previous === undefined) {
        delete user.settings.home_cost_scope;
      } else {
        user.settings.home_cost_scope = previous;
      }
      toastError(ex);
    } finally {
      costScopeSaving = false;
      updateCostCard(el);
    }
  });
}

function updateCostCard(el) {
  const card = location.pathname === "/" && $("#home-cost-card", el);
  if (card && costData) card.innerHTML = String(costCard(costData.p, costData.prev));
}

function kpi(label, value, unit, delta, ico, sub = "", tone = "", help = "", action = "") {
  return html`<div class="kpi card ${tone}">
    <div class="kpi-label">${raw(icon(ico, 16))}${label}${help ? helpTip(help, label + "说明") : ""}${action}</div>
    <div class="kpi-value num">${value}<small>${unit}</small></div>
    <div class="kpi-foot">${delta || ""}${sub ? html`<span class="tiny muted">${sub}</span>` : ""}</div></div>`;
}

/* ---------- 最近能耗 ---------- */

function bigNum(value, label, unit, tone, quality) {
  const ico = { fuel: "fuel", elec: "bolt", combined: "gauge" }[tone];
  return html`<div class="big ${tone}"><div class="big-label">${raw(icon(ico, 16))}${label} ${qTag(quality, null, true)}</div>
    <div class="big-reading"><b class="big-val num">${num(value)}</b><small class="big-unit">${unit}/100km</small></div></div>`;
}

function scopeText(x) {
  if (!x || x.quality === "D") return "";
  const start = x.start_ts || x.from_ts;
  const end = x.end_ts || x.to_ts;
  const scope = x.scope === "delivery" ? "自提车记录起" : x.scope === "ledger" ? "自记账起点起"
    : x.segments > 1 ? `最近 ${x.segments} 个 A 级段（按里程加权）` : x.anchor === "full" ? "满到满" : x.anchor === "gauge" ? "油表区间" : "最近可用段";
  return [scope, start && !(x.segments > 1) && fmtDate(start) + " 起",
    end && "截至 " + fmtDate(end), x.distance != null && "覆盖 " + km(x.distance) + " km"].filter(Boolean).join(" · ");
}

function rangeText(x, unit) {
  if (x.low100 != null && x.high100 != null) return `估算范围 ${num(x.low100)}–${num(x.high100)} ${unit}/100km`;
  return x.err100 != null ? `误差约 ±${num(x.err100)} ${unit}/100km` : "";
}

function componentMetric(label, value, unit, tone = "") {
  return html`<div><span class="tiny muted">${label}</span><b class="num ${tone}">${num(value)}<small>${unit}</small></b></div>`;
}

export function heroCard(v, d) {
  const L = d.latest;
  const editable = canEdit(v);
  let body;
  let foot = [];
  let hint = null;
  let hintKind = null;
  const hybrid = v.has_fuel && v.has_elec;
  const c = hybrid && L.combined;
  const paired = c && c.equiv_per100 != null;
  const sources = [["fuel", "油耗", "L"], ["elec", "电耗", "kWh"]].filter(([key]) => v["has_" + key]);
  const available = sources.filter(([key]) => L[key].per100 != null);
  const microSpark = (key, w, h) => {
    const pts = (d.spark?.[key] || []).filter((x) => x.per100 != null);
    if (pts.length < 2) return "";
    return html`<span class="hero-micro-spark" aria-hidden="true">${raw(sparkline(pts.map((x) => x.per100), { color: key, w, h, hollow: pts.map((x) => x.quality !== "A") }))}</span>`;
  };
  let tipText = "";
  if (paired) {
    const factor = v.calc_settings?.kwh_per_l ?? 8.9;
    body = html`<div class="hero-reading"><strong class="big-val num">${num(c.equiv_per100)}</strong><span>L/100 km</span></div>`;
    const start = c.start_ts || c.from_ts, end = c.end_ts || c.to_ts;
    foot = [start && fmtDate(start), end && "截至 " + fmtDate(end), c.uncovered_km > 0 && "后续 " + km(c.uncovered_km) + " km 未计入"];
    tipText = [scopeText(c), "同段油耗 " + num(c.per100) + " L/100 km · 电耗 " + num(c.elec_per100) + " kWh/100 km",
      rangeText(c,"L"), "折合油耗 = 油耗 + 电耗 ÷ " + factor,
      c.elec_share != null && "电能占比 " + num(c.elec_share*100,0) + "%", c.cost_per_km != null && "每公里 ¥" + fixed(c.cost_per_km)].filter(Boolean).join("；");
  } else if (available.length === 1) {
    const [key, label, unit] = available[0];
    const x = L[key];
    const end = x.end_ts || x.to_ts;
    const meta = [end && `截至 ${fmtDate(end)}`, rangeText(x, unit)].filter(Boolean).join(" · ");
    body = html`<div class="hero-main-row"><div>${bigNum(x.per100, x.stocks_known === false ? (key === "elec" ? "购电量折算" : "购油量折算") : label, unit, key, x.quality)}
      ${meta ? html`<p class="hero-scope">${meta}</p>` : ""}</div>${microSpark(key, 144, 42)}</div>`;
    const tips = sources.map(([k, lbl]) => {
      const s = scopeText(L[k]);
      return s ? `${lbl}：${s}` : "";
    }).filter(Boolean);
    tipText = tips.join("；");
    if (!hybrid) {
      if (x.distance != null) foot.push(`覆盖 ${km(x.distance)} km`);
      if (x.cost_per_km != null) foot.push(`¥${fixed(x.cost_per_km)}/km`);
    }
  } else {
    body = html`<div class="big-pair">${available.map(([key, label, unit]) => {
      const x = L[key];
      const end = x.end_ts || x.to_ts;
      const meta = [end && `截至 ${fmtDate(end)}`, rangeText(x, unit)].filter(Boolean).join(" · ");
      return html`<div>${bigNum(x.per100, x.stocks_known === false ? (key === "elec" ? "购电量折算" : "购油量折算") : label, unit, key, x.quality)}
        ${meta ? html`<p class="hero-scope">${meta}</p>` : ""}</div>`;
    })}</div>`;
    const tips = sources.map(([key, label, unit]) => {
      const x = L[key];
      const s = scopeText(x);
      return s ? `${label}：${s}` : "";
    }).filter(Boolean);
    tipText = tips.join("；");
    if (hybrid && available.length > 1) foot.push("油电各自独立计算");
    else if (!hybrid) {
      const x = L[sources[0][0]];
      if (x.distance != null) foot.push(`覆盖 ${km(x.distance)} km`);
      if (x.cost_per_km != null) foot.push(`¥${fixed(x.cost_per_km)}/km`);
    }
  }
  for (const [key] of sources) {
    const x = L[key];
    if ((!paired || c.quality === "C") && ["C", "D"].includes(x.quality) && HINT[x.hint]) {
      hint = HINT[x.hint];
      hintKind = ["need_full", "need_second_full", "need_start", "need_soc", "need_more"].includes(x.hint)
        ? (key === "fuel" ? "fuel" : "charge") : null;
      break;
    }
  }
  const t = !hybrid && v.has_elec && L.elec_totals;
  const independent = paired && L.elec?.per100 != null && (L.elec.end_ts || L.elec.to_ts) > c.end_ts;
  const electricEnd = L.elec?.end_ts || L.elec?.to_ts;
  const electricFirst = independent && c.uncovered_km > 0 && ["A", "B"].includes(L.elec.quality) &&
    Date.parse(electricEnd) - Date.parse(c.end_ts) >= 30 * 86400000;
  let title;
  if (electricFirst) title = "近期独立电耗";
  else if (paired) title = c.uncovered_km > 0 ? "历史折合油耗" : "折合油耗";
  else if (!available.length) title = "能耗数据不足";
  else if (available.length > 1) title = "近期能耗";
  else {
    const [key, label] = available[0];
    title = L[key].quality === "C" ? `${label}粗估` : `近期${label}`;
  }
  return html`<section class="card hero">
    <div class="row between"><span class="card-title">${title}</span>${paired ? qTag(electricFirst ? L.elec.quality : c.quality, null, true) : ""}</div>
    ${electricFirst ? html`<div class="hero-reading"><strong class="big-val num">${num(L.elec.per100)}</strong><span>kWh/100 km</span></div>
      <p class="hero-scope">${[L.elec.segments > 1 && `最近 ${L.elec.segments} 段`, L.elec.distance != null && `覆盖 ${km(L.elec.distance)} km`, `截至 ${fmtDate(electricEnd)}`].filter(Boolean).join(" · ")}</p>
      <div class="latest-electric"><span class="grow"><b>历史折合油耗 ${num(c.equiv_per100)}</b> L/100 km ${qTag(c.quality)}
      <small>截至 ${fmtDate(c.end_ts)} · 后续 ${km(c.uncovered_km)} km 未计入</small></span></div>` : body}
    ${!electricFirst && foot.some(Boolean) ? html`<p class="hero-scope">${foot.filter(Boolean).join(" · ")}</p>` : ""}
    ${independent && !electricFirst ? html`<div class="latest-electric"><span class="grow"><b>近期独立电耗 ${num(L.elec.per100)}</b> kWh/100 km <small>截至 ${fmtDate(L.elec.end_ts || L.elec.to_ts)} ${qTag(L.elec.quality)}</small></span>${microSpark("elec", 144, 42)}</div>` : ""}
    ${tipText || L.ledger_fuel_range || t ? html`<div class="card-fold-bar">
      <details class="audit-fold"><summary>计算依据</summary><p class="small muted">${tipText}</p>
      ${independent ? html`<p class="small muted">独立电耗：${scopeText(L.elec)}（未与历史油耗合并）</p>` : ""}
      ${L.ledger_fuel_range ? html`<p class="hero-scope">建账区间油耗 · ${km(L.ledger_fuel_range.distance)} km：
        仅能估算 ${num(L.ledger_fuel_range.low100)}–${num(L.ledger_fuel_range.high100)} L/100km（油表误差）</p>` : ""}
      ${t && (t.overall || t.drive || t.idle) ? html`<div class="hero-period"><p class="tiny muted">${fmtDate(d.range.from)} – ${fmtDate(d.range.to)}</p><div class="big-side">
        ${componentMetric("行驶电耗", t.drive?.per100, "kWh/100km")}${componentMetric("综合电耗（含静置）", t.overall?.per100, "kWh/100km")}
        ${t.idle?.unresolved_count && !t.idle.amount ? html`<span class="tiny muted">静置耗电不可分辨</span>` : t.idle ? componentMetric(t.idle.estimated_amount > 0 && !(t.idle.measured_amount > 0) ? "估算静置" : "静置耗电", t.idle.amount, "kWh") : ""}</div></div>` : ""}
      </details>
      <a class="card-more-link" data-link href="/stats/energy">能耗统计 ›</a>
    </div>` : ""}
  </section>
  ${hint ? html`<div class="callout ${hintKind === "fuel" ? "fuel" : "elec"}">${raw(icon("sparkle", 18))}<span class="grow">${hint}</span>
    ${editable && hintKind ? html`<button class="btn btn-sm ${hintKind === "fuel" ? "btn-fuel" : "btn-elec"}" data-hero-action="${hintKind}">${hintKind === "fuel" ? "记加油" : "记充电"}</button>` : ""}</div>` : ""}`;
}

/* ---------- 待确认 / 提醒 / 提车至今 ---------- */

function pendingCard(items, editable) {
  if (!items?.length) return "";
  return html`<div class="card pending-card"><div class="card-head"><span class="card-title">${raw(icon("warning", 18))}待确认</span><span class="badge warn" data-count>${items.length}</span></div>
    ${items.map((it) => html`<div class="pending-item" data-key="${it.key}">
      <span class="grow small">${it.text}</span>
      <div class="row">${it.type === "anomaly" ? html`<button class="btn btn-sm btn-soft" data-open="${it.end_id}">查看</button>` : editable ? html`<button class="btn btn-sm btn-soft" data-fix="${it.key}">补一条</button>` : ""}
      <button class="btn btn-sm btn-ghost" data-dismiss="${it.key}">忽略</button></div></div>`)}</div>`;
}

function bindPending(el, v, items) {
  el.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-open],[data-fix],[data-dismiss]");
    if (!t) return;
    e.preventDefault();
    try {
      if (t.dataset.open) return showDetail("record", +t.dataset.open);
      if (t.dataset.dismiss) {
        await api(`/api/vehicles/${v.id}/hints/dismiss`, { method: "POST", body: { key: t.dataset.dismiss } });
        const card = t.closest(".pending-card");
        t.closest(".pending-item").remove();
        const left = card.querySelectorAll(".pending-item").length;
        if (left) card.querySelector("[data-count]").textContent = left;
        else card.remove();
        return;
      }
      const it = items.find((x) => x.key === t.dataset.fix);
      const r = await api(`/api/vehicles/${v.id}/fix/missed`, { method: "POST", body: { after_id: it.after_id, before_id: it.before_id, kind: it.type === "missed_fuel" ? "fuel" : "charge" } });
      toast(`已自动补一条${it.type === "missed_fuel" ? "加油" : "充电"}（约 ${num(r.qty)}${it.type === "missed_fuel" ? "L" : "kWh"}）`, { sub: "标记为估算，可在记录里修改" });
      emit("data-changed");
    } catch (ex) {
      toastError(ex);
    }
  });
}

function remindersCard(list) {
  if (!list?.length) return "";
  return html`<div class="section-title"><span>用车提醒</span><a class="link-btn" data-link href="/reminders">全部</a></div>
    <div class="card flush list">${list.map((r) => reminderRow(r, { compact: true }))}</div>`;
}

export function historyCard(v, h) {
  if (!h || pref("hide_history", false) || h.days < 30) return "";
  const rows = [];
  if (h.fuel) rows.push(html`<div><span class="muted tiny">${h.fuel.stocks_known === false ? "购油量折算" : "平均油耗"}</span><b class="num fuel-c">${num(h.fuel.per100)}</b><small>${h.fuel.below_resolution ? "低于油表分辨率 · " : ""}L/100km${h.fuel.low100 != null ? ` (${num(h.fuel.low100)}–${num(h.fuel.high100)})` : ""}</small></div>`);
  if (h.elec) {
    const e = h.elec;
    rows.push(html`<div><span class="muted tiny">${e.stocks_known ? "库存修正电耗" : "购电量折算（非行驶电耗）"}</span>
      <b class="num elec-c">${num(e.per100)}</b><small>kWh/100km · ${e.below_resolution ? "低于分辨率 · " : ""}${km(e.distance)} km</small>
      <small>期间充入 ${num(e.added)} kWh${e.metered_added != null ? `（实录 ${num(e.metered_added)}，推算 ${num(e.modeled_added)}，账单补差 ${num(e.statement_adjustment)}）` : ""} · ${e.stocks_known ? "库存修正 " + num(e.stock_delta) + " kWh" : "端点库存不全，未作修正"}</small></div>`);
  }
  return html`<div class="card history" id="history-card">
    <div class="card-head"><span class="card-title">${raw(icon("history", 18))}${h.scope === "delivery" ? "提车至今" : "记账以来"}</span>
      <span class="row">${h.has_summary ? html`<span class="badge">含历史汇总</span>` : ""}<button class="icon-btn" id="history-hide" aria-label="隐藏" style="width:28px;height:28px">${raw(icon("x", 14))}</button></span></div>
    <div class="history-grid">
      <div class="span-2"><span class="muted tiny">累计里程（${h.days} 天）</span><b class="num">${h.mileage_known === false ? "—" : html`${km(h.mileage)} <small>km</small>`}</b></div>
      <div><span class="muted tiny">累计实付</span><b class="num">${h.energy_cost_missing && !h.total_cents ? "—" : money(h.total_cents)}</b>
        ${h.energy_cost_missing ? html`<small>${h.total_cents ? "已知小计，" : ""}${h.energy_cost_missing} 笔补能金额未填</small>` : ""}</div>
      <div><span class="muted tiny">每公里成本（含摊销）</span><b class="num">${h.mileage_known !== false && !h.energy_cost_missing && h.total_cost_per_km != null ? "¥" + fixed(h.total_cost_per_km) : "—"}</b></div>
    </div>
    <div class="card-fold-bar">
      ${rows.length ? html`<details class="audit-fold"><summary>看能耗构成</summary><div class="history-grid">${rows}</div></details>` : ""}
      <a class="card-more-link" data-link href="/stats/cost">花费统计 ›</a>
    </div>
    ${h.summary_before_cents ? html`<p class="tiny muted">另含记账前汇总 ${money(h.summary_before_cents, { digits: 0 })}（里程未知，未计入每公里成本）</p>` : ""}
  </div>`;
}

let asideRequest = 0;
async function renderAside(v, owner) {
  const id = ++asideRequest;
  if (window.innerWidth < 1280) return;
  try {
    const acts = await api(`/api/vehicles/${v.id}/activity?limit=12`, {headers: {"X-Voltane-Account": String(owner?.id)}});
    if (id !== asideRequest || state.user !== owner || location.pathname !== "/" || currentVehicle()?.id !== v.id) return;
    setAside(acts.length ? html`<div class="aside-title">最近动态</div>
      <div class="activity">${acts.map((a) => html`<div class="act-item">${avatar(a.user, "sm")}<div class="grow"><div class="small">${a.summary}</div><div class="tiny muted">${a.user?.name || ""} · ${ago(a.created_at)}</div></div></div>`)}</div>` : null);
  } catch {
    /* 右侧栏失败不影响首页 */
  }
}
