/* 年报按记账日展示活动，金额比较沿用月报的同期区间。 */
import { $, $$, api, html, money, raw } from "./util.js";
import { icon } from "./icons.js";
import { bindRows, itemTitle, itemIcon } from "./list-rows.js";

const cash = cents => money(cents, { digits: 2 });
const monthName = key => Number(key.slice(5, 7)) + "月";
const kind = it => it.type === "expense" ? "expense" : it.kind;
const kinds = [["fuel", "加油"], ["charge", "充电"], ["expense", "费用"], ["snapshot", "快照"]];

export function activityMonths(months, items, end) {
  const days = new Map();
  for (const it of items) {
    const key = it.occurred_at.slice(0, 10);
    if (key > end) continue;
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(it);
  }
  return months.map(({ month }) => {
    const [y, m] = month.split("-").map(Number);
    const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
    const dates = [];
    for (let day = 1; day <= new Date(y, m, 0).getDate(); day++) {
      const key = month + "-" + String(day).padStart(2, "0");
      if (key > end) break;
      dates.push({ key, entries: days.get(key) || [] });
    }
    const active = dates.filter(d => d.entries.length);
    return { month, offset, dates, active, count: active.reduce((n, d) => n + d.entries.length, 0) };
  });
}

function heatCard(months) {
  const count = months.reduce((n, m) => n + m.count, 0);
  const days = months.reduce((n, m) => n + m.active.length, 0);
  return html`<div class="card year-heat">
    <div class="card-head wrap"><span class="card-title">年度记账日历</span>
      <span class="small muted">${days}天有记录 · ${count}笔</span></div>
    <div class="year-months">${months.map(m => html`
      <button data-ym="${m.month}" aria-label="${monthName(m.month)}，${m.active.length}天有记录，共${m.count}笔">
        <span class="row between"><b>${monthName(m.month)}</b><span class="tiny muted">${m.count}笔</span></span>
        <span class="year-days" aria-hidden="true">${m.dates.map(({ key, entries }, i) =>
          html`<i class="density-${Math.min(3, entries.length)}" style="${i ? "" : "grid-column:" + (m.offset + 1)}" title="${key} · ${entries.length}笔"></i>`)}
        </span>
      </button>`)}</div>
    <div class="year-key tiny muted"><span>选择月份查看逐笔记录 · 周一开始 · 不含汇总</span>
      <span>${["0", "1", "2", "3+"].map((n, i) => html`<i class="density-${i}"></i>${n}`)} 笔/天</span></div>
  </div>`;
}

function hasSpending(r) {
  return r.total_cents > 0 || r.fuel_count || r.elec_count || r.energy_cost_missing || Object.keys(r.categories || {}).length;
}

export function waterfall({ report, prev }) {
  const range = r => r.from + " 至 " + r.to.slice(5);
  const missing = report.energy_cost_missing || prev.energy_cost_missing;
  const delta = report.total_cents - prev.total_cents;
  const signed = n => (n > 0 ? "+" : "") + cash(n);
  const title = html`<div class="card-head wrap"><span class="card-title">支出变化</span>
    <span class="small muted">${monthName(report.from)}对比${monthName(prev.from)}</span></div>`;
  const dates = html`<p class="tiny muted wf-dates">本期 ${range(report)}<br>上期 ${range(prev)}</p>`;
  const summary = report.summary_cents || prev.summary_cents;
  const note = summary ? html`<p class="tiny muted">含账单补差，本期${cash(report.summary_cents)}，上期${cash(prev.summary_cents)}。</p>` : "";
  if (missing || !hasSpending(prev) || !hasSpending(report)) {
    const value = r => {
      if (!hasSpending(r)) return "无支出记录";
      if (!r.energy_cost_missing) return cash(r.total_cents);
      return (r.total_cents ? "已知 " + cash(r.total_cents) + "，" : "") + r.energy_cost_missing + "笔补能金额未填";
    };
    return html`${title}<div class="wf-summary"><b>本期 ${value(report)}</b><span>上期 ${value(prev)}</span></div>
      <p class="small muted">${missing ? "金额不完整，暂不计算差额。" : "缺少可对比的支出记录。"}</p>${dates}${note}`;
  }
  let level = prev.total_cents;
  const steps = [{ label: "上期", start: 0, end: level }];
  for (const [key, label] of [["fuel_cents", "加油"], ["elec_cents", "充电"], ["other_cents", "其他"]]) {
    if (!report[key] && !prev[key]) continue;
    const change = report[key] - prev[key];
    steps.push({ label, start: level, end: level + change, change });
    level += change;
  }
  steps.push({ label: "本期", start: 0, end: report.total_cents });
  const peak = Math.max(1, ...steps.map(s => s.end));
  const pct = n => (100 * n / peak).toFixed(3) + "%";
  return html`${title}
    <div class="wf-summary"><b class="num">${delta ? (delta > 0 ? "多支出 " : "少支出 ") + cash(Math.abs(delta)) : "与上期持平"}</b></div>
    ${steps.map(({ label, start, end, change }, i) => html`
      <div class="wf-row"><span>${label}</span>
        <span class="wf-track" aria-hidden="true">
          <i class="${change == null ? "total" : change > 0 ? "up" : change < 0 ? "down" : "flat"}"
            style="left:${pct(Math.min(start, end))};width:${pct(Math.abs(end - start))}"></i>
          ${i < steps.length - 1 ? html`<em style="left:${pct(end)}"></em>` : ""}
        </span>
        <b class="num">${change == null ? cash(end) : signed(change)}</b>
      </div>`)}
    ${dates}${note}`;
}

function eventAmount(it) {
  if (it.status === "in_progress") return "";
  const base = it.amount_cents != null ? cash(it.amount_cents) : it.kind === "snapshot" ? "" : "金额未填";
  return html`${base}${it.extra_fee_cents ? html`<small>附加费 ${cash(it.extra_fee_cents)}</small>` : ""}`;
}

function timeline(month, filter, limit) {
  const all = month.active.slice().reverse().flatMap(day => day.entries);
  const rows = filter ? all.filter(it => kind(it) === filter) : all;
  const filters = kinds.filter(([key]) => all.some(it => kind(it) === key));
  return html`<div class="card-head wrap"><span class="card-title">${monthName(month.month)}用车时间轴</span>
    <button class="link-btn" data-calendar>查看月报 ›</button></div>
    ${filters.length > 1 ? html`<div class="chips wrap">${[["", "全部"], ...filters].map(([key, name]) =>
      html`<button class="chip sm ${key === filter ? "on" : ""}" aria-pressed="${key === filter}" data-kind="${key}">${name}</button>`)}</div>` : ""}
    ${rows.length ? rows.slice(0, limit).map(it => html`
      <button class="rec-row year-event" data-type="${it.type}" data-id="${it.id}">
        <time datetime="${it.occurred_at}">${it.occurred_at.slice(5, 10)}<small>${it.occurred_at.slice(11, 16)}</small></time>
        ${itemIcon(it)}<span class="grow">${itemTitle(it)}
          ${it.place_name || it.vendor ? html`<small>${it.place_name || it.vendor}</small>` : ""}
        </span>
        <b class="num">${eventAmount(it)}</b>
      </button>`) : html`<p class="small muted">本月没有逐笔记录。</p>`}
    ${rows.length > limit ? html`<button class="link-btn" data-more>再看${Math.min(8, rows.length - limit)}笔 ↓</button>` : ""}`;
}

export async function loadActivity(root, data, vehicle, options) {
  const { headers, signal, current, denied, calendar } = options;
  const live = () => current() && root.isConnected && !signal.aborted;
  const params = new URLSearchParams({ vehicle_id: vehicle.id, compact: "true", limit: "200",
    date_from: data.report.from, date_to: data.report.to });
  const items = [];
  function failure(box, error, retry) {
    if (!live()) return;
    if (error.status === 403 || error.status === 404) return denied();
    box.innerHTML = '<button class="btn btn-sm">加载失败，点击重试</button>';
    $("button", box).onclick = retry;
  }
  try {
    do {
      const page = await api("/api/records?" + params, { headers, signal });
      if (!live()) return;
      items.push(...page.items);
      if (!page.next) break;
      params.set("cursor", page.next);
    } while (true);
  } catch (e) {
    failure(root, e, () => {
      root.textContent = "正在加载记账日历…";
      loadActivity(root, data, vehicle, options);
    });
    return;
  }
  const months = activityMonths(data.months, items, data.report.to);
  if (!months.length) return root.replaceChildren();
  root.innerHTML = String(html`${heatCard(months)}
    <div class="year-step">
      <button class="icon-btn" data-shift="-1" aria-label="上个月">${raw(icon("left", 18))}</button>
      <b></b>
      <button class="icon-btn" data-shift="1" aria-label="下个月">${raw(icon("right", 18))}</button>
    </div>
    <div class="year-detail">
      <section class="card" id="year-bridge"></section>
      <section class="card" id="year-events"></section>
    </div>`);
  const step = $(".year-step", root);
  const events = $("#year-events", root);
  const bridge = $("#year-bridge", root);
  bindRows(events);
  let selected, filter, limit, request = 0;
  function drawEvents() {
    events.innerHTML = String(timeline(selected, filter, limit));
  }
  events.onclick = e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-calendar")) return calendar(selected.month);
    if (b.hasAttribute("data-kind")) {
      filter = b.dataset.kind;
      limit = 5;
      drawEvents();
      $(".chip.on", events).focus({ preventScroll: true });
    } else if (b.hasAttribute("data-more")) {
      limit += 8;
      drawEvents();
    }
  };
  async function compare() {
    if (!live()) return;
    const seq = ++request;
    bridge.textContent = "正在加载支出变化…";
    try {
      const report = await api(`/api/stats/monthly-report?vehicle_id=${vehicle.id}&month=${selected.month}`, { headers, signal });
      if (live() && seq === request) bridge.innerHTML = String(waterfall(report));
    } catch (e) {
      if (seq === request) failure(bridge, e, compare);
    }
  }
  function select(month) {
    selected = month;
    $("b", step).textContent = monthName(month.month) + "明细";
    $$(".icon-btn", step).forEach(b => {
      b.disabled = !months[months.indexOf(month) + Number(b.dataset.shift)];
    });
    filter = "";
    limit = 5;
    $$("[data-ym]", root).forEach(b => b.setAttribute("aria-pressed", String(b.dataset.ym === month.month)));
    drawEvents();
    compare();
  }
  step.onclick = e => {
    const b = e.target.closest("[data-shift]");
    if (b && !b.disabled) select(months[months.indexOf(selected) + Number(b.dataset.shift)]);
  };
  $$("[data-ym]", root).forEach((b, i) => b.onclick = () => {
    select(months[i]);
    if (step.getBoundingClientRect().top > window.innerHeight - 240) step.scrollIntoView({ block: "start" });
  });
  const index = data.months.findLastIndex((m, i) => months[i].count || m.total_cents || m.energy_cost_missing);
  select(months[index < 0 ? months.length - 1 : index]);
}
