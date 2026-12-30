/* record-form.js — 加油 / 充电 / 状态快照 / 费用 表单
   自动推算规则（方案 4.10.3）：字段为空时才自动填，填了以用户为准；自动填的数量记入 estimated_fields。 */
import { clearProblem, labelFields, showProblem, updateTimeLabel, wireAmountMode } from "./form-feedback.js";
import { CATEGORY_ICON, icon } from "./icons.js";
import { changePending, submitEntry, flush } from "./outbox.js";
import {
  CHARGE_LABEL,
  EXPENSE_LABEL,
  FUEL_GRADES,
  SNAPSHOT_TAGS,
  canEdit,
  currentVehicle,
  forgetVehicle,
  offlineCanEdit,
  emit,
  gradeLabel,
  pref,
  savePref,
  state,
} from "./state.js";
import { bindChips, confirmDialog, setLoading, sheet, toast, toastError } from "./ui.js";
import {
  $,
  $$,
  api,
  durationText,
  esc,
  evalAmount,
  roundCents,
  fixed,
  fmtDate,
  html,
  km,
  localISO,
  money,
  num,
  parseLocal,
  raw,
  store,
  toNum,
  todayISO,
  uuid,
  visibleTiming,
} from "./util.js";

const NO_VEHICLE_ACCESS = "这辆车已不可访问，当前表单不能提交。已输入的内容仍保留在这里。";
const KIND_TITLE = { fuel: "加油", charge: "充电", snapshot: "状态快照", expense: "费用" };
// 自动推算的字段 → 引擎里的估算字段名
const EST_NAME = {
  fuel_liters: "fuel_l",
  fuel_level_before_pct: "fuel_before_pct",
  fuel_level_after_pct: "fuel_after_pct",
  charge_kwh: "charge_kwh",
  soc_after_pct: "soc_after",
  soc_before_pct: "soc_before",
  fuel_unit_price: "fuel_unit_price",
  amount: "paid_cents",
};

/* ---------- 字段渲染 ---------- */

function numField(name, label, unit, { ph = "", hint = "", mode = "decimal", cls = "" } = {}) {
  return html`<div class="field ${cls}" data-f="${name}"><label>${label}</label>
    <div class="input-wrap"><input class="input num" name="${name}" inputmode="${mode}" autocomplete="off" placeholder="${ph}">
    <span class="auto-tag hidden">自动</span><span class="unit">${unit}</span></div>
    ${hint ? html`<span class="hint">${hint}</span>` : ""}</div>`;
}

function levelField(name, label, { tone = "elec", hint = "" } = {}) {
  return html`<div class="field level-field" data-f="${name}" data-tone="${tone}"><label>${label}<span class="lv-hint tiny muted"></span><span class="lv-val num"></span></label>
    <div class="level-row"><input type="range" min="0" max="100" step="5" value="0" class="lv-range unset" aria-label="${label}">
      <div class="input-wrap lv-num"><input class="input num" name="${name}" inputmode="decimal" placeholder="–"><span class="auto-tag hidden">自动</span><span class="unit">%</span></div></div>
    ${hint ? html`<span class="hint">${hint}</span>` : ""}</div>`;
}

function gaugeField(name, label, v) {
  if (v.fuel_gauge_mode === "bars" && v.fuel_gauge_bars) {
    const n = v.fuel_gauge_bars;
    return html`<div class="field gauge-field" data-f="${name}" data-bars="${n}"><label>${label}<span class="lv-val num"></span></label>
      <div class="bars">${Array.from({ length: n }, (_, i) => raw(`<button type="button" data-b="${i + 1}" aria-label="${i + 1} 格"></button>`))}</div>
      <input type="hidden" name="${name}"><span class="hint">点格子：亮了几格就点第几格，再点一次清除</span></div>`;
  }
  if (!v.tank_capacity_l) return levelField(name, label, { tone: "fuel" });
  // 知道油箱容积时可以在百分比和升之间切换，存的始终是百分比
  const unit = fuelUnit(v);
  return html`<div class="field level-field ${unit === "liters" ? "unit-liters" : ""}" data-f="${name}" data-tone="fuel" data-liters="1" data-tank="${v.tank_capacity_l}">
    <label>${label}<span class="lv-val num"></span><span class="unit-toggle"><button type="button" data-unit="pct">%</button><button type="button" data-unit="liters">L</button></span></label>
    <div class="level-row"><input type="range" min="0" max="100" step="5" value="0" class="lv-range unset" aria-label="${label}">
      <div class="input-wrap lv-num"><input class="input num" name="${name}" inputmode="decimal" placeholder="–"><span class="auto-tag hidden">自动</span><span class="unit">%</span></div></div>
    <div class="input-wrap lit-wrap"><input class="input num" data-lit inputmode="decimal" placeholder="仪表显示的剩余升数"><span class="unit">L</span></div></div>`;
}

/** 油量输入单位：上次在表单里选的，没选过按车辆的油表显示方式。 */
function fuelUnit(v) {
  return pref("fuel_unit", v.fuel_gauge_mode === "liters" ? "liters" : "pct");
}

function placeButtons(places, kind) {
  const filtered = places.filter((p) => {
    if (kind === "fuel") return p.kind !== "home_charger" && p.kind !== "charge_station";
    if (kind === "charge") return p.kind !== "gas_station";
    return true;
  });
  const top = filtered.slice(0, 6);
  return top.map((p) => html`<button type="button" class="chip sm" data-v="${p.id}" data-name="${p.name}">${raw(icon(p.kind === "home_charger" ? "home" : p.kind === "gas_station" ? "fuel" : p.kind === "charge_station" ? "bolt" : "pin", 14))}${p.name}</button>`);
}

function placeChips(places, kind) {
  const geo = window.isSecureContext && "geolocation" in navigator;
  return html`<div class="field" data-f="place"><label>地点
      ${geo ? html`<button type="button" class="link-btn tiny" data-geo style="margin-left:auto">${raw(icon("pin", 14))} 定位</button>` : ""}</label>
    <div class="chips wrap" data-place-chips>
      <button type="button" class="chip sm on" data-v="">不记录</button>
      ${placeButtons(places, kind)}
      <button type="button" class="chip sm" data-v="__other">${raw(icon("plus", 14))}其他…</button>
    </div>
    <div class="place-save hidden"><button type="button" class="link-btn tiny" data-save-place></button></div></div>`;
}

function amountModeButton() {
  return html`<button type="button" class="link-btn amount-mode" aria-pressed="false" data-amount-mode>用算式输入金额</button>`;
}

function timeField(value) {
  return html`<details class="time-edit" data-f="time"><summary>时间 <time data-time-value>${fmtDate(value,{time:true})}</time><span>修改</span></summary>
    <div class="chips" data-time-chips>
      <button type="button" class="chip sm" data-t="now">现在</button>
      <button type="button" class="chip sm" data-t="h1">1 小时前</button>
      <button type="button" class="chip sm" data-t="morning">今天早上</button>
      <button type="button" class="chip sm" data-t="yesterday">昨天</button>
    </div>
    <input class="input" aria-label="记录时间" type="datetime-local" name="occurred_at" value="${value}" max="${localISO(new Date(Date.now() + 86400000))}"></details>`;
}

function odoField() {
  return html`<div class="field" data-f="odo"><label>里程<span class="odo-delta muted tiny" style="margin-left:auto"></span></label>
    <div class="input-wrap"><input class="input num big-input" name="odometer_km" inputmode="numeric" placeholder="输入仪表盘总里程"><span class="unit">km</span></div>
    <div class="row wrap tiny">
      <label class="mini-check"><input type="checkbox" name="trip_mode"> 本次行驶</label>
      <label class="mini-check"><input type="checkbox" name="odo_unknown"> 里程不详</label>
      <span class="tiny muted" data-odo-unknown-hint hidden>按前后记录估算</span>
    </div></div>`;
}

function moneyTriple(kind) {
  const q = kind === "fuel" ? "fuel_liters" : "charge_kwh";
  const p = kind === "fuel" ? "fuel_unit_price" : "charge_unit_price";
  return html`<div class="grid-3 triple">
    ${numField(q, kind === "fuel" ? "加油量" : "充电量", kind === "fuel" ? "L" : "kWh")}
    ${numField("amount", "实付金额", "元")}
    ${kind === "fuel" ? numField(p, "单价", "元/L") : html`<div class="field" data-f="${p}"><label>单价</label>
      <div class="input-wrap"><input class="input num derived" name="${p}" readonly tabindex="-1" placeholder="自动"><span class="unit">元/度</span></div></div>`}
  </div>`;
}

/* ---------- 主入口 ---------- */

/**
 * 打开记录表单。record 为编辑对象（含 type=record/expense）；finish=true 表示结束一条「充电中」。
 */
export async function openRecordForm({ kind = "fuel", record = null, finish = false, vehicle = null, preset = {}, queuedItem = null, started = performance.now(), opened = started } = {}) {
  if (queuedItem) record = { ...queuedItem.body, type: queuedItem.url === "/api/expenses" ? "expense" : "record" };
  const v = vehicle || (record ? state.vehicles.find((x) => x.id === record.vehicle_id) : currentVehicle());
  if (!v) return;
  if (state.offlineOnly ? !offlineCanEdit(v.id) : !canEdit(state.vehicles.find(car => car.id === v.id) || null)) {
    toast(state.offlineOnly ? "请联网核对车辆权限后再记账" : "当前车辆只能查看");
    return;
  }
  if (record) kind = record.type === "expense" ? "expense" : record.kind;
  const isEdit = !!record;
  const kinds = [v.has_fuel && "fuel", v.has_elec && "charge", "snapshot", "expense"].filter(Boolean);
  if (!kinds.includes(kind)) kind = kinds[0];

  const st = { ownerId: state.user?.id, queuedItem, started, opened, coords: record ? { lat: record.lat, lng: record.lng } : null, kind, prefill: null, place: null, est: new Set(), estSticky: new Set(), lastEdited: [], time: null, record };

  // A cross-tab login change can reload a form before its debounced draft write.
  const flushDraft = () => finishDraft(st, true);
  window.addEventListener("pagehide", flushDraft);
  const titleOf = (k) => (k === "expense" ? "记费用" : KIND_TITLE[k]);
  await sheet({
    subtitle: v.name,
    title: queuedItem ? "编辑本机待同步记录" : isEdit ? (finish ? "结束充电" : "编辑" + KIND_TITLE[kind]) : titleOf(kind),
    onClose() {
      window.removeEventListener("pagehide", flushDraft);
      st.stopHints?.();
      flushDraft();
      st.dismissDraft?.();
    },
    render(body, ctx) {
      body.innerHTML = String(html`
        ${!isEdit ? html`<div class="segmented kind-seg">${kinds.map((k) =>
          html`<button type="button" data-v="${k}" aria-pressed="${k===kind}" data-tone="${k === "charge" ? "elec" : k === "expense" ? "expense" : k}" class="${k === kind ? "on" : ""}">${raw(icon(k === "fuel" ? "fuel" : k === "charge" ? "bolt" : k === "snapshot" ? "gauge" : "receipt", 16))}${k === "snapshot" ? "快照" : KIND_TITLE[k]}</button>`)}</div>` : ""}
        <div data-form-slot></div>`);
      const seg = $(".kind-seg", body);
      if (seg) {
        seg.addEventListener("click", (e) => {
          const b = e.target.closest("button[data-v]");
          if (!b || b.dataset.v === st.kind || st.submitting || st.accessLost) return;
          const keep = snapshotCommon(body, st);
          if (keep.unresolvedTrip) { toast("尚无上一笔里程，请先填总里程再切换类型"); return; }
          $$("button", seg).forEach(x=>{x.classList.toggle("on",x===b);x.setAttribute("aria-pressed",String(x===b));});
          finishDraft(st, true);
          st.started = performance.now();
          st.clientId = null;
          st.coords = null;
          st.kind = b.dataset.v;
          ctx.setTitle(titleOf(st.kind));
          renderForm(body, ctx, v, st, { record: null, keep, preset: {} });
        });
      }
      renderForm(body, ctx, v, st, { record, finish, preset });
    },
  });
}

function snapshotCommon(body, st) {
  const f = $("form", body);
  const trip = f.trip_mode?.checked;
  const base = trip ? formNeighbors(st, f.occurred_at.value).prev?.[1] : null;
  const odo = toNum(f.odometer_km?.value);
  const total = trip ? (base != null && odo != null ? base + odo : null) : odo;
  return { occurred_at: f.occurred_at?.value, odometer_km: total, unresolvedTrip: trip && odo != null && base == null, note: f.note?.value };
}

function renderForm(body, ctx, v, st, { record, finish = false, keep = null, preset = {} }) {
  st.stopHints?.();
  st.stopHints = st.resumeHints = null;
  st.hintsLoading = false;
  st.near = null;
  st.dismissDraft?.();
  st.dismissDraft = null;
  // 类型切换时丢弃旧表单及其监听器，避免旧费用草稿处理器写入新的加油表单。
  const form = document.createElement("form");
  form.className = "rec-form stack";
  form.dataset.kind = st.kind;
  form.autocomplete = "off";
  form.noValidate = true;
  form.addEventListener("submit", e => e.preventDefault());
  $("[data-form-slot]", body).replaceChildren(form);
  const kind = st.kind;
  // 已保存记录里的估算字段原样保留（仍算估算），用户改了对应字段才去掉
  st.estSticky = new Set(record?.estimated_fields || []);
  st.est = new Set(st.estSticky);
  st.lastEdited = [];
  st.place = null;
  st.limitSoc = record?.charge_to_limit ? record.soc_after_pct : null;
  st.limitSocIsUser = st.limitSoc != null && !st.estSticky.has("soc_after");
  // Render real inputs and restore drafts synchronously. Hints never replace the form.
  st.prefill = { places: [], recent_notes: [] };
  const time = record?.occurred_at || keep?.occurred_at || localISO();
  const detailed = v.record_style !== "simple";
  const compact = window.matchMedia("(max-width: 767px)").matches;

  if (kind === "expense") {
    const update = renderExpense(form, ctx, v, st, { record, time, keep, preset });
    bindFormHints(form, ctx, v, st, record, update);
    return;
  }

  const p = st.prefill;
  const socLabel = "当前电量";
  const levelBlock = (inMore) => {
    const out = [];
    if (kind === "fuel" && v.has_elec && detailed !== inMore) out.push(levelField("soc_before_pct", "当前电量"));
    if (kind === "charge" && v.has_fuel && inMore) out.push(gaugeField("fuel_level_before_pct", "当前油量", v));
    if (kind === "snapshot" && !inMore) {
      if (v.has_elec) out.push(levelField("soc_before_pct", socLabel));
      if (v.has_fuel) out.push(gaugeField("fuel_level_before_pct", "油量", v));
    }
    return out;
  };

  form.innerHTML = String(html`
    ${record?.status === "in_progress" && kind === "charge" && !finish ? html`<p class="callout">仍在充电中。保存修改不会结束充电。</p>` : ""}
    <section class="entry-group">
      <h3>${kind === "snapshot" ? "车辆状态" : "记账信息"}</h3>
      ${kind === "charge" && !record ? html`<div class="segmented charge-stage" data-stage><button type="button" data-step="bill" class="on" aria-pressed="true">已充完 · 记账单</button><button type="button" data-step="start" aria-pressed="false">刚插枪 · 记开始</button></div>` : ""}
      ${kind === "charge" ? html`<div class="charge-bill">${moneyTriple("charge")}<div class="tariff-note tiny muted hidden"></div></div>` : ""}
      ${!record ? html`<div class="row between hidden" data-previous><span class="tiny muted"></span><button type="button" class="link-btn tiny" data-same>${raw(icon("copy", 14))} 同上次</button></div>` : ""}
      ${kind === "fuel" ? html`
        <div class="field"><label>标号</label><div class="chips" data-grade>${FUEL_GRADES.map((g) => html`<button type="button" class="chip sm" data-v="${g}">${gradeLabel(g)}</button>`)}</div></div>` : ""}
      ${kind === "fuel" ? moneyTriple("fuel") : ""}
      ${odoField()}
      ${timeField(time)}
      ${kind === "fuel" ? html`
        <label class="switch big-switch"><span class="switch-text"><span>${raw(icon("fuel", 18))} 加满</span><small>加满之间的油耗最准</small></span><input type="checkbox" name="fuel_is_full" checked><span class="track"></span></label>` : ""}
      ${kind === "charge" ? html`
        <div class="field"><label>方式</label><div class="chips" data-ctype>${Object.entries(CHARGE_LABEL).map(([k, l]) => html`<button type="button" class="chip sm" data-v="${k}">${l}</button>`)}</div></div>` : ""}
      ${kind === "snapshot" ? levelBlock(false) : ""}
    </section>
    <section class="entry-group">
      <div class="entry-state">
        <h3>${kind === "snapshot" ? "标签与备注" : "车辆状态与地点"}</h3>
        ${kind === "fuel" ? levelBlock(false) : ""}
        ${kind === "charge" ? html`
          <div class="grid-2 soc-pair">${levelField("soc_before_pct", "充前电量")}${levelField("soc_after_pct", "充后电量")}</div>
          <label class="switch charge-bill"><span class="switch-text"><span data-charge-limit>充到上限（${num(st.limitSoc ?? v.charge_limit_pct)}%）</span></span><input type="checkbox" name="charge_to_limit"><span class="track"></span></label>
        ` : ""}
        ${kind === "snapshot" ? html`
          <div class="field"><label>标签</label><div class="chips" data-snap>${["before_park", "after_park", "month_start", "other"].map((t) => html`<button type="button" class="chip sm" data-v="${t}">${SNAPSHOT_TAGS[t]}</button>`)}</div><p class="hint" data-park-help hidden>停车前后各记一次，可估算静置耗电。</p></div>` : ""}
        ${kind !== "snapshot" ? placeChips(p?.places || [], kind) : ""}
        <details class="more" ${kind === "snapshot" ? "hidden" : ""} ${record && !compact && hasMore(record, kind) ? "open" : ""}><summary>${raw(icon("down", 16))}补充信息</summary><div class="stack">
          ${kind !== "snapshot" ? amountModeButton() : ""}
          ${kind === "fuel" ? html`<div class="grid-2">${gaugeField("fuel_level_before_pct", "加油前油量", v)}<div class="after-wrap">${gaugeField("fuel_level_after_pct", "加油后油量", v)}</div></div>` : ""}
          ${levelBlock(true)}
          ${kind === "charge" ? html`<div class="grid-3 charge-bill">${numField("charge_minutes", "时长", "分钟", { mode: "numeric" })}${numField("energy_fee", "电费", "元", { mode: "text" })}${numField("service_fee", "服务费", "元", { mode: "text" })}</div>
            ${numField("extra_fee", "占位/停车费", "元", { mode: "text", hint: "计入花费，不计入电价" })}` : ""}
          ${kind === "fuel" ? numField("extra_fee", "其他费用（洗车等）", "元", { mode: "text", hint: "计入花费，不计入油价" }) : ""}
          ${kind !== "snapshot" ? html`<label class="switch"><span class="switch-text"><span>这之前有漏记的${kind === "fuel" ? "加油" : "充电"}</span><small>勾选后跳过上一段能耗计算，避免拉高平均值</small></span><input type="checkbox" name="missed_before"><span class="track"></span></label>` : ""}
        </div></details>
        <p class="small muted charge-bill" data-paid-preview hidden></p>
      </div>
      <div class="field"><label>备注</label>
        <div class="chips hidden" data-notes></div>
        <textarea class="input" name="note" rows="2" maxlength="500" placeholder="可不填"></textarea></div>
    </section>
    <div class="form-error" role="alert"></div>`);

  labelFields(form);
  wireAmountMode(form);
  wireCommon(form, v, st);
  if (record) {
    form.dataset.edit = "1";
    fillRecord(form, v, st, record, finish);
  } else {
    applyDefaults(form, v, st, kind, keep, preset);
    restoreDraft(form, v, st, () => renderForm(body, ctx, v, st, { record: null, preset: {} }));
  }
  recompute(form, v, st);

  const saveLabel = state.offlineOnly ? "保存到本机" : st.queuedItem ? "保存并重试" : finish ? "结束充电" : "保存";
  ctx.setFoot(String(html`${!record ? html`<button type="button" class="btn btn-ghost" data-again>${state.offlineOnly ? "存到本机并再记" : "保存并再记"}</button>` : ""}
    <button type="button" class="btn btn-primary grow" data-save>${raw(icon("check", 18))}<span data-submit-label>${saveLabel}</span></button>`));
  const stage = $("[data-stage]", form);
  const startOnly = () => !!stage && form.dataset.chargeStage === "start";
  const syncStage = () => {
    if (!stage) return;
    const start = startOnly();
    $$("button",stage).forEach(b => { const active = b.dataset.step === (start ? "start" : "bill"); b.classList.toggle("on",active); b.setAttribute("aria-pressed", String(active)); });
    $("[data-submit-label]",ctx.foot).textContent = start ? (state.offlineOnly ? "开始充电 · 存本机" : "记下开始充电") : saveLabel;
    $("[data-again]",ctx.foot).hidden = start;
  };
  if (stage) stage.onclick = e => { const b=e.target.closest("[data-step]"); if (!b || st.submitting) return; form.dataset.chargeStage=b.dataset.step; clearProblem(form,ctx); syncStage(); saveDraft(form,v,st); };
  syncStage();
  $("[data-save]", ctx.foot).onclick = (e) => save(form, ctx, v, st, { record, finish, startOnly:startOnly(), again: false, btn: e.currentTarget });
  const again = $("[data-again]", ctx.foot);
  if (again) again.onclick = (e) => save(form, ctx, v, st, { record, again: true, btn: e.currentTarget });
  bindFormHints(form, ctx, v, st, record, () => recompute(form, v, st));
}

function hasMore(r, kind) {
  return r.fuel_level_before_pct != null || r.fuel_level_after_pct != null || r.missed_before || r.extra_fee_cents ||
    r.charge_minutes || r.energy_fee_cents || (kind === "charge" && r.fuel_level_before_pct != null);
}

/* ---------- 交互绑定 ---------- */

function wireCommon(form, v, st) {
  // 时间快捷
  $("[data-time-chips]", form)?.addEventListener("click", (e) => {
    const c = e.target.closest("[data-t]");
    if (!c) return;
    const d = new Date();
    if (c.dataset.t === "h1") d.setHours(d.getHours() - 1);
    if (c.dataset.t === "morning") d.setHours(8, 0);
    if (c.dataset.t === "yesterday") d.setDate(d.getDate() - 1);
    form.occurred_at.value = localISO(d);
    $$("[data-t]", form).forEach((x) => x.classList.toggle("on", x === c));
    recompute(form, v, st);
    saveDraft(form, v, st);
  });
  // 单选胶囊
  for (const [sel, name] of [["[data-grade]", "fuel_grade"], ["[data-ctype]", "charge_type"], ["[data-snap]", "snapshot_tag"]]) {
    const el = $(sel, form);
    if (el) {
      bindChips(el, { onChange: () => {
        form.dataset[name] = $(".chip.on", el)?.dataset.v || "";
        if (name === "charge_type") invalidateEstimates(form, st, name);
        recompute(form, v, st);
        saveDraft(form, v, st);
      } });
    }
  }
  $("[data-notes]", form)?.addEventListener("click", (e) => {
    const c = e.target.closest("[data-v]");
    if (!c) return;
    const t = form.note;
    setUser(t, t.value ? (t.value.includes(c.dataset.v) ? t.value : t.value + " " + c.dataset.v) : c.dataset.v);
    saveDraft(form, v, st);
  });
  // 地点
  const pc = $("[data-place-chips]", form);
  if (pc) {
    pc.addEventListener("click", (e) => {
      const c = e.target.closest(".chip");
      if (!c) return;
      if (c.dataset.v === "__other") return pickPlace(form, v, st);
      setPlace(form, v, st, c.dataset.v ? st.prefill.places.find((p) => String(p.id) === c.dataset.v) : null);
      saveDraft(form, v, st);
    });
  }
  $("[data-geo]", form)?.addEventListener("click", () => locate(form, v, st));
  $("[data-save-place]", form)?.addEventListener("click", async (e) => {
    const cur = st.place;
    if (!cur || cur.id) return;
    const kind = st.kind === "fuel" ? "gas_station" : form.dataset.charge_type === "home" ? "home_charger" : "charge_station";
    const btn = e.currentTarget;
    setLoading(btn, true);
    try {
      const pl = await api("/api/places", { method: "POST", body: { vehicle_id: v.id, shared: true, name: cur.name, kind,
        default_charge_type: st.kind === "charge" ? form.dataset.charge_type || null : null,
        default_fuel_grade: st.kind === "fuel" ? form.dataset.fuel_grade || null : null,
        last_unit_price: toNum(form[st.kind === "fuel" ? "fuel_unit_price" : "charge_unit_price"]?.value) } });
      if (!form.isConnected) return;
      st.prefill.places = [pl, ...(st.prefill.places || [])];
      $(".chip.tmp", form)?.remove();
      setPlace(form, v, st, pl);
      toast("已存为常用地点");
    } catch (ex) {
      toastError(ex);
    } finally {
      setLoading(btn, false);
    }
  });
  // 同上次
  $("[data-same]", form)?.addEventListener("click", () => {
    const l = formNeighbors(st, form.occurred_at.value).same;
    if (!l) return toast("所选时间之前没有同类记录");
    invalidateEstimates(form, st, "fuel_unit_price");
    invalidateEstimates(form, st, "charge_type");
    invalidateEstimates(form, st, "fuel_is_full");
    if (l.fuel_grade) selectChip(form, "[data-grade]", "fuel_grade", l.fuel_grade);
    if (l.charge_type) selectChip(form, "[data-ctype]", "charge_type", l.charge_type);
    if (st.kind === "fuel" && l.fuel_unit_price != null) {
      unstick(st, "fuel_unit_price");
      setUser(form.fuel_unit_price, l.fuel_unit_price);
    }
    if (l.place_id) {
      const pl = st.prefill.places.find((p) => p.id === l.place_id);
      if (pl) setPlace(form, v, st, pl);
    } else if (l.place_name) setPlace(form, v, st, { id: null, name: l.place_name });
    if (st.kind === "fuel") form.fuel_is_full.checked = !!l.fuel_is_full;
    recompute(form, v, st);
    saveDraft(form, v, st);
    toast(st.kind === "fuel" ? "已复制上次的地点、标号和单价" : "已复制上次的地点和方式");
  });
  // 数字输入：记录用户手动改过的字段
  form.addEventListener("input", (e) => {
    const t = e.target;
    if (t.name && t.classList.contains("input")) {
      t.dataset.user = t.value.trim() === "" ? "" : "1";
      clearAuto(t);
      syncLevel(t);
      if (["fuel_liters", "charge_kwh", "fuel_unit_price", "charge_unit_price", "amount"].includes(t.name)) {
        st.lastEdited = st.lastEdited.filter((n) => n !== t.name);
        if (t.value.trim()) st.lastEdited.push(t.name);
      }
      unstick(st, t.name);
      invalidateEstimates(form, st, t.name);
    }
    recompute(form, v, st);
    saveDraft(form, v, st);
  });
  form.addEventListener("change", (e) => {
    if (e.target.type === "checkbox") {
      if (e.target.name === "charge_to_limit") {
        st.limitSoc = null;
        st.limitSocIsUser = false;
        $("[data-charge-limit]", form).textContent = `充到上限（${num(v.charge_limit_pct)}%）`;
      }
      if (e.target.name === "odo_unknown") {
        form.odometer_km.disabled = e.target.checked;
        if (e.target.checked) form.odometer_km.value = "";
      }
      invalidateEstimates(form, st, e.target.name);
      recompute(form, v, st);
      saveDraft(form, v, st);
    } else if (e.target.name === "occurred_at") {
      recompute(form, v, st);
      saveDraft(form, v, st);
    }
  });
  wireLevels(form, v, st);
}

function wireLevels(form, v, st) {
  $$(".level-field", form).forEach((f) => {
    const range = $(".lv-range", f);
    const inp = $("input.input", f);
    range.addEventListener("input", () => {
      inp.value = range.value;
      inp.dataset.user = "1";
      range.style.setProperty("--p", range.value + "%");
      range.classList.remove("unset");
      clearAuto(inp);
      unstick(st, inp.name);
      invalidateEstimates(form, st, inp.name);
      recompute(form, v, st);
      saveDraft(form, v, st);
    });
  });
  $$(".gauge-field", form).forEach((f) => {
    const n = +f.dataset.bars;
    const hidden = $("input[type=hidden]", f);
    f.addEventListener("click", (e) => {
      const b = e.target.closest("[data-b]");
      if (!b) return;
      const k = +b.dataset.b;
      const cur = hidden.value ? Math.round((+hidden.value / 100) * n) : 0;
      hidden.value = cur === k ? "" : ((k / n) * 100).toFixed(1);
      hidden.dataset.user = hidden.value ? "1" : "";
      clearAuto(hidden);
      unstick(st, hidden.name);
      invalidateEstimates(form, st, hidden.name);
      recompute(form, v, st);
      saveDraft(form, v, st);
    });
  });
  $$("[data-liters]", form).forEach((f) => {
    const lit = $("[data-lit]", f);
    const pct = $("input[name]", f);
    lit.addEventListener("input", () => {
      const l = toNum(lit.value);
      pct.value = l == null ? "" : Math.min((l / v.tank_capacity_l) * 100, 100).toFixed(1);
      pct.dataset.user = pct.value ? "1" : "";
      clearAuto(pct);
      lit.classList.remove("auto");
      syncLevel(pct);
      unstick(st, pct.name);
      invalidateEstimates(form, st, pct.name);
      recompute(form, v, st);
      saveDraft(form, v, st);
    });
    f.addEventListener("click", (e) => {
      const b = e.target.closest("[data-unit]");
      if (!b) return;
      $$("[data-liters]", form).forEach((x) => x.classList.toggle("unit-liters", b.dataset.unit === "liters"));
      savePref("fuel_unit", b.dataset.unit);
    });
  });
}

/** 用户改了某个字段：去掉它的估算标记（含已保存记录带来的）。 */
function unstick(st, fieldName) {
  const n = EST_NAME[fieldName] || (fieldName === "odometer_km" ? "odometer_km" : null);
  if (!n) return;
  st.est.delete(n);
  st.estSticky.delete(n);
}

const EST_DEPENDENCIES = {
  soc_after_pct: ["soc_before_pct", "charge_kwh", "charge_type", "charge_to_limit"],
  fuel_level_before_pct: ["fuel_liters", "fuel_is_full", "fuel_unit_price", "amount"],
  fuel_level_after_pct: ["fuel_level_before_pct", "fuel_liters", "fuel_is_full", "fuel_unit_price", "amount"],
  fuel_liters: ["fuel_level_before_pct", "fuel_is_full", "fuel_unit_price", "amount"],
  fuel_unit_price: ["fuel_liters", "amount", "fuel_level_before_pct", "fuel_is_full"],
  amount: ["fuel_liters", "fuel_unit_price", "fuel_level_before_pct", "fuel_is_full"],
};

function invalidateEstimates(form, st, source) {
  if (!st.record || st.record.source === "auto_fix") return;
  for (const [field, inputs] of Object.entries(EST_DEPENDENCIES)) {
    const estimate = EST_NAME[field];
    if (!form[field] || !st.estSticky.has(estimate) || !inputs.includes(source)) continue;
    // 历史手工估算的快照油量没有可重算的来源。
    if (field.startsWith("fuel_") && st.kind !== "fuel") continue;
    if (field === "amount" && st.kind !== "fuel") continue;
    setUser(form[field], "");
    unstick(st, field);
  }
}

function selectChip(form, sel, name, value) {
  const el = $(sel, form);
  if (!el) return;
  $$(".chip", el).forEach(c=>{const on=c.dataset.v===String(value);c.classList.toggle("on",on);c.setAttribute("aria-pressed",String(on));});
  form.dataset[name] = value;
}

function setUser(inp, val) {
  inp.value = val ?? "";
  inp.dataset.user = val == null || val === "" ? "" : "1";
  clearAuto(inp);
  syncLevel(inp);
}

function setAuto(inp, val, digits = 2) {
  if (!inp) return;
  inp.value = typeof val === "number" ? String(+val.toFixed(digits)) : val;
  inp.dataset.auto = "1";
  inp.classList.add("auto");
  inp.parentElement.querySelector(".auto-tag")?.classList.remove("hidden");
  syncLevel(inp);
}

function clearAuto(inp) {
  if (!inp) return;
  delete inp.dataset.auto;
  inp.classList.remove("auto");
  inp.parentElement?.querySelector(".auto-tag")?.classList.add("hidden");
}

function syncLevel(inp) {
  const f = inp.closest(".level-field");
  if (f) {
    const r = $(".lv-range", f);
    if (inp.value !== "") {
      r.value = inp.value;
      r.classList.remove("unset");
    } else r.classList.add("unset");
    r.style.setProperty("--p", (inp.value !== "" ? Math.min(+inp.value, 100) : 0) + "%");
  }
  const lf = inp.closest("[data-liters]");
  const lit = lf && $("[data-lit]", lf);
  // 正在输入的升数不回写，避免「3.」被改成「3」
  if (lit && inp !== lit && document.activeElement !== lit) {
    const T = +lf.dataset.tank;
    lit.value = inp.value !== "" && T ? String(+((+inp.value / 100) * T).toFixed(1)) : "";
    lit.classList.toggle("auto", !!inp.dataset.auto);
  }
  const g = inp.closest(".gauge-field");
  if (g) {
    const n = +g.dataset.bars;
    const k = inp.value ? Math.round((+inp.value / 100) * n) : 0;
    $$("[data-b]", g).forEach((b) => b.classList.toggle("on", +b.dataset.b <= k));
    $(".lv-val", g).textContent = inp.value ? `${k}/${n} 格` : "";
  }
}

/** 选中地点；用户主动选地点时带出默认方式、标号和单价，载入已保存的记录或草稿时（defaults: false）保持原值。 */
function setPlace(form, v, st, place, { defaults = true } = {}) {
  st.place = place;
  const pc = $("[data-place-chips]", form);
  if (!pc) return;
  let chip = place?.id ? $(`.chip[data-v="${place.id}"]`, pc) : null;
  $$(".chip", pc).forEach((c) => c.classList.remove("on"));
  if (!place) {
    $('.chip[data-v=""]', pc).classList.add("on");
  } else if (chip) {
    chip.classList.add("on");
  } else {
    // 临时地点或不在前 6 的常用地点：插到「其他」前面
    $(".chip.tmp", pc)?.remove();
    chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip sm on tmp";
    chip.dataset.v = place.id || "";
    chip.textContent = place.name;
    chip.onclick = (e) => e.stopPropagation();
    pc.insertBefore(chip, $('.chip[data-v="__other"]', pc));
  }
  const ps = $(".place-save", form);
  if (ps) {
    ps.classList.toggle("hidden", !place || !!place.id);
    if (place && !place.id) $("[data-save-place]", ps).textContent = `存为常用地点「${place.name}」`;
  }
  if (place?.id && defaults) {
    if (st.kind === "charge" && place.default_charge_type && place.default_charge_type !== form.dataset.charge_type) {
      invalidateEstimates(form, st, "charge_type");
      selectChip(form, "[data-ctype]", "charge_type", place.default_charge_type);
    }
    if (st.kind === "fuel" && place.default_fuel_grade) selectChip(form, "[data-grade]", "fuel_grade", place.default_fuel_grade);
    if (st.kind === "fuel" && place.last_unit_price != null &&
      (!isUser(form, "fuel_unit_price") || st.estSticky.has("fuel_unit_price"))) {
      invalidateEstimates(form, st, "fuel_unit_price");
      unstick(st, "fuel_unit_price");
      setUser(form.fuel_unit_price, place.last_unit_price);
    }
  }
  recompute(form, v, st);
}

async function pickPlace(form, v, st) {
  let draw;
  const res = await sheet({
    title: "选择地点",
    onClose() { form.removeEventListener("places-ready", draw); },
    render(body, ctx) {
      body.innerHTML = String(html`<div class="field"><input class="input" placeholder="搜索或输入新地点名称" data-q></div>
        <div class="list card flush" style="margin-top:12px" data-list></div>`);
      const q = $("[data-q]", body);
      const list = $("[data-list]", body);
      draw = () => {
        const places = st.prefill.places;
        const t = q.value.trim();
        const hits = places.filter((p) => !t || p.name.includes(t));
        list.innerHTML = String(html`${t && !places.some((p) => p.name === t) ? html`<button class="list-item" data-new>${raw(`<span class="ico sm brand">${icon("plus", 16)}</span>`)}<span class="grow">使用「${t}」<div class="tiny muted">只记在这条记录里</div></span></button>` : ""}
          ${hits.map((p) => html`<button class="list-item" data-id="${p.id}"><span class="ico sm">${raw(icon("pin", 16))}</span><span class="grow">${p.name}<div class="tiny muted">${p.use_count ? `用过 ${p.use_count} 次` : ""}</div></span></button>`)}
          ${!hits.length && !t ? html`<div class="empty small">还没有常用地点，直接输入名称即可</div>` : ""}`);
      };
      form.addEventListener("places-ready", draw);
      q.addEventListener("input", draw);
      q.addEventListener("keydown", (e) => e.key === "Enter" && q.value.trim() && ctx.close({ id: null, name: q.value.trim() }));
      list.addEventListener("click", (e) => {
        const b = e.target.closest(".list-item");
        if (!b) return;
        if (b.dataset.new != null) ctx.close({ id: null, name: q.value.trim() });
        else ctx.close(st.prefill.places.find((p) => String(p.id) === b.dataset.id));
      });
      draw();
      setTimeout(() => q.focus(), 250);
    },
  });
  if (res && form.isConnected && state.user?.id === st.ownerId && !st.submitting) { setPlace(form, v, st, res); saveDraft(form, v, st); }
}

function locate(form, v, st) {
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (!form.isConnected || st.submitting) return;
      const { latitude: lat, longitude: lng } = pos.coords;
      st.coords = { lat, lng };
      let best = null;
      let bd = Infinity;
      for (const p of st.prefill.places || []) {
        if (p.lat == null) continue;
        const d = haversine(lat, lng, p.lat, p.lng);
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      if (best && bd < 300) {
        setPlace(form, v, st, best);
        saveDraft(form, v, st);
        toast(`已定位到「${best.name}」`);
      } else toast("附近 300 米内没有常用地点，已记下坐标");
    },
    () => toast("定位失败，请检查浏览器权限", { error: true }),
    { enableHighAccuracy: true, timeout: 8000 }
  );
}

function haversine(a1, o1, a2, o2) {
  const R = 6371000;
  const r = (x) => (x * Math.PI) / 180;
  const d = Math.sin(r(a2 - a1) / 2) ** 2 + Math.cos(r(a1)) * Math.cos(r(a2)) * Math.sin(r(o2 - o1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(d));
}

/* ---------- 默认值、编辑回填、草稿 ---------- */

function applyDefaults(form, v, st, kind, keep, preset) {
  if (keep?.odometer_km != null) setUser(form.odometer_km, keep.odometer_km);
  if (keep?.note) setUser(form.note, keep.note);
  if (kind === "fuel") selectChip(form, "[data-grade]", "fuel_grade", v.default_fuel_grade || "92");
  if (kind === "charge") selectChip(form, "[data-ctype]", "charge_type", v.default_charge_type || "home");
  if (kind === "snapshot") selectChip(form, "[data-snap]", "snapshot_tag", preset.snapshot_tag || "other");
  if (pref("place_default", "none") === "top" && st.prefill.places?.length && kind !== "snapshot") {
    setPlace(form, v, st, st.prefill.places[0]);
  }
  $$("[data-t]", form)[0]?.classList.add("on");
}

function fillRecord(form, v, st, r, finish) {
  form.occurred_at.value = r.occurred_at;
  if (r.odometer_km != null && !r.odometer_estimated) setUser(form.odometer_km, r.odometer_km);
  if (r.odometer_estimated) {
    form.odo_unknown.checked = true;
    form.odometer_km.disabled = true;
  }
  const est = new Set(r.estimated_fields || []);
  // 估算值按用户值载入（不会被重新推算清掉），只是显示成灰色斜体提示它是估算的
  const put = (name, val, estName) => {
    const inp = form[name];
    if (!inp || val == null) return;
    setUser(inp, val);
    if (estName && est.has(estName)) {
      inp.classList.add("auto");
      inp.closest("[data-liters]")?.querySelector("[data-lit]")?.classList.add("auto");
    }
  };
  if (r.kind === "fuel") {
    selectChip(form, "[data-grade]", "fuel_grade", r.fuel_grade || "92");
    put("fuel_liters", r.fuel_liters, "fuel_l");
    put("fuel_unit_price", r.fuel_unit_price, "fuel_unit_price");
    form.fuel_is_full.checked = !!r.fuel_is_full;
    put("fuel_level_before_pct", r.fuel_level_before_pct, "fuel_before_pct");
    put("fuel_level_after_pct", r.fuel_level_after_pct, "fuel_after_pct");
  }
  if (r.kind === "charge") {
    selectChip(form, "[data-ctype]", "charge_type", r.charge_type || "home");
    put("charge_kwh", r.charge_kwh, "charge_kwh");
    put("soc_after_pct", r.soc_after_pct, "soc_after");
    form.charge_to_limit.checked = !!r.charge_to_limit;
    put("charge_minutes", r.charge_minutes);
    if (r.energy_fee_cents != null) setUser(form.energy_fee, r.energy_fee_cents / 100);
    if (r.service_fee_cents != null) setUser(form.service_fee, r.service_fee_cents / 100);
    if (r.kind === "charge") put("fuel_level_before_pct", r.fuel_level_before_pct, "fuel_before_pct");
    if (finish) {
      const mins = Math.round((Date.now() - parseLocal(r.occurred_at).getTime()) / 60000);
      if (mins > 0 && mins < 3 * 24 * 60) setUser(form.charge_minutes, mins);
      $("details.more", form).open = true;
    }
  }
  put("soc_before_pct", r.soc_before_pct, "soc_before");
  if (r.kind === "snapshot") {
    selectChip(form, "[data-snap]", "snapshot_tag", r.snapshot_tag || "other");
    put("fuel_level_before_pct", r.fuel_level_before_pct, "fuel_before_pct");
  }
  if (r.amount_cents != null && form.amount) put("amount", r.amount_cents / 100, "paid_cents");
  if (r.extra_fee_cents != null && form.extra_fee) setUser(form.extra_fee, r.extra_fee_cents / 100);
  if (form.missed_before) form.missed_before.checked = !!r.missed_before;
    form.note.value = r.note || "";
  if (r.place_id || r.place_name) {
    const pl = st.prefill.places.find((p) => p.id === r.place_id) || { id: r.place_id, name: r.place_name };
    st.place = pl;
    setPlace(form, v, st, pl, { defaults: false });
  }
  st.lastEdited = ["fuel_liters", "charge_kwh", "fuel_unit_price", "charge_unit_price", "amount"].filter((n) => form[n]?.dataset.user);
}

const draftKey = (v, st) => `draft:${st.ownerId}:${v.id}:${st.kind}`;

function finishDraft(st, write) {
  clearTimeout(st.draftT);
  const pending = st.writeDraft;
  st.writeDraft = null;
  if (write) pending?.();
}

function saveDraft(form, v, st) {
  if (form.dataset.edit) return;
  clearTimeout(st.draftT);
  const key = draftKey(v, st);
  st.writeDraft = () => {
    if (state.user?.id !== st.ownerId) return;
    const vals = {};
    $$("input.input, textarea.input, select.input, input[type=hidden]", form).forEach((i) => {
      if (i.name && i.dataset.user && i.value !== "") vals[i.name] = i.value;
    });
    $$("input[type=checkbox]", form).forEach((i) => (vals["cb:" + i.name] = i.checked));
    vals.__ds = { ...form.dataset };
    vals.occurred_at = form.occurred_at.value;
    vals.__place = st.place;
    vals.__ts = Date.now();
    store.set(key, vals);
  };
  st.draftT = setTimeout(() => finishDraft(st, true), 400);
}

function restoreDraft(form, v, st, resetForm) {
  const d = store.get(draftKey(v, st));
  if (!d || Date.now() - d.__ts > 24 * 3600 * 1000) return;
  const keys = Object.keys(d).filter((k) => !k.startsWith("__") && !k.startsWith("cb:") && k !== "occurred_at");
  if (d.occurred_at) form.occurred_at.value = d.occurred_at;
  for (const k of keys) if (form[k] && !form[k].readOnly) setUser(form[k], d[k]);
  for (const k of Object.keys(d).filter((x) => x.startsWith("cb:"))) if (form[k.slice(3)]) form[k.slice(3)].checked = d[k];
  if (form.odo_unknown?.checked) form.odometer_km.disabled = true;
  for (const [k, val] of Object.entries(d.__ds || {})) {
    const sel = { fuel_grade: "[data-grade]", charge_type: "[data-ctype]", snapshot_tag: "[data-snap]" }[k];
    if (sel) selectChip(form, sel, k, val);
  }
  if (st.kind === "charge" && d.__ds?.chargeStage === "start") form.dataset.chargeStage = "start";
  if (d.__place) setPlace(form, v, st, d.__place, { defaults: false });
  st.dismissDraft = toast("已恢复上次没保存的内容", {
    action: { label: "清空", onClick: () => {
      if (!form.isConnected || st.submitting || state.user?.id !== st.ownerId) return;
      finishDraft(st, false); store.del(draftKey(v, st));
      st.coords = st.clientId = null;
      resetForm();
    } },
  });
}

/* ---------- 自动推算 ---------- */

function val(form, name) {
  const i = form[name];
  if (!i || i.disabled) return null;
  if (name === "amount" || name.endsWith("_fee")) return evalAmount(i.value);
  return toNum(i.value);
}
const isUser = (form, name) => !!form[name]?.dataset.user;

export function tariffAmount(place, kwh, startISO, minutes) {
  const tariff = place?.tou_tariff || [];
  if (!tariff.length || !kwh) return null;
  const start = parseLocal(startISO);
  if (!start || !Number.isFinite(start.getTime())) return null;
  const seconds = Number(startISO.split("T")[1]?.split(":")[2] || 0);
  start.setSeconds(seconds);
  const priceAt = (d) => {
    const m = d.getHours() * 60 + d.getMinutes();
    for (const t of tariff) {
      const [fh, fm] = t.from.split(":").map(Number);
      const [th, tm] = t.to.split(":").map(Number);
      const a = fh * 60 + fm;
      const b = th * 60 + tm;
      const inside = a <= b ? m >= a && m < b : m >= a || m < b;
      if (inside) return t.price;
    }
    return tariff[0].price;
  };
  if (!(minutes > 0)) return kwh * priceAt(start);
  if (!Number.isFinite(minutes) || minutes > 7 * 24 * 60) return null;
  const end = start.getTime() + minutes * 60000;
  let sum = 0;
  for (let at = start.getTime(); at < end;) {
    const next = Math.min(end, (Math.floor(at / 60000) + 1) * 60000);
    sum += priceAt(new Date(at)) * (next - at);
    at = next;
  }
  return (kwh * sum) / (end - start.getTime());
}

function recompute(form, v, st) {
  updateTimeLabel(form, fmtDate);
  const unknown = form.querySelector("[data-odo-unknown-hint]");
  if (unknown) unknown.hidden = !form.odo_unknown?.checked;
  const park = $("[data-park-help]",form);
  if (park) park.hidden = !["before_park","after_park"].includes(form.dataset.snapshot_tag);
  const kind = st.kind;
  const k = st.prefill?.k;
  const T = v.tank_capacity_l;
  // 1. 清掉之前自动填的值，按依赖重新算
  $$("input[data-auto]", form).forEach((i) => {
    i.value = "";
    clearAuto(i);
    syncLevel(i);
  });
  for (const n of Object.values(EST_NAME)) st.est.delete(n);
  for (const n of st.estSticky) st.est.add(n);
  const markEst = (name) => EST_NAME[name] && st.est.add(EST_NAME[name]);

  const q = kind === "fuel" ? "fuel_liters" : "charge_kwh";
  const p = kind === "fuel" ? "fuel_unit_price" : "charge_unit_price";
  const ttt = (userOnly) => {
    if (kind !== "fuel" || !form[q]) return;
    const has = (n) => val(form, n) != null && (!userOnly || isUser(form, n));
    const vq = val(form, q);
    const vp = val(form, p);
    const va = val(form, "amount");
    if (has(q) && has(p) && !has("amount") && !isUser(form, "amount")) {
      setAuto(form.amount, vq * vp, 2);
      markEst("amount");
    } else if (has(q) && has("amount") && !has(p) && !isUser(form, p) && vq > 0) {
      setAuto(form[p], va / vq, 2);
      markEst(p);
    } else if (has(p) && has("amount") && !has(q) && !isUser(form, q) && vp > 0) {
      setAuto(form[q], va / vp, 2);
      markEst(q);
    }
  };

  // 2. 优先用用户填的两项算第三项（加油机上的金额和单价最准）
  ttt(true);

  // 3. 依据车辆参数推算
  if (kind === "fuel" && T) {
    // 按升或格数输入时百分比多保留两位，换算回升数才不会有偏差
    const lvDigits = fuelUnit(v) === "pct" && v.fuel_gauge_mode !== "bars" ? 0 : 2;
    const full = form.fuel_is_full.checked;
    const before = val(form, "fuel_level_before_pct");
    const liters = val(form, "fuel_liters");
    if (full) {
      if (before != null && liters == null && !isUser(form, "fuel_liters")) {
        setAuto(form.fuel_liters, ((100 - before) / 100) * T, 1);
        markEst("fuel_liters");
      } else if (liters != null && before == null && !isUser(form, "fuel_level_before_pct") && form.fuel_level_before_pct) {
        setAuto(form.fuel_level_before_pct, Math.max(0, ((T - liters) / T) * 100), lvDigits);
        markEst("fuel_level_before_pct");
      }
    } else if (before != null && liters != null && form.fuel_level_after_pct && !isUser(form, "fuel_level_after_pct")) {
      setAuto(form.fuel_level_after_pct, Math.min(100, before + (liters / T) * 100), lvDigits);
      markEst("fuel_level_after_pct");
    }
  }
  if (kind === "fuel") $(".after-wrap", form)?.classList.toggle("hidden", form.fuel_is_full.checked);
  if (kind === "charge") {
    const swap = form.dataset.charge_type === "swap";
    const toLimit = form.charge_to_limit.checked;
    // 充到上限：结束 SOC 固定为上限值，不能手改
    const lockLimit = (on) => {
      form.soc_after_pct.readOnly = on;
      const rg = $(".lv-range", form.soc_after_pct.closest(".level-field"));
      if (rg) rg.disabled = on;
    };
    if (toLimit) {
      if (st.limitSocIsUser) {
        setUser(form.soc_after_pct, st.limitSoc);
      } else {
        delete form.soc_after_pct.dataset.user;
        setAuto(form.soc_after_pct, st.limitSoc ?? v.charge_limit_pct ?? 100, 0);
        markEst("soc_after_pct");
      }
    }
    lockLimit(toLimit);
    const s0 = val(form, "soc_before_pct");
    const s1 = val(form, "soc_after_pct");
    const per = swap ? (v.battery_usable_kwh ? v.battery_usable_kwh / 100 : null) : k;
    if (s0 != null && s1 == null && !toLimit && per && isUser(form, "charge_kwh")) {
      setAuto(form.soc_after_pct, Math.min(100, s0 + val(form, "charge_kwh") / per), 0);
      markEst("soc_after_pct");
    }
    // 峰谷电价只给参考金额，不替用户填
    const note = $(".tariff-note", form);
    const tariff = st.place?.tou_tariff?.length ? st.place : null;
    const kwh = val(form, "charge_kwh");
    const ref = tariff && kwh ? tariffAmount(tariff, kwh, form.occurred_at.value, val(form, "charge_minutes")) : null;
    note.classList.toggle("hidden", ref == null);
    if (ref != null) note.textContent = `按「${tariff.name}」的峰谷电价约 ${money(roundCents(ref))}`;
    // 电费 + 服务费
    const ef = val(form, "energy_fee");
    const sf = val(form, "service_fee");
    if ((ef != null || sf != null) && !isUser(form, "amount") && val(form, "amount") == null) setAuto(form.amount, (ef || 0) + (sf || 0), 2);
    // 单价只由金额和电量算出；缺金额或电量的旧记录保留原来的单价
    const amt = val(form, "amount");
    const price = amt != null && kwh > 0 ? +(amt / kwh).toFixed(3) : st.record?.charge_unit_price ?? null;
    form.charge_unit_price.value = price ?? "";
  }

  // 4. 再用自动值补齐三填二
  ttt(false);

  const preview = $("[data-paid-preview]", form);
  if (preview) {
    const paid = val(form, "amount"), extra = val(form, "extra_fee");
    const energy = val(form, "energy_fee"), service = val(form, "service_fee");
    const mismatch = paid != null && energy != null && service != null &&
      roundCents(energy) + roundCents(service) !== roundCents(paid);
    preview.hidden = !(extra > 0 || mismatch);
    preview.textContent = [
      extra > 0 ? (paid == null ? "实付未填，附加费 " + money(roundCents(extra)) :
        "含附加费共 " + money(roundCents(paid) + roundCents(extra), { digits: 2 })) : "",
      mismatch ? "电费与服务费之和不同于实付，以实付为准" : ""
    ].filter(Boolean).join(" · ");
  }

  // 5. 实付、优惠、里程增量、显示值
  updateOdoDelta(form, st);
  $$(".level-field", form).forEach((f) => {
    const i = $("input.input", f);
    let t = i.value !== "" ? `${num(+i.value, 0)}%` : "";
    if (t && f.dataset.tone === "fuel" && T) t += ` · ${num((+i.value / 100) * T, 1)}L`;
    $(".lv-val", f).textContent = t;
  });
}

function formNeighbors(st, time) {
  return st.near && st.near.at === time?.slice(0, 16) ? st.near : {};
}

export function bindFormHints(form, ctx, v, st, record, update) {
  const active = () => form.isConnected && state.user?.id === st.ownerId && !ctx.root.querySelector(".sheet.closing");
  visibleTiming("form-interactive", st.started, active);
  if (st.opened != null) {
    visibleTiming("add-to-form-interactive", st.opened, active);
    st.opened = null;
  }
  if (state.offlineOnly) return;
  let touched = false, placeTouched = false, minute, controller, optionsLoaded = false, retryAt = 0;
  st.stopHints = () => {
    controller?.abort();
    if (st.hintsLoading) minute = undefined;
    st.hintsLoading = false;
  };
  st.resumeHints = refresh;
  function refresh() {
    const at = form.occurred_at.value.slice(0, 16);
    if (st.accessLost || st.submitting || !active()) return;
    if (at === minute && (!retryAt || Date.now() < retryAt)) return;
    minute = at;
    retryAt = 0;
    st.hintsLoading = false;
    controller?.abort();
    const current = controller = new AbortController();
    st.near = null;
    const previous = $("[data-previous]", form);
    previous?.classList.add("hidden");
    update();
    if (!at || !form.occurred_at.validity.valid) return;
    const p = new URLSearchParams({vehicle_id: v.id, kind: st.kind, at, options: !optionsLoaded});
    if (record?.id) p.set("editing_id", record.id);
    st.hintsLoading = true;
    api("/api/records/form-context?" + p, {signal: current.signal,
      headers: {"X-Voltane-Account": String(st.ownerId)}}).then(d => {
      if (!active() || current.signal.aborted || d.at !== form.occurred_at.value.slice(0, 16)) return;
      st.hintsLoading = false;
      st.near = d;
      if (d.same && previous) {
        previous.querySelector("span").textContent = "上次：" + fmtDate(d.same.occurred_at) + " " + (d.same.place_name || "");
        previous.classList.remove("hidden");
      }
      if (!optionsLoaded && Array.isArray(d.places)) {
        optionsLoaded = true;
        st.prefill.k = d.k;
        const created = st.prefill.places.filter(p => !d.places.some(x => x.id === p.id));
        st.prefill.places = created.concat(d.places);
        const chips = $("[data-place-chips]", form);
        if (chips) {
          const other = chips.querySelector('[data-v="__other"]');
          other.insertAdjacentHTML("beforebegin", placeButtons(st.prefill.places, st.kind).map(String).join(""));
          if (st.place) {
            chips.querySelector(".chip.tmp")?.remove();
            setPlace(form, v, st, st.prefill.places.find(p => p.id === st.place.id) || st.place, { defaults: false });
          } else if (!record && !placeTouched && !st.dismissDraft &&
                     pref("place_default", "none") === "top" && st.prefill.places.length) {
            setPlace(form, v, st, st.prefill.places[0], { defaults: !touched });
          }
        }
        form.dispatchEvent(new Event("places-ready"));
        const notes = $("[data-notes]", form);
        if (notes && d.recent_notes?.length) {
          notes.innerHTML = String(html`${d.recent_notes.map(n => html`<button type="button" class="chip sm" data-v="${n}">${n}</button>`)}`);
          notes.classList.remove("hidden");
        }
      }
      update();
    }).catch(e => {
      if (!current.signal.aborted && active()) {
        st.hintsLoading = false;
        if (e.status === 404 && e.detail === "车辆不存在") {
          st.accessLost = true;
          ctx.foot.inert = true;
          form.querySelector(".form-error").textContent = NO_VEHICLE_ACCESS;
          form.querySelectorAll?.("[data-stage] button")?.forEach(b => { b.disabled = true; });
          ctx.body.querySelectorAll(".kind-seg button").forEach(b => { b.disabled = true; });
          forgetVehicle(v.id);
          return;
        }
        // A disconnected phone must not retry the same hint on every keystroke.
        // Changing the timestamp still requests its own baseline immediately.
        retryAt = Date.now() + 5000;
        if (e.status !== 0) toastError(e);
      }
    });
  }
  for (const event of ["input", "change", "click"]) form.addEventListener(event, e => {
    touched = true;
    if (e.target.closest?.("[data-place-chips], [data-geo], [data-save-place]")) placeTouched = true;
    refresh();
  });
  refresh();
}

function updateOdoDelta(form, st) {
  const el = $(".odo-delta", form);
  if (!el) return;
  const { prev, next, soc } = formNeighbors(st, form.occurred_at.value);
  const socInput = form.soc_before_pct;
  if (socInput) {
    const lvField = socInput.closest(".level-field");
    const lvHint = $(".lv-hint", lvField);
    socInput.placeholder = soc == null ? "–" : `${soc}`;
    socInput.title = soc == null ? "" : `上次记录后的电量 ${soc}%`;
    if (lvHint) lvHint.textContent = soc == null ? "" : `上次 ${soc}%`;
    const rg = $(".lv-range", lvField);
    if (rg && rg.classList.contains("unset") && socInput.value === "") {
      const ref = soc ?? 0;
      rg.value = ref;
      rg.style.setProperty("--p", ref + "%");
    }
  }
  const last = prev?.[1];
  const trip = form.trip_mode?.checked;
  const raw = toNum(form.odometer_km.value);
  form.odometer_km.placeholder = trip ? "输入本次行驶的公里数" : "输入仪表盘总里程";
  el.classList.remove("warn-c");
  if (form.odo_unknown?.checked) {
    el.textContent = "里程按前后记录推算";
    return;
  }
  if (trip && last == null) {
    el.textContent = "没有上次里程，请填仪表盘总里程";
    el.classList.add("warn-c");
    return;
  }
  if (raw == null || last == null) {
    el.textContent = last != null ? `上次 ${km(last)} km` : "";
    return;
  }
  const delta = trip ? raw : raw - last;
  const total = trip ? last + raw : raw;
  // 补录历史：和所选时间之前的那次读数比，超过之后的读数才标红
  if (next) {
    el.textContent = total > next[1] ? `比之后 ${fmtDate(next[0])} 的 ${km(next[1])} km 还大` : `比 ${fmtDate(prev[0])} ${delta >= 0 ? "+" : ""}${km(delta)} km`;
    if (delta < 0 || total > next[1]) el.classList.add("warn-c");
    return;
  }
  el.textContent = trip ? `总里程 ${km(total)}` : `本次 ${delta >= 0 ? "+" : ""}${km(delta)} km`;
  if (delta < 0 || delta > 2000) el.classList.add("warn-c");
}

/* ---------- 保存 ---------- */

export function recordStatusOnSave(kind, previousStatus, { startOnly = false, finish = false } = {}) {
  return kind === "charge" && (startOnly || (previousStatus === "in_progress" && !finish)) ? "in_progress" : "done";
}

function collect(form, v, st, { startOnly = false, finish = false } = {}) {
  const kind = st.kind;
  const trip = form.trip_mode?.checked;
  let odo = form.odo_unknown?.checked ? null : toNum(form.odometer_km.value);
  const prevOdo = formNeighbors(st, form.occurred_at.value).prev?.[1];
  if (odo != null && trip && prevOdo != null) odo = prevOdo + odo;
  const cents = (n) => {
    const x = val(form, n);
    return x == null ? null : roundCents(x);
  };
  const est = new Set(st.est);
  const amount = cents("amount");
  const b = {
    vehicle_id: v.id,
    kind,
    status: recordStatusOnSave(kind, st.record?.status, { startOnly, finish }),
    occurred_at: form.occurred_at.value || localISO(),
    odometer_km: odo,
    odometer_estimated: odo == null,
    source: st.record?.source || (parseLocal(form.occurred_at.value) < new Date(Date.now() - 7 * 86400000) ? "backfill" : "manual"),
    note: form.note.value.trim(),
    missed_before: !!form.missed_before?.checked,
    amount_cents: amount,
    extra_fee_cents: cents("extra_fee"),
    soc_before_pct: val(form, "soc_before_pct"),
    fuel_level_before_pct: val(form, "fuel_level_before_pct"),
    place_id: st.place?.id || null,
    place_name: st.place?.name || null,
    lat: st.coords?.lat ?? null,
    lng: st.coords?.lng ?? null,
  };
  if (kind === "fuel") {
    Object.assign(b, {
      fuel_grade: form.dataset.fuel_grade || null,
      fuel_liters: val(form, "fuel_liters"),
      fuel_unit_price: val(form, "fuel_unit_price"),
      fuel_is_full: form.fuel_is_full.checked,
      fuel_level_after_pct: form.fuel_is_full.checked ? null : val(form, "fuel_level_after_pct"),
    });
  }
  if (kind === "charge") {
    Object.assign(b, {
      charge_type: form.dataset.charge_type || "home",
      charge_kwh: startOnly ? null : val(form, "charge_kwh"),
      charge_unit_price: startOnly ? null : val(form, "charge_unit_price"),
      charge_to_limit: startOnly ? false : form.charge_to_limit.checked,
      soc_after_pct: startOnly ? null : val(form, "soc_after_pct"),
      charge_minutes: val(form, "charge_minutes"),
      energy_fee_cents: cents("energy_fee"),
      service_fee_cents: cents("service_fee"),
    });
    if (startOnly) {
      b.amount_cents = b.charge_minutes = b.energy_fee_cents = b.service_fee_cents = null;
      for (const name of ["paid_cents","charge_kwh","soc_after"]) est.delete(name);
    }
  }
  if (kind === "snapshot") b.snapshot_tag = form.dataset.snapshot_tag || "other";
  if (odo == null) est.add("odometer_km");
  else est.delete("odometer_km");
  b.estimated_fields = [...est];
  return b;
}

function validate(form, b, st) {
  if (!form.occurred_at.value) return ["occurred_at","请选择记录时间"];
  const start = b.status === "in_progress" && !st.record;
  for (const key of (start ? [] : ["amount", "energy_fee", "service_fee", "extra_fee"])) {
    const input = form.elements[key];
    if (input?.value.trim() && (val(form,key) == null || val(form,key) < 0)) return [key,"请填写非负金额或完整算式"];
  }
  if (form.trip_mode?.checked && !form.odo_unknown?.checked && !formNeighbors(st, form.occurred_at.value).prev)
    return ["odometer_km",st.hintsLoading ? "正在核对上次里程，或改填总里程" : "没有上次里程，请取消「本次行驶」后填总里程"];
  if (b.odometer_km == null && !form.odo_unknown?.checked) return ["odometer_km","填总里程，或选「里程不详」"];
  if (b.kind === "snapshot" && b.odometer_km == null && b.soc_before_pct == null && b.fuel_level_before_pct == null)
    return [form.soc_before_pct ? "soc_before_pct" : "odo_unknown","至少填一项：里程、电量或油量"];
  if (b.kind === "fuel" && b.status === "done" && b.fuel_liters == null && b.amount_cents == null)
    return ["fuel_liters","填加油量或实付金额"];
  for (const n of ["soc_before_pct","soc_after_pct","fuel_level_before_pct","fuel_level_after_pct"])
    if (b[n] != null && (b[n] < 0 || b[n] > 100)) return [n,"请填 0–100% 之间的读数"];
  return null;
}

// 同一抽屉的所有保存入口共用锁；确认前不可切类型或再次送出不同载荷。
function submitting(form, ctx, st, btn, on) {
  ctx.busy = on;
  if (!on && ctx.root.querySelector(".sheet.closing")) return;
  st.submitting = on;
  if (on) st.stopHints?.();
  else st.resumeHints?.();
  form.inert = on;
  ctx.foot.inert = on || !!st.accessLost;
  const tabs = $(".kind-seg", ctx.body);
  if (tabs) tabs.inert = on;
  setLoading(btn, on);
}

function draftReceipt(v, st) {
  finishDraft(st, true);
  const key = draftKey(v, st), snapshot = JSON.stringify(store.get(key));
  return () => {
    if (JSON.stringify(store.get(key)) === snapshot) store.del(key);
  };
}

/* Deliberately do not adopt a newer version number: comparing is not consent to overwrite. */
const COMPARE_FIELDS = {
  occurred_at:"时间", odometer_km:"里程 km", amount_cents:"实付（元）", fuel_liters:"加油量 L", fuel_unit_price:"油价 元/L",
  charge_kwh:"充电量 kWh", charge_unit_price:"电价 元/度", soc_before_pct:"开始电量 %", soc_after_pct:"结束电量 %",
  fuel_grade:"标号", fuel_is_full:"加满", fuel_level_before_pct:"开始油量 %", fuel_level_after_pct:"结束油量 %",
  charge_to_limit:"充到上限", charge_type:"充电方式", charge_minutes:"时长（分钟）", energy_fee_cents:"电费（元）",
  service_fee_cents:"服务费（元）", extra_fee_cents:"其他费用（元）", place_name:"地点", missed_before:"之前漏记",
  snapshot_tag:"快照类型", category:"费用类别", title:"名称", vendor:"商家", period_start:"保险起期", period_end:"保险止期",
  sub_items:"险种", status:"状态", note:"备注"
};
export function conflictRows(mine, latest) {
  const format = (k, x) => {
    if (x == null || x === "") return "未填";
    if (k === "occurred_at") return String(x).replace("T"," ").slice(0,16);
    if (k.endsWith("_cents")) return money(x, {digits:2});
    if (k === "sub_items") return x.map(it => it.name+" "+money(it.cents,{digits:2})).join("、") || "未填";
    if (k === "category") return EXPENSE_LABEL[x] || String(x);
    if (k === "charge_type") return CHARGE_LABEL[x] || String(x);
    if (k === "snapshot_tag") return SNAPSHOT_TAGS[x] || String(x);
    if (k === "status") return x === "in_progress" ? "充电中" : x === "done" ? "已完成" : String(x);
    return typeof x === "boolean" ? (x ? "是" : "否") : String(x);
  };
  return Object.entries(COMPARE_FIELDS).filter(([k]) => Object.hasOwn(mine,k)).map(([k,label]) =>
    ({label, mine:format(k,mine[k]), latest:format(k,latest[k])}));
}
async function showConflict(form, ctx, st, record, body, latest = null) {
  const active = () => form.isConnected && state.user?.id === st.ownerId;
  if (!active()) return;
  const endpoint = st.kind === "expense" ? "/api/expenses/" : "/api/records/";
  if (!latest) {
    try { latest = await api(endpoint + record.id,{headers:{"X-Voltane-Account":String(st.ownerId)}}); }
    catch { if (active()) showProblem(form,ctx,"记录已变更。本次输入仍保留，请联网后核对。"); return; }
  }
  if (!active() || latest.id !== record.id || latest.vehicle_id !== body.vehicle_id) return;
  form.querySelector(".conflict-panel")?.remove();
  const panel = document.createElement("section");
  panel.className = "conflict-panel stack";
  panel.tabIndex = -1;
  const rows = conflictRows(body, latest), diffs=rows.filter(x=>x.mine !== x.latest);
  panel.innerHTML = String(html`<strong>记录已被修改，本次输入仍保留。</strong>
    ${diffs.length ? html`<dl>${diffs.map(x=>html`<dt>${x.label}</dt><dd>我的：${x.mine}　·　最新：${x.latest}</dd>`)}</dl>` : html`<p class="small muted">所比较的字段没有差异。</p>`}
    <div class="row wrap"><button type="button" class="btn btn-sm" data-copy-mine>复制我的输入</button><button type="button" class="btn btn-sm" data-view-current>查看最新记录</button></div>`);
  form.prepend(panel);
  const text=rows.map(x=>x.label+"："+x.mine).join("\n");
  panel.querySelector("[data-copy-mine]").onclick = async () => {
    try { await navigator.clipboard.writeText(text); toast("已复制本次输入"); }
    catch { let a=panel.querySelector("textarea"); if(!a){a=document.createElement("textarea");a.readOnly=true;a.className="input";a.setAttribute("aria-label","我的输入，长按复制");panel.append(a);} a.value=text;a.focus();a.select(); }
  };
  panel.querySelector("[data-view-current]").onclick=async()=>{
    const { detailHtml }=await import("./records.js");
    if(!active())return;
    sheet({title:"最新记录（只读）",render(node){node.innerHTML=String(detailHtml({...latest,type:st.kind==="expense"?"expense":"record",can_edit:false},state.vehicles.find(v=>v.id===body.vehicle_id)));}});
  };
  // The submission lock is released in finally; only then may the comparison take focus.
  requestAnimationFrame(() => { if (active() && panel.isConnected) panel.focus({preventScroll:true}); });
  panel.scrollIntoView({block:"start"});
}

async function save(form, ctx, v, st, { record, again = false, startOnly = false, finish = false, btn }) {
  if (st.submitting) return;
  const errEl = $(".form-error", form);
  if (state.user?.id !== st.ownerId) { errEl.textContent = "账号已切换，未提交"; return; }
  if (st.accessLost || (state.offlineOnly && !offlineCanEdit(v.id))) { errEl.textContent = NO_VEHICLE_ACCESS; return; }
  const body = collect(form, v, st, { startOnly, finish });
  const err = validate(form, body, st);
  clearProblem(form,ctx);
  errEl.textContent = "";
  if (err) return showProblem(form,ctx,err[1],form.elements[err[0]]);
  if (!record) body.client_id = (st.clientId ??= uuid());
  else body.version = record.version;
  submitting(form, ctx, st, btn, true);
  const clearDraft = record ? () => {} : draftReceipt(v, st);
  try {
    if (st.queuedItem) { await saveQueued(st, body); ctx.close(true); return; }
    const send = data => submitEntry("/api/records", data, st.ownerId, KIND_TITLE[data.kind], record?.id);
    let outcome;
    try { outcome = await send(body); }
    catch (e) {
      if (!record && e.status === 409 && e.detail?.code === "duplicate") {
        const go = await confirmDialog({ title: "可能重复", message: esc(e.detail.message) + "<br>仍然保存吗？", ok: "仍然保存" });
        if (!go || !form.isConnected) return;
        outcome = await send({ ...body, force: true });
      } else if (e.status === 409 && e.detail?.code === "conflict") {
        await showConflict(form,ctx,st,record,body,e.detail.record);
        emit("data-changed");
        return;
      } else throw e;
    }
    if (state.user?.id !== st.ownerId) return;
    clearDraft();
    if (outcome.local) { finishLocalSave(ctx, st.kind, v, again, outcome.message, outcome.unconfirmed); return; }
    const res = outcome.result;
    maybeSuggestPlace(v, body);
    afterSave(res, record);
    if (again && ctx.root.isConnected && !ctx.root.querySelector(".sheet.closing")) {
      ctx.close(true);
      setTimeout(() => openRecordForm({ kind: st.kind, vehicle: v }), 220);
    } else ctx.close(true);
  } catch (e) {
    showProblem(form,ctx,e.message);
  } finally {
    submitting(form, ctx, st, btn, false);
  }
}

function finishLocalSave(ctx, kind, vehicle, again, message, unconfirmed) {
  const reopen = again && ctx.root.isConnected && !ctx.root.querySelector(".sheet.closing");
  toast(message || unconfirmed ? "本机已保留 · 入账待核对" : "已存本机 · 待同步", { sub: message || "" });
  ctx.close(true);
  if (reopen) setTimeout(() => openRecordForm({ kind, vehicle }), 220);
}

async function saveQueued(st, body) {
  delete body.version;
  await changePending(st.ownerId, st.queuedItem, old => ({ ...old, edited: true, duplicate: false,
    existing_id: null, error: null, body: { ...body, client_id: old.body.client_id } }));
  toast("待同步记录已更新", { sub: state.offlineOnly ? "仅保存在本机" : "正在核对并同步" });
  if (!state.offlineOnly) flush().catch(toastError);
}

function maybeSuggestPlace(v, body) {
  if (body.place_id || !body.place_name) return;
  const counts = store.get("place-names", {});
  const key = `${v.id}:${body.place_name}`;
  counts[key] = (counts[key] || 0) + 1;
  store.set("place-names", counts);
  const skip = store.get("place-skip", []);
  if (counts[key] === 2 && !skip.includes(key)) {
    setTimeout(() => toast(`要把「${body.place_name}」存成常用地点吗？`, {
      actions: [
        { label: "不再提示", onClick: () => store.set("place-skip", [...skip, key]) },
        { label: "保存", onClick: async () => {
          const kind = body.kind === "fuel" ? "gas_station" : body.kind === "charge" ? (body.charge_type === "home" ? "home_charger" : "charge_station") : "other";
          await api("/api/places", { method: "POST", body: { vehicle_id: v.id, shared: true, name: body.place_name, kind,
            default_charge_type: body.charge_type || null, default_fuel_grade: body.fuel_grade || null,
            last_unit_price: body.fuel_unit_price ?? body.charge_unit_price ?? null } });
          toast("已存为常用地点");
        } },
      ],
    }), 3500);
  }
}

function afterSave(res, record) {
  emit("data-changed");
  const r = res.record;
  for (const w of res.warnings || []) toast(w, { error: true, ms: 4500 });
  if (r.status === "in_progress") {
    toast(record ? "充电信息已更新，仍在充电中" : "已记下开始充电", { sub: "拔枪后在首页「充电中」卡片里补结束" });
    return;
  }
  const all = res.segments || [];
  const segs = all.filter((s) => s.kind === "drive");
  const seg = segs.find((s) => s.energy === "combined") || segs.find((s) => s.energy === "fuel") || segs.find((s) => s.energy === "elec");
  const actions = [];
  if (!record) {
    actions.push({ label: "撤销", onClick: async () => {
      await api(`/api/records/${r.id}`, { method: "DELETE" });
      emit("data-changed");
      toast("已撤销");
    } });
  }
  // 只在这段里程基本没动时提示（不足 1km 的段已自动算静置）
  const elec = all.find((s) => s.energy === "elec" && s.kind === "short" && s.distance < 5);
  if (elec) {
    actions.push({ label: "标记静置", onClick: async () => {
      await api("/api/segments", { method: "PATCH", body: { vehicle_id: r.vehicle_id, end_record_id: r.id, start_record_id: elec.start_id, energy: "elec", tag: "idle" } });
      emit("data-changed");
      toast("已把这段标记为静置", { sub: "行驶的几公里按平时电耗估算，其余算静置损耗" });
    } });
  }
  if (!seg) {
    const finished = record?.status === "in_progress" && r.status === "done";
    toast(finished ? "充电已结束" : record ? "已保存" : "已记录", { sub: finished && r.charge_kwh ? `本次 ${num(r.charge_kwh)} kWh · ${money(r.amount_cents)}` :
      res.changed_segments ? "相关能耗分段已重新计算" : "", actions });
    return;
  }
  let text;
  if (seg.energy === "combined") text = `本段 ${num(seg.per100)} L + ${num(seg.elec_per100)} kWh / 100km`;
  else if (seg.energy === "fuel") text = `本段油耗 ${num(seg.per100)} L/100km`;
  else text = `本段电耗 ${num(seg.per100)} kWh/100km`;
  let sub = `${km(seg.distance)} km`;
  if (seg.prev_per100) {
    const ch = (seg.per100 - seg.prev_per100) / seg.prev_per100;
    sub += ` · 比上段${Math.abs(ch) < 0.005 ? "持平" : (ch > 0 ? " ↑" : " ↓") + Math.abs(ch * 100).toFixed(0) + "%"}`;
  }
  if (seg.quality !== "A") sub += " · 估算";
  toast(text, { sub, actions });
}

/* ---------- 费用表单 ---------- */

const INSURANCE_ITEMS = ["交强险", "商业险", "驾意险", "车船税"];

function bindExpenseDraft(form, v, st, getCategory, setCategory) {
  const key = draftKey(v, st);
  const fields = ["amount", "occurred_at", "odometer_km", "period_start", "period_end", "vendor", "title", "note"];
  const ins = $$("[data-ins]", form);
  const draft = store.get(key);
  if (draft?.values && Date.now() - draft.time < 24 * 3600 * 1000) {
    for (const name of fields) if (typeof draft.values[name] === "string") form.elements[name].value = draft.values[name];
    if (Object.hasOwn(EXPENSE_LABEL, draft.category)) setCategory(draft.category);
    for (const field of ins) field.value = draft.ins?.[field.dataset.ins] || "";
    form.amount.dataset.user = draft.manualAmount || "";
    st.dismissDraft = toast("已恢复上次未保存的费用");
  }
  const save = () => {
    if (state.user?.id !== st.ownerId) return;
    store.set(key, { time: Date.now(), category: getCategory(), manualAmount: form.amount.dataset.user,
      values: Object.fromEntries(fields.map(name => [name, form.elements[name].value])),
      ins: Object.fromEntries(ins.map(f => [f.dataset.ins, f.value])) });
  };
  form.addEventListener("input", save);
  form.addEventListener("change", save);
  form.addEventListener("click", e => { if (e.target.closest("[data-cat], [data-t]")) save(); });
}

function renderExpense(form, ctx, v, st, { record, time, keep, preset }) {
  const cat = record?.category || preset.category || "maintenance";
  const frequent = ["maintenance","parking","toll"];
  form.innerHTML = String(html`
    <section class="entry-group">
      <h3>费用信息</h3>
      <div class="field"><label>实付金额</label><div class="input-wrap"><input class="input num big-input" name="amount" inputmode="decimal" placeholder="0.00"><span class="unit">元</span></div></div>
      <div class="field"><label>费用类别</label><div class="rec-filterbar cat-grid-quick">
        ${frequent.map(k=>html`<button type="button" class="chip sm" data-cat="${k}">${EXPENSE_LABEL[k]}</button>`)}
        <select aria-label="其他费用类别" class="chip sm" data-extra-cat><option value="">更多类别…</option>${Object.entries(EXPENSE_LABEL).filter(([k])=>!frequent.includes(k)).map(([k,l])=>html`<option value="${k}">${l}</option>`)}</select>
      </div></div>
      <div class="ins-block stack hidden">
        <details class="audit-fold" data-split-insurance><summary>按险种拆分</summary>
          <div class="ins-items">${INSURANCE_ITEMS.map((n) => html`<div class="input-wrap"><span class="ins-name">${n}</span><input class="input num" data-ins="${n}" inputmode="decimal" placeholder="–"><span class="unit">元</span></div>`)}</div></details>
        <div class="grid-2"><div class="field"><label>保险起期</label><input class="input" type="date" name="period_start"></div>
          <div class="field"><label>保险止期（选填）</label><input class="input" type="date" name="period_end"></div></div>
        <span class="hint tiny muted">填止期才更新到期提醒。</span>
      </div>
      ${timeField(time)}
    </section>
    <section class="entry-group">
      <details class="more" data-exp-more><summary>${raw(icon("down", 16))}更多信息</summary><div class="stack">${amountModeButton()}
      ${numField("odometer_km", "里程（可选）", "km", { mode: "numeric", ph: "输入仪表盘总里程" })}
      <div class="grid-2"><div class="field"><label>名称（可选）</label><input class="input" name="title" maxlength="64" placeholder="如：小保养"></div>
        <div class="field"><label>商家（可选）</label><input class="input" name="vendor" maxlength="64" placeholder="如：4S 店"></div></div>
      <div class="field"><label>备注</label><textarea class="input" name="note" rows="2" maxlength="500" placeholder="可不填"></textarea></div></div></details>
    </section>
    <div class="form-error" role="alert"></div>`);
  labelFields(form);
  wireAmountMode(form);
  $("[data-time-chips]", form)?.addEventListener("click", (e) => {
    const c = e.target.closest("[data-t]");
    if (!c) return;
    const d = new Date();
    if (c.dataset.t === "h1") d.setHours(d.getHours() - 1);
    if (c.dataset.t === "morning") d.setHours(8, 0);
    if (c.dataset.t === "yesterday") d.setDate(d.getDate() - 1);
    form.occurred_at.value = localISO(d);
    $$("[data-t]", form).forEach((x) => x.classList.toggle("on", x === c));
    updatePlaceholder();
  });
  let category = cat;
  const insBlock = $(".ins-block", form);
  const updatePlaceholder = () => {
    updateTimeLabel(form,fmtDate);
    const last = formNeighbors(st, form.occurred_at.value).prev?.[1];
    form.odometer_km.placeholder = last == null ? "输入仪表盘总里程" : "上次 " + km(last) + " km";
  };
  form.occurred_at.addEventListener("input", updatePlaceholder);
  form.occurred_at.addEventListener("change", updatePlaceholder);
  const syncInsuranceAmount = () => {
    if (form.amount.dataset.user) return;
    const entered = category === "insurance" ? $$("[data-ins]", form).map(i => i.value.trim()).filter(s => s !== "") : [];
    const values = entered.map(toNum);
    const complete = values.length > 0 && values.every(v => v != null && v >= 0);
    form.amount.value = complete ? (values.reduce((a, n) => a + roundCents(n), 0) / 100).toFixed(2) : "";
    form.amount.classList.toggle("auto", complete);
  };
  const syncCat = () => {
    const sel=$("[data-extra-cat]",form);
    sel.value = frequent.includes(category) ? "" : category;
    sel.classList.toggle("on",!!sel.value);
    $$("[data-cat]",form).forEach(b=>{const on=b.dataset.cat===category; b.classList.toggle("on",on); b.setAttribute("aria-pressed",String(on));});
    insBlock.classList.toggle("hidden", category !== "insurance");
    syncInsuranceAmount();
  };
  $("[data-extra-cat]",form).addEventListener("change",e=>{if(e.target.value) category=e.target.value; syncCat();});
  $(".cat-grid-quick", form).addEventListener("click", (e) => {
    const b = e.target.closest("[data-cat]");
    if (!b) return;
    category = b.dataset.cat;
    syncCat();
  });
  form.addEventListener("input", (e) => {
    if (e.target.dataset.ins != null) {
      syncInsuranceAmount();
    } else if (e.target.name === "amount") {
      form.amount.dataset.user = form.amount.value ? "1" : "";
      form.amount.classList.remove("auto");
    }
  });
  if (record) {
    form.amount.value = record.amount_cents / 100;
    form.amount.dataset.user = "1";
    form.occurred_at.value = record.occurred_at;
    if (record.odometer_km != null) form.odometer_km.value = record.odometer_km;
    form.title.value = record.title || "";
    form.vendor.value = record.vendor || "";
    form.note.value = record.note || "";
    if (record.period_start) form.period_start.value = record.period_start;
    if (record.period_end) form.period_end.value = record.period_end;
    for (const it of record.sub_items || []) {
      const i = $$("[data-ins]", form).find(el => el.dataset.ins === it.name);
      if (i) i.value = it.cents / 100;
    }
  } else {
    if (keep?.odometer_km != null) form.odometer_km.value = keep.odometer_km;
    if (keep?.note) form.note.value = keep.note;
    if (preset.title) form.title.value = preset.title;
  }
  if (!record) bindExpenseDraft(form, v, st, () => category, value => {
    category = value;
    syncCat();
  });
  syncCat();
  $("[data-exp-more]",form).open = window.matchMedia("(min-width: 960px)").matches || [form.vendor,form.title,form.note,form.odometer_km].some(i=>!!i?.value);
  $("[data-split-insurance]",form).open = $$("[data-ins]",form).some(i=>!!i.value);
  updatePlaceholder();
  ctx.setFoot(String(html`${!record ? html`<button type="button" class="btn btn-ghost" data-again>${state.offlineOnly ? "存到本机并再记" : "保存并再记"}</button>` : ""}
    <button type="button" class="btn btn-primary grow" data-save>${raw(icon("check", 18))}${state.offlineOnly ? "保存到本机" : st.queuedItem ? "保存并重试" : "保存"}</button>`));
  const submitExpense = async (again, btn) => {
    if (st.submitting) return;
    clearProblem(form,ctx);
    const err = $(".form-error", form);
    if (state.user?.id !== st.ownerId) { err.textContent = "账号已切换，未提交"; return; }
    if (st.accessLost || (state.offlineOnly && !offlineCanEdit(v.id))) { err.textContent = NO_VEHICLE_ACCESS; return; }
    if (!form.occurred_at.value) return showProblem(form,ctx,"请选择记录时间",form.occurred_at);
    if (category === "insurance" && form.period_start.value && form.period_end.value && form.period_end.value < form.period_start.value) {
      return showProblem(form,ctx,"止期不能早于起期",form.period_end);
    }
    if (category === "insurance" && $$("[data-ins]", form).some(i => i.value.trim() !== "" && (toNum(i.value) == null || toNum(i.value) < 0))) {
      return showProblem(form,ctx,"请填非负金额",$$("[data-ins]",form).find(i=>i.value.trim() && (toNum(i.value)==null || toNum(i.value)<0)));
    }
    const amt = evalAmount(form.amount.value);
    if (amt == null || amt < 0) {
      return showProblem(form,ctx,"请填写有效金额",form.amount);
    }
    const body = {
      vehicle_id: v.id,
      category,
      title: form.title.value.trim(),
      occurred_at: form.occurred_at.value || localISO(),
      odometer_km: toNum(form.odometer_km.value),
      amount_cents: roundCents(amt),
      vendor: form.vendor.value.trim(),
      note: form.note.value.trim(),
      period_start: category === "insurance" ? form.period_start.value || null : null,
      period_end: category === "insurance" ? form.period_end.value || null : null,
      sub_items: category === "insurance" ? $$("[data-ins]", form).filter((i) => i.value.trim() !== "").map((i) => ({ name: i.dataset.ins, cents: roundCents(toNum(i.value)) })) : [],
    };
    if (record) body.version = record.version;
    else body.client_id = (st.clientId ??= uuid());
    submitting(form, ctx, st, btn, true);
    const clearDraft = record ? () => {} : draftReceipt(v, st);
    try {
      if (st.queuedItem) { await saveQueued(st, body); ctx.close(true); return; }
      const outcome = await submitEntry("/api/expenses", body, st.ownerId, "费用", record?.id);
      if (state.user?.id !== st.ownerId) return;
      clearDraft();
      if (outcome.local) { finishLocalSave(ctx, "expense", v, again, outcome.message, outcome.unconfirmed); return; }
      const res = outcome.result;
      if (again && ctx.root.isConnected && !ctx.root.querySelector(".sheet.closing")) {
        ctx.close(true);
        setTimeout(() => openRecordForm({ kind: "expense", vehicle: v }), 220);
      } else ctx.close(true);
      emit("data-changed");
      if (res.insurance_reminder) toast(`已更新「保险到期」提醒：${res.insurance_reminder.due_date}`);
      else toast(record ? "已保存" : `已记录 ${EXPENSE_LABEL[category]} ${money(body.amount_cents)}`);
      for (const s of res.suggest_complete || []) {
        const ok = await confirmDialog({ title: "顺手完成提醒？", message: `要把「${esc(s.title)}」标记为已完成，并按本次日期和里程顺延吗？`, ok: "完成并顺延" });
        if (ok) {
          try {
            await api(`/api/reminders/${s.id}/complete`, { method: "POST", headers: { "X-Voltane-Account": String(st.ownerId) }, body: { done_at: body.occurred_at.slice(0, 10), odometer_km: body.odometer_km } });
            toast(`「${s.title}」已顺延`);
            emit("data-changed");
          } catch (e) { toast("费用已保存，提醒顺延未确认", { error: true, sub: e.message }); }
        }
      }
    } catch (ex) {
      if (record?.id && ex.status===409 && ex.detail?.code !== "account_changed") await showConflict(form,ctx,st,record,body);
      else showProblem(form,ctx,ex.message);
    } finally {
      submitting(form, ctx, st, btn, false);
    }
  };
  $("[data-save]", ctx.foot).onclick = (e) => submitExpense(false, e.currentTarget);
  $("[data-again]", ctx.foot)?.addEventListener("click", (e) => submitExpense(true, e.currentTarget));
  return updatePlaceholder;
}

export { durationText, todayISO };
