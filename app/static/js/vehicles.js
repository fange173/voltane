/* vehicles.js — 新车向导、车辆详情（数据体检、成员与邀请、历史汇总、参数、动态） */
import { icon } from "./icons.js";
import { navigate } from "./router.js";
import { labelFields } from "./form-feedback.js";
import { listen, refreshChrome, resetView, setNav, setTitle, view, vehicleDot } from "./shell.js";
import {
  CHARGE_LABEL,
  ENERGY_LABEL,
  FUEL_GRADES,
  ROLE_LABEL,
  canEdit,
  currentVehicle,
  emit,
  gradeLabel,
  loadVehicles,
  setVehicle,
  state,
} from "./state.js";
import { avatar, bindChips, bindSegmented, confirmDialog, emptyState, promptDialog, setLoading, sheet, skeleton, switchRow, toast, toastError } from "./ui.js";
import { $, $$, ago, api, esc, fixed, fmtDate, html, km, money, num, parseUTC, raw, store, toNum, todayISO, yuanToCents } from "./util.js";

const COLORS = ["#4F46E5", "#0EA5E9", "#10B981", "#F59E0B", "#EF4444", "#8B5CF6", "#EC4899", "#111827", "#64748B"];
const TYPE_DESC = {
  phev: "既加油又充电，如比亚迪 DM-i",
  erev: "增程，如理想、问界",
  bev: "只充电",
  hev: "不插电的油混，如丰田双擎",
  ice: "只加油",
};
const hasFuel = (t) => ["ice", "hev", "phev", "erev"].includes(t);
const hasElec = (t) => ["phev", "erev", "bev"].includes(t);

/* ---------- 新车向导 ---------- */

export function wizardPage() {
  resetView();
  setNav("vehicle");
  setTitle("添加车辆");
  const el = view();
  const owner = state.user;
  const draftKey = owner ? "wizard:v1:" + owner.id + ":" + owner.username : null;
  const initial = {
    step: 1,
    v: { name: "", plate: "", brand: "", model: "", energy_type: "phev", color: COLORS[0], tank_capacity_l: null, battery_usable_kwh: null,
      charge_limit_pct: 100, default_fuel_grade: "92", default_charge_type: "home", fuel_gauge_mode: "pct", fuel_gauge_bars: null,
      factory_fuel_l: 5, record_style: "detailed", delivery_date: null },
    start: { mode: "existing" },
    summary: {},
    reminders: {},
  };
  let st = structuredClone(initial);
  const saved = draftKey && store.get(draftKey);
  const resume = saved && saved.owner === owner?.id && saved.username === owner?.username &&
    Date.now()-saved.at >= 0 && Date.now()-saved.at < 86400000 &&
    Number.isInteger(saved.state?.step) && saved.state.step >= 1 && saved.state.step <= 4 &&
    typeof saved.state.v?.name === "string" && Object.hasOwn(TYPE_DESC,saved.state.v.energy_type) &&
    ["existing","new","skip"].includes(saved.state.start?.mode) &&
    saved.state.summary && typeof saved.state.summary==="object" && saved.state.reminders && typeof saved.state.reminders==="object";
  if (saved && !resume) store.del(draftKey);
  let started = false, committed = false;
  const persist = snapshot => {
    if (draftKey && started && !committed && state.user === owner)
      store.set(draftKey, {owner:owner.id, username:owner.username, at:Date.now(), state:snapshot});
  };
  const steps = ["基本信息", "能源参数", "怎么开始记", "提醒"];
  const draw = () => {
    const s = st.step;
    el.innerHTML = String(html`<div class="wizard">
      <div class="wiz-steps">${steps.map((t, i) => html`<div class="wiz-step ${i + 1 === s ? "on" : i + 1 < s ? "done" : ""}"><span>${i + 1 < s ? raw(icon("check", 14)) : i + 1}</span>${t}</div>`)}</div>
      <div class="card wiz-card"><form class="stack" id="wiz" novalidate>${[step1, step2, step3, step4][s - 1](st)}</form>
        <div class="form-error" id="wiz-err"></div></div>
      <div class="wiz-foot">${s > 1 ? html`<button class="btn" id="wiz-back">${raw(icon("left", 18))}上一步</button>` : html`<a class="btn btn-ghost" data-link href="/">取消</a>`}
        <span class="grow"></span>
        ${s > 1 && s < 4 ? html`<button class="btn btn-ghost" id="wiz-skip">跳过</button>` : ""}
        <button class="btn btn-primary" id="wiz-next">${s < 4 ? "下一步" : "完成"}${raw(icon(s < 4 ? "right" : "check", 18))}</button></div></div>`);
    const f = $("#wiz");
    labelFields(f);
    f.onsubmit = e => { e.preventDefault(); $("#wiz-next",el)?.click(); };
    wireStep(f, st, () => { started = true; persist(st); draw(); });
    const saveInputs = () => {
      if (!f.isConnected || committed) return;
      started = true;
      const snapshot = structuredClone(st);
      read(f, snapshot);
      persist(snapshot);
    };
    for (const ev of ["input","change","click"]) f.addEventListener(ev, saveInputs);
    if (started) persist(st);
    $("#wiz-back")?.addEventListener("click", () => {
      read(f, st);
      st.step--;
      draw();
    });
    $("#wiz-skip")?.addEventListener("click", () => {
      if (st.step === 3) st.start.mode = "skip";
      if (st.step === 2) {
        for (const name of ["tank_capacity_l", "battery_usable_kwh", "charge_limit_pct", "default_charge_type",
          "default_fuel_grade", "fuel_gauge_mode", "fuel_gauge_bars", "record_style"]) st.v[name] = initial.v[name];
      }
      started = true;
      st.step++;
      draw();
    });
    $("#wiz-next").addEventListener("click", async (e) => {
      read(f, st);
      started = true;
      persist(st);
      const err = validateStep(st);
      $("#wiz-err").textContent = err;
      if (err) return;
      if (st.step < 4) {
        st.step++;
        draw();
        return;
      }
      if (committed) return;
      const button = e.currentTarget;
      setLoading(button, true);
      try {
        const res = await api("/api/vehicles", { method: "POST", body: buildPayload(st), headers:{"X-Voltane-Account":String(owner.id)} });
        committed = true;
        if (draftKey) store.del(draftKey);
        if (state.user !== owner || !f.isConnected) return;
        await loadVehicles();
        setVehicle(res.id);
        refreshChrome();
        toast(`已添加「${res.name}」`);
        navigate("/");
      } catch (ex) {
        if (f.isConnected) $("#wiz-err",el).textContent = committed ? "车辆已添加，请刷新查看。" : ex.message;
      } finally {
        if (!committed) setLoading(button,false);
      }
    });
  };
  if (resume) {
    el.innerHTML = String(html`<section class="card stack"><h2>继续添加车辆？</h2><p class="small muted">${saved.state.v.name || "未命名车辆"} · 第 ${saved.state.step} 步：${steps[saved.state.step-1]}</p>
      <button class="btn btn-primary" data-resume>继续填写</button><button class="btn btn-ghost" data-discard>丢弃草稿，重新开始</button></section>`);
    $("[data-resume]",el).onclick=()=>{st=saved.state;started=true;draw();};
    $("[data-discard]",el).onclick=async()=>{
      if(!await confirmDialog({title:"丢弃这份建车草稿？",ok:"丢弃",danger:true}) || state.user!==owner || location.pathname!=="/vehicles/new") return;
      store.del(draftKey);st=structuredClone(initial);started=false;draw();
    };
  } else draw();
}

function step1(st) {
  const v = st.v;
  return html`
    <div class="field"><label>车名</label><input class="input" name="name" value="${v.name}" maxlength="32" placeholder="如：秦PLUS、家里的车"></div>
    <details class="audit-fold" ${v.plate || v.model ? "open" : ""}><summary>车牌与型号（可选）</summary><div class="grid-2"><div class="field"><label>车牌（可选）</label><input class="input" name="plate" value="${v.plate}" maxlength="16" placeholder="京A·12345"></div>
      <div class="field"><label>品牌型号（可选）</label><input class="input" name="model" value="${v.model}" maxlength="32" placeholder="比亚迪 秦PLUS DM-i"></div></div></details>
    <div class="field"><label>车型</label><div class="type-grid">${["phev", "erev", "bev", "hev", "ice"].map((t) => html`<button type="button" class="type-tile ${v.energy_type === t ? "on" : ""}" data-type="${t}" aria-pressed="${v.energy_type === t}">
      <span class="type-ico">${raw(icon(t === "bev" ? "bolt" : t === "ice" || t === "hev" ? "fuel" : "car", 22))}</span><b>${ENERGY_LABEL[t]}</b><small>${TYPE_DESC[t]}</small></button>`)}</div></div>
    <div class="field"><label>颜色</label><div class="swatches">${COLORS.map((c) => html`<button type="button" class="swatch ${v.color === c ? "on" : ""}" data-color="${c}" style="background:${c}" aria-label="${c}"></button>`)}</div></div>`;
}

function step2(st) {
  const v = st.v;
  const t = v.energy_type;
  return html`
    ${hasFuel(t) ? html`<div class="field"><label>油箱容积</label><div class="input-wrap"><input class="input num" name="tank_capacity_l" inputmode="decimal" value="${v.tank_capacity_l ?? ""}" placeholder="如 48"><span class="unit">L</span></div>
      <span class="hint">用于「加满自动算油量」和油表读数换算，可查官方参数</span></div>` : ""}
    ${hasElec(t) ? html`<div class="field"><label>电池可用容量</label><div class="input-wrap"><input class="input num" name="battery_usable_kwh" inputmode="decimal" value="${v.battery_usable_kwh ?? ""}" placeholder="如 18.3"><span class="unit">kWh</span></div>
      <span class="hint">填电池侧可用容量，不是充电桩的满充度数。不确定可留空；记录桩侧度数与起止电量后，可自动校准电量换算系数。</span></div>
      <div class="field"><label>平时充电上限</label><div class="input-wrap"><input class="input num" name="charge_limit_pct" inputmode="numeric" value="${v.charge_limit_pct}"><span class="unit">%</span></div></div>
      <div class="field"><label>常用充电方式</label><div class="chips" data-ctype>${Object.entries(CHARGE_LABEL).map(([k, l]) => html`<button type="button" class="chip sm ${v.default_charge_type === k ? "on" : ""}" data-v="${k}">${l}</button>`)}</div></div>` : ""}
    ${hasFuel(t) ? html`<div class="field"><label>默认标号</label><div class="chips" data-grade>${FUEL_GRADES.map((g) => html`<button type="button" class="chip sm ${v.default_fuel_grade === g ? "on" : ""}" data-v="${g}">${gradeLabel(g)}</button>`)}</div></div>
      <div class="field"><label>油表显示方式</label><div class="segmented" data-gauge>${[["pct", "百分比"], ["bars", "格数"], ["liters", "升"]].map(([k, l]) => html`<button type="button" data-v="${k}" class="${v.fuel_gauge_mode === k ? "on" : ""}">${l}</button>`)}</div></div>
      <span class="hint" style="margin-top:-8px">按「升」或「格数」输入需要填油箱容积，否则会退回按百分比</span>
      <div class="field ${v.fuel_gauge_mode === "bars" ? "" : "hidden"}" data-bars-f><label>油表总格数</label><div class="input-wrap"><input class="input num" name="fuel_gauge_bars" inputmode="numeric" value="${v.fuel_gauge_bars ?? 8}"><span class="unit">格</span></div></div>` : ""}
    <div class="field"><label>记录习惯</label><div class="segmented" data-style>${[["detailed", "精细"], ["simple", "简单"]].map(([k, l]) => html`<button type="button" data-v="${k}" class="${v.record_style === k ? "on" : ""}">${l}</button>`)}</div>
      <span class="hint">精细：电量、油量放在表单显眼位置，能耗更准；简单：收进「更多」里</span></div>`;
}

/** 油量输入按车辆的油表显示方式：百分比 / 格数 / 升，提交时统一换算成百分比。 */
function fuelUnit(v) {
  if (v.fuel_gauge_mode === "liters" && v.tank_capacity_l) return { unit: "L", ph: `0–${num(v.tank_capacity_l)}`, toPct: (x) => (x / v.tank_capacity_l) * 100, fromPct: (p) => +((p / 100) * v.tank_capacity_l).toFixed(1) };
  if (v.fuel_gauge_mode === "bars" && v.fuel_gauge_bars) return { unit: `/${v.fuel_gauge_bars} 格`, ph: `0–${v.fuel_gauge_bars}`, toPct: (x) => (x / v.fuel_gauge_bars) * 100, fromPct: (p) => Math.round((p / 100) * v.fuel_gauge_bars) };
  return { unit: "%", ph: "0–100", toPct: (x) => x, fromPct: (p) => p };
}

function step3(st) {
  const s = st.start;
  const t = st.v.energy_type;
  const fu = fuelUnit(st.v);
  const modes = [
    ["existing", "已经开了一段时间", "从现在开始记，以前的记录记得多少补多少，不补也能用"],
    ["new", "新车，刚提车", "从提车这一刻开始记"],
    ["skip", "以后再说", "第一条记录会自动作为起点"],
  ];
  const fuelNow = s.current_fuel_pct != null ? fu.fromPct(s.current_fuel_pct) : "";
  return html`<div class="mode-list">${modes.map(([k, l, d]) => html`<button type="button" class="mode-tile ${s.mode === k ? "on" : ""}" data-mode="${k}"><span class="radio"></span><span><b>${l}</b><small>${d}</small></span></button>`)}</div>
    ${s.mode !== "skip" ? html`
      <div class="sub-title">${s.mode === "new" ? "提车时的状态" : "现在的状态"}</div>
      <div class="grid-3">
        <div class="field"><label>当前里程 *</label><div class="input-wrap"><input class="input num" name="current_odo" inputmode="numeric" value="${s.current_odo ?? ""}"><span class="unit">km</span></div></div>
        ${hasFuel(t) ? html`<div class="field"><label>当前油量</label><div class="input-wrap"><input class="input num" name="current_fuel" inputmode="decimal" value="${fuelNow}"><span class="unit">${fu.unit}</span></div></div>` : ""}
        ${hasElec(t) ? html`<div class="field"><label>当前电量</label><div class="input-wrap"><input class="input num" name="current_soc" inputmode="decimal" value="${s.current_soc ?? ""}"><span class="unit">%</span></div></div>` : ""}
      </div>
      <p class="tiny muted">油量、电量不确定可以不填；填了的话，下次加油或充电时就能算出第一段能耗。</p>` : ""}
    ${s.mode === "existing" ? html`
      <details class="more" ${s.delivery_odo != null || st.v.delivery_date ? "open" : ""}><summary>${raw(icon("down", 16))}提车信息（记得就填，可跳过）</summary>
        <p class="tiny muted">填提车日期和里程可算「提车至今」，记不清可跳过。</p>
        <div class="grid-2"><div class="field"><label>提车日期</label><input class="input" type="date" name="delivery_date" value="${st.v.delivery_date || ""}" max="${todayISO()}"></div>
          <div class="field"><label>提车里程</label><div class="input-wrap"><input class="input num" name="delivery_odo" inputmode="numeric" value="${s.delivery_odo ?? ""}" placeholder="新车一般 0–50"><span class="unit">km</span></div></div></div>
        ${hasFuel(t) ? html`<div class="grid-3"><div class="field"><label>出厂自带油</label><div class="input-wrap"><input class="input num" name="factory_fuel_l" inputmode="decimal" value="${st.v.factory_fuel_l}"><span class="unit">L</span></div></div>
          <div class="field"><label>提车时加了</label><div class="input-wrap"><input class="input num" name="delivery_fill_l" inputmode="decimal" value="${s.delivery_fill_l ?? ""}" placeholder="没加不填"><span class="unit">L</span></div></div>
          <div class="field"><label>花了</label><div class="input-wrap"><input class="input num" name="delivery_fill_yuan" inputmode="decimal" value="${s.delivery_fill_yuan ?? ""}"><span class="unit">元</span></div></div></div>` : ""}
      </details>
      <details class="more" ${Object.keys(st.summary).length ? "open" : ""}><summary>${raw(icon("down", 16))}历史汇总（可选）</summary>
        <p class="tiny muted">未逐笔记录的油电可填总数，用于花费与长期粗估。</p>
        <div class="field"><label>从哪天开始算</label><input class="input" type="date" name="s_start" value="${st.summary.s_start ?? ""}" max="${todayISO()}"><span class="hint">不填就从提车日期第二天开始；没填提车日期时必须填</span></div>
        ${hasFuel(t) ? html`<div class="grid-3"><div class="field"><label>加油合计</label><div class="input-wrap"><input class="input num" name="s_fuel_yuan" inputmode="decimal" value="${st.summary.s_fuel_yuan ?? ""}"><span class="unit">元</span></div></div>
          <div class="field"><label>或升数</label><div class="input-wrap"><input class="input num" name="s_fuel_l" inputmode="decimal" value="${st.summary.s_fuel_l ?? ""}"><span class="unit">L</span></div></div>
          <div class="field"><label>平均油价</label><div class="input-wrap"><input class="input num" name="s_fuel_price" inputmode="decimal" value="${st.summary.s_fuel_price ?? ""}" placeholder="7.5"><span class="unit">元/L</span></div></div></div>` : ""}
        ${hasElec(t) ? html`<div class="grid-3"><div class="field"><label>充电合计</label><div class="input-wrap"><input class="input num" name="s_elec_kwh" inputmode="decimal" value="${st.summary.s_elec_kwh ?? ""}"><span class="unit">kWh</span></div></div>
          <div class="field"><label>花了</label><div class="input-wrap"><input class="input num" name="s_elec_yuan" inputmode="decimal" value="${st.summary.s_elec_yuan ?? ""}"><span class="unit">元</span></div></div>
          <div class="field"><label>平均电价</label><div class="input-wrap"><input class="input num" name="s_elec_price" inputmode="decimal" value="${st.summary.s_elec_price ?? ""}" placeholder="0.6"><span class="unit">元/度</span></div></div></div>` : ""}
      </details>` : ""}`;
}

// 提醒模板：周期只是常见值，界面上可改；到期日和到期里程必须用户自己填
const WIZ_REMINDERS = [
  { key: "insurance", title: "保险到期", months: 12, hint: "看保单上的保险止期" },
  { key: "inspection", title: "年检", months: 24, hint: "看行驶证副页或检验标志；6 年内新车一般 2 年申领一次，以当地规定为准" },
  { key: "maintenance", title: "保养", months: 12, km: 10000, iceKm: 7500, useKm: true, hint: "看上次保养单或保养手册上的「下次保养」" },
  { key: "tires", title: "轮胎检查/更换", months: 60, km: 50000, useKm: true },
  { key: "brake_fluid", title: "更换刹车油", months: 24 },
  { key: "cabin_filter", title: "更换空调滤芯", months: 12, km: 20000, useKm: true },
  { key: "battery_12v", title: "12V 小电瓶检查", months: 36 },
  { key: "license", title: "驾驶证换证（个人）", hint: "看驾驶证上的有效期" },
];

function step4(st) {
  const ice = ["ice", "hev"].includes(st.v.energy_type);
  return html`<p class="muted small">按需添加，也可直接完成。日期和里程都填时，以先到者为准。</p>
    <div class="rem-pick">${WIZ_REMINDERS.map((t) => {
      const r = st.reminders[t.key] || {};
      const km = Object.hasOwn(r, "km") ? r.km : (t.useKm ? (ice && t.iceKm ? t.iceKm : t.km) : null);
      const months = Object.hasOwn(r, "months") ? r.months : (t.months ?? null);
      return html`<div class="rem-pick-item ${r.on ? "on" : ""}" data-rk="${t.key}">
        <label class="rem-pick-row"><input type="checkbox" data-on ${r.on ? "checked" : ""}><span class="grow"><b>${t.title}</b></span></label>
        <div class="rem-pick-body ${r.on ? "" : "hidden"}">
          ${t.hint ? html`<p class="tiny muted">${t.hint}</p>` : ""}
          <div class="grid-2"><div class="field"><label>下次到期日期</label><input class="input" type="date" data-f="due_date" value="${r.due_date || ""}"></div>
            ${t.useKm ? html`<div class="field"><label>下次到期里程</label><div class="input-wrap"><input class="input num" data-f="due_odo" inputmode="numeric" value="${r.due_odo ?? ""}" placeholder="${st.start.current_odo != null ? "当前 " + km_(st.start.current_odo) : ""}"><span class="unit">km</span></div></div>` : ""}</div>
          ${t.key !== "license" ? html`<div class="grid-2"><div class="field"><label>周期（月）</label><div class="input-wrap"><input class="input num" data-f="months" inputmode="numeric" value="${months ?? ""}" placeholder="一次性"><span class="unit">月</span></div></div>
            ${t.useKm ? html`<div class="field"><label>周期（里程）</label><div class="input-wrap"><input class="input num" data-f="km" inputmode="numeric" value="${km ?? ""}" placeholder="不按里程"><span class="unit">km</span></div></div>` : ""}</div>
          <p class="tiny muted">周期以保养手册为准，完成后会按实际完成的日期和里程顺延。</p>` : ""}
        </div></div>`;
    })}</div>`;
}

const km_ = (x) => Math.round(x).toLocaleString("zh-CN");

function wireStep(f, st, draw) {
  f.addEventListener("change", (e) => {
    const cb = e.target.closest("[data-on]");
    if (!cb) return;
    const box = cb.closest("[data-rk]");
    box.classList.toggle("on", cb.checked);
    box.querySelector(".rem-pick-body").classList.toggle("hidden", !cb.checked);
  });
  f.addEventListener("click", (e) => {
    const t = e.target.closest("[data-type],[data-color],[data-mode]");
    if (!t) return;
    read(f, st);
    if (t.dataset.type) st.v.energy_type = t.dataset.type;
    if (t.dataset.color) st.v.color = t.dataset.color;
    if (t.dataset.mode) st.start.mode = t.dataset.mode;
    draw();
  });
  const ct = $("[data-ctype]", f);
  if (ct) bindChips(ct, { onChange: (k) => (st.v.default_charge_type = k) });
  const gr = $("[data-grade]", f);
  if (gr) bindChips(gr, { onChange: (k) => (st.v.default_fuel_grade = k) });
  const g = $("[data-gauge]", f);
  if (g) bindSegmented(g, (k) => {
    st.v.fuel_gauge_mode = k;
    $("[data-bars-f]", f).classList.toggle("hidden", k !== "bars");
  });
  const sty = $("[data-style]", f);
  if (sty) bindSegmented(sty, (k) => (st.v.record_style = k));
}

function read(f, st) {
  const g = (n) => f.querySelector(`[name="${n}"]`);
  const val = (n) => g(n)?.value?.trim();
  if (st.step === 1) {
    st.v.name = val("name") ?? st.v.name;
    st.v.plate = val("plate") ?? st.v.plate;
    st.v.model = val("model") ?? st.v.model;
  }
  if (st.step === 2) {
    if (g("tank_capacity_l")) st.v.tank_capacity_l = toNum(val("tank_capacity_l"));
    if (g("battery_usable_kwh")) st.v.battery_usable_kwh = toNum(val("battery_usable_kwh"));
    if (g("charge_limit_pct")) st.v.charge_limit_pct = toNum(val("charge_limit_pct")) || 100;
    if (g("fuel_gauge_bars")) st.v.fuel_gauge_bars = toNum(val("fuel_gauge_bars"));
  }
  if (st.step === 3) {
    if (g("delivery_date")) st.v.delivery_date = val("delivery_date") || null;
    if (g("factory_fuel_l")) st.v.factory_fuel_l = toNum(val("factory_fuel_l")) ?? 5;
    for (const n of ["delivery_odo", "delivery_fill_l", "delivery_fill_yuan", "current_odo", "current_soc"]) {
      if (g(n)) st.start[n] = toNum(val(n));
    }
    if (g("current_fuel")) {
      const x = toNum(val("current_fuel"));
      st.start.current_fuel_pct = x == null ? null : Math.min(Math.max(fuelUnit(st.v).toPct(x), 0), 100);
    }
    if (g("s_start")) {
      if (val("s_start")) st.summary.s_start = val("s_start");
      else delete st.summary.s_start;
    }
    for (const n of ["s_fuel_yuan", "s_fuel_l", "s_fuel_price", "s_elec_kwh", "s_elec_yuan", "s_elec_price"]) {
      if (g(n)) {
        const x = toNum(val(n));
        if (x == null) delete st.summary[n];
        else st.summary[n] = x;
      }
    }
  }
  if (st.step === 4) {
    $$("[data-rk]", f).forEach((box) => {
      const g2 = (n) => box.querySelector(`[data-f="${n}"]`);
      st.reminders[box.dataset.rk] = {
        on: box.querySelector("[data-on]").checked,
        due_date: g2("due_date")?.value || null,
        due_odo: g2("due_odo") ? toNum(g2("due_odo").value) : null,
        months: g2("months") ? toNum(g2("months").value) : null,
        km: g2("km") ? toNum(g2("km").value) : null,
      };
    });
  }
}

function validateStep(st) {
  if (st.step === 1 && !st.v.name) return "请填写车名";
  if (st.step === 2) {
    if (st.v.tank_capacity_l != null && (st.v.tank_capacity_l <= 0 || st.v.tank_capacity_l > 300)) return "油箱容积不太对";
    if (st.v.battery_usable_kwh != null && (st.v.battery_usable_kwh <= 0 || st.v.battery_usable_kwh > 300)) return "电池容量不太对";
  }
  if (st.step === 3 && st.start.mode !== "skip") {
    const s = st.start;
    if (s.current_odo == null) return "请填写当前里程";
    if (s.current_soc != null && (s.current_soc < 0 || s.current_soc > 100)) return "电量要在 0–100% 之间";
    if (s.mode === "existing") {
      if (s.delivery_odo != null && s.delivery_odo > s.current_odo) return "提车里程不能大于当前里程";
      const hasDelivery = st.v.delivery_date && s.delivery_odo != null;
      if (s.delivery_fill_l && !hasDelivery) return "填「提车时加了多少油」需要同时填提车日期和提车里程";
      const sumData = ["s_fuel_yuan", "s_fuel_l", "s_elec_kwh", "s_elec_yuan"].some((k) => st.summary[k] != null);
      if (sumData && !st.summary.s_start && !st.v.delivery_date) return "历史汇总需要填「从哪天开始算」";
    }
  }
  if (st.step === 4) {
    for (const t of WIZ_REMINDERS) {
      const r = st.reminders[t.key];
      if (r?.on && !r.due_date && r.due_odo == null) return `「${t.title}」请填下次到期的日期或里程，不需要就取消勾选`;
    }
  }
  return "";
}

function buildPayload(st) {
  const v = { ...st.v };
  if (!hasFuel(v.energy_type)) v.tank_capacity_l = null;
  if (!hasElec(v.energy_type)) v.battery_usable_kwh = null;
  if (v.fuel_gauge_mode !== "bars") v.fuel_gauge_bars = null;
  const s = st.start;
  const body = { ...v, start: null, summary: null, reminders: [] };
  if (s.mode !== "skip") {
    body.start = {
      mode: s.mode, delivery_odo: s.delivery_odo ?? null, delivery_fill_l: s.delivery_fill_l ?? null,
      delivery_fill_cents: s.delivery_fill_yuan != null ? Math.round(s.delivery_fill_yuan * 100) : null,
      current_odo: s.current_odo, current_fuel_pct: s.current_fuel_pct ?? null, current_soc: s.current_soc ?? null,
    };
    // 只填了提车里程没填日期时用不上，不发给后端
    if (s.mode !== "existing" || !st.v.delivery_date) body.start.delivery_odo = null;
  }
  const sm = st.summary;
  if (s.mode === "existing" && Object.keys(sm).length) {
    body.summary = {
      start_date: sm.s_start ?? null,
      fuel_liters: sm.s_fuel_l ?? null, fuel_cents: sm.s_fuel_yuan != null ? Math.round(sm.s_fuel_yuan * 100) : null, fuel_price: sm.s_fuel_price ?? null,
      elec_kwh: sm.s_elec_kwh ?? null, elec_cents: sm.s_elec_yuan != null ? Math.round(sm.s_elec_yuan * 100) : null, elec_price: sm.s_elec_price ?? null,
    };
  }
  for (const [k, r] of Object.entries(st.reminders)) {
    if (r.on && (r.due_date || r.due_odo != null)) {
      body.reminders.push({ template_key: k, due_date: r.due_date, due_odometer_km: r.due_odo, interval_months: r.months, interval_km: r.km });
    }
  }
  return body;
}

/* ---------- 车辆详情 ---------- */

export async function vehiclePage() {
  resetView();
  setNav("vehicle");
  const v = currentVehicle();
  if (!v) return navigate("/vehicles/new");
  setTitle(v.name);
  const el = view();
  el.innerHTML = String(skeleton(4, 120));
  listen("vehicle-changed", () => vehiclePage());
  listen("data-changed", () => vehiclePage());
  let health;
  let members;
  let summaries;
  let acts;
  let invites = [];
  try {
    [health, members, summaries, acts] = await Promise.all([
      api(`/api/vehicles/${v.id}/health`), api(`/api/vehicles/${v.id}/members`),
      api(`/api/summaries?vehicle_id=${v.id}`), api(`/api/vehicles/${v.id}/activity?limit=15`),
    ]);
    if (v.role === "owner") invites = await api(`/api/vehicles/${v.id}/invites`);
  } catch (e) {
    el.innerHTML = String(emptyState({ ico: "warning", title: "加载失败", text: e.message }));
    return;
  }
  const owner = v.role === "owner";
  const editable = (v.role === "owner" || v.role === "editor") && !v.is_archived;
  const renderIssue = i => html`<div class="issue ${i.level}" data-key="${i.key}">
            <span class="${i.level === "warn" ? "warn-c" : "muted"}">${raw(icon(i.level === "warn" ? "warning" : "info", 18))}</span><span class="grow small">${i.text}</span>
            <span class="row">${issueAction(i, editable)}<button class="icon-btn" data-dismiss="${i.key}" aria-label="不再提示">${raw(icon("x", 14))}</button></span></div>`;
  const cov = health.coverage;
  const hasPreLedger = health.latest_odo != null && health.latest_odo > health.ledger_km + 50;
  el.innerHTML = String(html`<div id="vpage" class="stack">
    <div class="card vehicle-hero" style="--vc:${v.color}">
      <div class="row">${vehicleDot(v, 26)}<div class="grow"><h2>${v.name}</h2><div class="muted small">${ENERGY_LABEL[v.energy_type]} · ${ROLE_LABEL[v.role]}${v.plate ? " · " + v.plate : ""}${v.model ? " · " + v.model : ""}</div></div>
        ${editable ? html`<button class="btn btn-sm" id="v-edit">${raw(icon("edit", 16))}参数</button>` : ""}</div>
      <div class="v-params">
        ${health.latest_odo != null ? html`<div><span>当前里程</span><b class="num">${km(health.latest_odo)} km</b></div>` : ""}
        ${v.has_fuel ? html`<div><span>油箱</span><b class="num">${v.tank_capacity_l ? num(v.tank_capacity_l) + " L" : "未填"}</b></div>` : ""}
        ${v.has_elec ? html`<div><span>电池</span><b class="num">${v.battery_usable_kwh ? num(v.battery_usable_kwh) + " kWh" : "未填"}</b></div>` : ""}
        ${v.has_elec ? html`<div><span>每 1% 桩侧用电</span><b class="num">${health.k != null ? fixed(health.k, 3) + " kWh" : "–"}</b></div>` : ""}
      </div>
      ${v.is_archived ? html`<div class="callout">${raw(icon("info", 16))}这辆车已归档，只能查看</div>` : ""}
    </div>

    <div class="vehicle-grid">
      <div class="stack">
        <div class="section-title" style="margin-top:4px"><span>数据体检</span></div>
        <div class="card">
          <div class="coverage">${Object.entries(cov).map(([k, c]) => html`<div class="cov-item"><div class="row between"><span class="small">${k === "fuel" ? "油耗" : "电耗"}精确覆盖</span><b class="num">${c != null ? num(c * 100, 0) + "%" : "–"}</b></div>
            <div class="progress ${c != null && c > 0.6 ? "ok" : "soon"}"><i style="width:${(c || 0) * 100}%"></i></div></div>`)}
            <p class="tiny muted">建账以来 ${km(health.ledger_km)} km 覆盖率${hasPreLedger ? "（不含建账前补录）" : ""}</p></div>
          ${health.issues.length ? html`<div class="issues">${renderIssue(health.issues[0])}${health.issues.length > 1 ? html`<details class="audit-fold"><summary>其他 ${health.issues.length - 1} 项</summary>${health.issues.slice(1).map(renderIssue)}</details>` : ""}</div>`
            : html`<div class="row ok-c small" style="margin-top:10px">${raw(icon("check", 18))}数据很完整</div>`}
        </div>

        <div class="section-title"><span>补录汇总</span>${editable ? html`<button class="link-btn" id="s-add">${raw(icon("plus", 14))} 添加</button>` : ""}</div>
        ${summaries.length ? html`<div class="card flush list">${summaries.map((s) => html`<button class="list-item" data-sum="${s.id}"><span class="ico sm">${raw(icon("history", 16))}</span>
          <span class="grow">${s.start_date} 至 ${s.end_date} <span class="badge">${s.mode === "total" ? "整张账单" : "仅漏记部分"}</span>
            <div class="tiny muted">${[s.fuel_liters != null && num(s.fuel_liters) + "L", s.fuel_cents != null && "加油 " + money(s.fuel_cents), s.elec_kwh != null && num(s.elec_kwh) + "kWh", s.elec_cents != null && "充电 " + money(s.elec_cents)].filter(Boolean).join(" · ")}
            ${s.diff?.warnings?.length ? html` · <span class="warn-c">${s.diff.warnings.some(w => w.endsWith("_overlap")) ? "账期冲突，未重复计入" : "总量小于已结清量"}</span>` : ""}</div></span>${raw(icon("right", 16))}</button>`)}</div>`
          : html`<div class="card"><p class="small muted">没有逐笔记录？可按账期补录。</p></div>`}
      </div>

      <div class="stack">
        <div class="section-title" style="margin-top:4px"><span>成员（${members.length}）</span>${owner && !v.is_archived ? html`<button class="link-btn" id="m-add">${raw(icon("plus", 14))} 邀请</button>` : ""}</div>
        <div class="card flush list" id="members">${members.map((m) => html`<div class="list-item">${avatar(m, "")}<span class="grow">${m.name}${m.is_me ? html` <span class="badge">我</span>` : ""}<div class="tiny muted">@${m.username} · ${fmtDate(parseUTC(m.joined_at))} 加入</div></span>
          ${owner && !m.is_me ? html`<button class="chip sm" data-role="${m.id}">${m.role_label} ${raw(icon("down", 12))}</button>` : html`<span class="badge">${m.role_label}</span>`}</div>`)}</div>
        ${owner && invites.length ? html`<div class="card flush list">${invites.map((i) => html`<div class="list-item"><span class="ico sm brand">${raw(icon("key", 16))}</span>
          <span class="grow"><b class="num code">${i.code}</b><div class="tiny muted">${inviteMeta(i)}</div></span>
          ${v.is_archived ? "" : html`<button class="icon-btn" data-copy="${i.code}" aria-label="复制链接">${raw(icon("copy", 18))}</button>`}<button class="icon-btn" data-revoke="${i.id}" aria-label="作废">${raw(icon("trash", 18))}</button></div>`)}</div>` : ""}

        <div class="section-title"><span>最近动态</span></div>
        <div class="card"><div class="activity">${acts.length ? acts.map((a) => html`<div class="act-item">${avatar(a.user, "sm")}<div class="grow"><div class="small">${a.summary}</div><div class="tiny muted">${a.user?.name || ""} · ${ago(a.created_at)}</div></div></div>`) : html`<p class="muted small">暂无</p>`}</div></div>

        <div class="section-title"><span>更多</span></div>
        <div class="card flush list">
          <a class="list-item" data-link href="/vehicles/new">${raw(`<span class="ico sm">${icon("plus", 16)}</span>`)}<span class="grow">添加另一辆车</span>${raw(icon("right", 16))}</a>
        </div>

        <div class="section-title"><span>${owner ? "管理与危险操作" : "成员操作"}</span></div>
        <div class="card flush list">
          ${owner ? html`<button class="list-item" id="v-archive">${raw(`<span class="ico sm">${icon("box", 16)}</span>`)}<span class="grow">${v.is_archived ? "取消归档" : "归档（卖掉的车）"}</span></button>` : ""}
          ${!owner || members.filter((m) => m.role === "owner").length > 1 ? html`<button class="list-item" id="v-leave">${raw(`<span class="ico sm warn">${icon("logout", 16)}</span>`)}<span class="grow">退出这辆车</span></button>` : ""}
          ${owner ? html`<button class="list-item" id="v-delete">${raw(`<span class="ico sm danger">${icon("trash", 16)}</span>`)}<span class="grow danger-c">删除车辆和全部数据</span></button>` : ""}
        </div>
      </div>
    </div></div>`);
  bindVehiclePage($("#vpage", el), v, members, summaries, invites);
}

function issueAction(i, editable) {
  if (!editable && i.action !== "filter_estimated") return "";
  const map = { fix_missed: "补一条", record_fuel: "记加油", edit_vehicle: "去填写", finish_charge: "结束", open_summaries: "查看",
    filter_estimated: "查看记录", fix_delivery: "修正", open_records: "去看看" };
  return map[i.action] ? html`<button class="btn btn-sm btn-soft" data-act="${i.action}" data-key="${i.key}">${map[i.action]}</button>` : "";
}

function bindVehiclePage(el, v, members, summaries, invites) {
  $("#v-edit", el)?.addEventListener("click", () => editVehicle(v));
  $("#m-add", el)?.addEventListener("click", () => inviteSheet(v));
  $("#s-add", el)?.addEventListener("click", () => summarySheet(v));
  el.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-dismiss],[data-act],[data-role],[data-copy],[data-revoke],[data-sum]");
    if (!t) return;
    try {
      if (t.dataset.dismiss) {
        await api(`/api/vehicles/${v.id}/hints/dismiss`, { method: "POST", body: { key: t.dataset.dismiss } });
        if (el.isConnected && currentVehicle()?.id === v.id) vehiclePage();
      } else if (t.dataset.act) {
        if (t.dataset.act === "open_summaries") {
          const id = Number(t.dataset.key.split(":")[1]);
          const summary = summaries.find((s) => s.id === id);
          if (summary) summarySheet(v, summary);
          return;
        }
        await issueGo(v, t.dataset.act, t.dataset.key);
      } else if (t.dataset.role) {
        roleSheet(v, members.find((m) => m.id === +t.dataset.role), invites.length > 0);
      } else if (t.dataset.copy) {
        copyInvite(t.dataset.copy);
      } else if (t.dataset.revoke) {
        if (await confirmDialog({ title: "作废邀请码？", message: "作废后这个邀请码不能再使用，已经通过它加入的成员不受影响。", ok: "作废", danger: true })) {
          await api(`/api/invites/${t.dataset.revoke}`, { method: "DELETE" });
          emit("data-changed");
        }
      } else if (t.dataset.sum) {
        summarySheet(v, summaries.find((s) => s.id === +t.dataset.sum));
      }
    } catch (ex) {
      toastError(ex);
    }
  });
  $("#v-archive", el)?.addEventListener("click", async () => {
    await api(`/api/vehicles/${v.id}/archive`, { method: "POST", body: { archived: !v.is_archived } });
    await loadVehicles();
    refreshChrome();
    emit("data-changed");
  });
  $("#v-leave", el)?.addEventListener("click", async () => {
    if (!(await confirmDialog({ title: "退出这辆车？", message: "退出后你将看不到这辆车的数据，你记过的记录会保留。", ok: "退出", danger: true }))) return;
    try {
      await api(`/api/vehicles/${v.id}/leave`, { method: "POST" });
      await loadVehicles();
      refreshChrome();
      navigate("/");
    } catch (ex) {
      toastError(ex);
    }
  });
  $("#v-delete", el)?.addEventListener("click", async () => {
    const name = await promptDialog({ title: "删除车辆", label: `删除后所有成员都看不到这辆车，记录、费用、提醒全部删除且不能恢复。请输入车名「${v.name}」确认：`, ok: "删除" });
    if (name == null) return;
    try {
      await api(`/api/vehicles/${v.id}/delete`, { method: "POST", body: { confirm_name: name } });
      await loadVehicles();
      refreshChrome();
      toast("已删除");
      navigate("/");
    } catch (ex) {
      toastError(ex);
    }
  });
}

async function issueGo(v, act, key) {
  if (act === "filter_estimated") return navigate("/records?filter=estimated_odometer");
  const { openRecordForm } = await import("./record-form.js");
  if (act === "fix_missed") {
    const h = await api(`/api/vehicles/${v.id}/health`);
    const i = h.issues.find((x) => x.key === key);
    if (!i) return;
    const r = await api(`/api/vehicles/${v.id}/fix/missed`, { method: "POST", body: { after_id: i.after_id, before_id: i.before_id, kind: i.kind } });
    toast(`已自动补一条（约 ${num(r.qty)}${i.kind === "fuel" ? "L" : "kWh"}）`, { sub: "标记为估算，可在记录里修改" });
    emit("data-changed");
  } else if (act === "record_fuel") openRecordForm({ kind: "fuel" });
  else if (act === "edit_vehicle") editVehicle(v);
  else if (act === "open_records") navigate("/records");
  else if (act === "fix_delivery") {
    const h = await api(`/api/vehicles/${v.id}/health`);
    const i = h.issues.find((x) => x.key === key);
    if (i) deliverySheet(v, i);
  }
  else if (act === "finish_charge") {
    const id = +key.split(":")[1];
    const r = await api(`/api/records/${id}`);
    openRecordForm({ record: { ...r, type: "record" }, vehicle: v, finish: true });
  }
}

function deliverySheet(v, issue) {
  sheet({
    title: "修正提车信息",
    render(body, ctx) {
      body.innerHTML = String(html`<div class="stack">
        <p class="small muted">会同时修改「提车」快照和提车当天的加油记录。不记得提车里程的话，可以把这两条记录删掉，从记账起点开始算也完全没问题。</p>
        <div class="grid-2"><div class="field"><label>提车日期</label><input class="input" type="date" name="d" value="${issue.delivery_date || ""}" max="${todayISO()}"></div>
          <div class="field"><label>提车里程</label><div class="input-wrap"><input class="input num" name="o" inputmode="numeric" placeholder="新车一般 0–50"><span class="unit">km</span></div></div></div>
        <div class="form-error"></div></div>`);
      ctx.setFoot(`<button class="btn btn-primary grow" data-ok>${icon("check", 18)}保存</button>`);
      $("[data-ok]", ctx.foot).onclick = async (e) => {
        const o = toNum($("[name=o]", body).value);
        if (o == null) return ($(".form-error", body).textContent = "请填写提车里程");
        setLoading(e.currentTarget, true);
        try {
          await api(`/api/vehicles/${v.id}/delivery`, { method: "POST", body: { odometer_km: o, delivery_date: $("[name=d]", body).value || null } });
          await loadVehicles();
          ctx.close();
          emit("data-changed");
          toast("已修正提车里程，能耗和里程已重新计算");
        } catch (ex) {
          $(".form-error", body).textContent = ex.message;
        } finally {
          setLoading(e.currentTarget, false);
        }
      };
    },
  });
}

function roleSheet(v, m, hasInvites) {
  sheet({
    title: m.name,
    render(body, ctx) {
      body.innerHTML = String(html`<div class="list card flush">${Object.entries(ROLE_LABEL).map(([k, l]) => html`<button class="list-item" data-r="${k}"><span class="grow"><b>${l}</b>
        <div class="tiny muted">${{ owner: "可以管理成员、删除车辆", editor: "可以记录和编辑，只能删除自己记的", viewer: "只能查看" }[k]}</div></span>${m.role === k ? raw(`<span class="ok-c">${icon("check")}</span>`) : ""}</button>`)}</div>
        <button class="btn btn-danger btn-block" style="margin-top:14px" data-remove>${raw(icon("trash", 18))}移出这辆车</button>`);
      body.addEventListener("click", async (e) => {
        try {
          const r = e.target.closest("[data-r]");
          if (r) {
            await api(`/api/vehicles/${v.id}/members/${m.id}`, { method: "PUT", body: { role: r.dataset.r } });
            ctx.close();
            emit("data-changed");
          }
          if (e.target.closest("[data-remove]")) {
            if (!(await confirmDialog({ title: "移出成员？", message: `移出后 ${esc(m.name)} 将看不到这辆车，已记的记录会保留。${hasInvites ? "对方如果还拿着有效的邀请码，可以重新加入，需要的话一并作废。" : ""}`, ok: "移出", danger: true }))) return;
            await api(`/api/vehicles/${v.id}/members/${m.id}`, { method: "DELETE" });
            ctx.close();
            emit("data-changed");
          }
        } catch (ex) {
          toastError(ex);
        }
      });
    },
  });
}

function inviteMeta(i) {
  return [i.role_label, i.expires_at ? `${fmtDate(parseUTC(i.expires_at))} 过期` : "长期有效",
    i.max_uses ? `已用 ${i.used_count}/${i.max_uses}` : `不限次数 · 已加入 ${i.used_count} 人`,
    i.allow_signup && "可注册"].filter(Boolean).join(" · ");
}

function copyInvite(code) {
  const link = `${location.origin}/join/${code}`;
  const text = `邀请你加入用车账本，打开 ${link} 或在「我的 → 加入车辆」输入邀请码 ${code}`;
  (navigator.clipboard?.writeText(text) || Promise.reject()).then(
    () => toast("邀请链接已复制", { sub: code }),
    () => promptDialog({ title: "复制邀请", label: "长按复制下面的内容", value: text })
  );
}

function inviteSheet(v) {
  sheet({
    title: "邀请成员",
    render(body, ctx) {
      body.innerHTML = String(html`<div class="stack">
        <div class="segmented" id="inv-mode"><button data-v="code" class="on">邀请码 / 链接</button><button data-v="user">按用户名添加</button></div>
        <div class="field"><label>角色</label><div class="chips" id="inv-role">${Object.entries(ROLE_LABEL).map(([k, l]) => html`<button class="chip sm ${k === "editor" ? "on" : ""}" data-v="${k}">${l}</button>`)}</div></div>
        <div data-pane="code" class="stack">
          <div class="field"><label>有效期</label><div class="segmented" id="inv-days"><button data-v="1">1 天</button><button data-v="7" class="on">7 天</button><button data-v="30">30 天</button><button data-v="">长期</button></div></div>
          <div class="field"><label>可用次数</label><div class="segmented" id="inv-uses"><button data-v="1" class="on">1 次</button><button data-v="5">5 次</button><button data-v="">不限</button></div></div>
          <p class="tiny muted hidden" id="inv-long">长期或不限次邀请码在作废前一直有效，用完可在成员列表作废。</p>
          ${switchRow("signup", "允许对方用链接自己注册账号", false, "需要管理员在后台打开「允许邀请注册」")}
        </div>
        <div data-pane="user" class="hidden"><div class="field"><label>对方的用户名</label><input class="input" name="username" placeholder="账号由管理员创建"></div></div>
        <div class="form-error"></div></div>`);
      let mode = "code";
      bindSegmented($("#inv-mode", body), (k) => {
        mode = k;
        $("[data-ok]",ctx.foot).lastChild.textContent = k === "code" ? "生成邀请" : "添加成员";
        $$("[data-pane]", body).forEach((p) => p.classList.toggle("hidden", p.dataset.pane !== k));
      });
      bindChips($("#inv-role", body));
      const pick = { days: "7", uses: "1" };
      const showLong = () => $("#inv-long", body).classList.toggle("hidden", pick.days !== "" && pick.uses !== "");
      bindSegmented($("#inv-days", body), (k) => { pick.days = k; showLong(); });
      bindSegmented($("#inv-uses", body), (k) => { pick.uses = k; showLong(); });
      ctx.setFoot(`<button class="btn btn-primary grow" data-ok>${icon("check", 18)}生成邀请</button>`);
      $("[data-ok]", ctx.foot).onclick = async (e) => {
        const role = $("#inv-role .chip.on", body).dataset.v;
        setLoading(e.currentTarget, true);
        try {
          if (mode === "user") {
            await api(`/api/vehicles/${v.id}/members`, { method: "POST", body: { username: $("[name=username]", body).value.trim(), role } });
            toast("已添加成员");
          } else {
            const inv = await api(`/api/vehicles/${v.id}/invites`, { method: "POST", body: {
              role, days: pick.days ? +pick.days : null, max_uses: pick.uses ? +pick.uses : null,
              allow_signup: $("[name=signup]", body).checked } });
            copyInvite(inv.code);
          }
          ctx.close();
          emit("data-changed");
        } catch (ex) {
          $(".form-error", body).textContent = ex.message;
        } finally {
          setLoading(e.currentTarget, false);
        }
      };
    },
  });
}

function summarySheet(v, s = null) {
  sheet({
    title: s ? (canEdit(v) ? "编辑汇总" : "汇总详情") : "添加汇总",
    render(body, ctx) {
      if (!canEdit(v)) {
        if (!s) { body.textContent = "这辆车只能查看"; return; }
        const values = [[s.fuel_liters, " L"], [s.fuel_cents == null ? null : money(s.fuel_cents), "（加油）"],
          [s.elec_kwh, " kWh"], [s.elec_cents == null ? null : money(s.elec_cents), "（充电）"]].filter(([value]) => value != null);
        body.innerHTML = String(html`<div class="stack"><b>${s.start_date} 至 ${s.end_date}</b><p>${s.mode === "total" ? "整张账单" : "仅漏记部分"}</p><p>${values.map(([value, unit]) => String(value) + unit).join(" · ")}</p>${s.note ? html`<p>${s.note}</p>` : ""}</div>`);
        return;
      }
      const account = state.user;
      const headers = {"X-Voltane-Account": String(account.id)};
      body.innerHTML = String(html`<div class="stack">
        <div class="sheet-columns">
          <section class="stack"><h3>账期与里程</h3>
            <div class="field"><label>填写方式</label><div class="segmented" id="s-mode"><button data-v="extra" class="${!s || s.mode === "extra" ? "on" : ""}">仅漏记部分</button><button data-v="total" class="${s?.mode === "total" ? "on" : ""}">整张账单</button></div></div>
            <p class="small muted" data-mode-note ${s?.mode === "total" ? "" : "hidden"}>整账会扣除已记部分。</p>
            <div class="grid-2"><div class="field"><label>开始日期</label><input class="input" type="date" name="start_date" value="${s?.start_date || ""}"></div>
              <div class="field"><label>结束日期</label><input class="input" type="date" name="end_date" value="${s?.end_date || todayISO()}"></div></div>
            <div class="grid-2"><div class="field"><label>期初里程（选填）</label><input class="input num" name="start_odometer_km" inputmode="decimal" value="${s?.start_odometer_km ?? ""}"></div>
              <div class="field"><label>期末里程（选填）</label><input class="input num" name="end_odometer_km" inputmode="decimal" value="${s?.end_odometer_km ?? ""}"></div></div>
          </section>
          <section class="stack"><h3>补能明细</h3>
            ${v.has_fuel ? html`<div class="grid-3"><div class="field"><label>加油升数</label><input class="input num" name="fuel_liters" inputmode="decimal" value="${s?.fuel_liters ?? ""}"></div>
              <div class="field"><label>加油金额</label><input class="input num" name="fuel_yuan" inputmode="decimal" value="${s?.fuel_cents != null ? s.fuel_cents / 100 : ""}"></div>
              <div class="field"><label>平均油价</label><input class="input num" name="fuel_price" inputmode="decimal" value="${s?.fuel_price ?? ""}" placeholder="只填金额时用"></div></div>` : ""}
            ${v.has_elec ? html`<div class="grid-3"><div class="field"><label>充电度数</label><input class="input num" name="elec_kwh" inputmode="decimal" value="${s?.elec_kwh ?? ""}"></div>
              <div class="field"><label>充电金额</label><input class="input num" name="elec_yuan" inputmode="decimal" value="${s?.elec_cents != null ? s.elec_cents / 100 : ""}"></div>
              <div class="field"><label>平均电价</label><input class="input num" name="elec_price" inputmode="decimal" value="${s?.elec_price ?? ""}" placeholder="只填金额时用"></div></div>` : ""}
            ${s?.diff ? html`<details class="audit-fold"><summary>核对补差明细</summary><div class="formula">同期已逐条记录：${v.has_fuel ? `加油 ${num(s.diff.recorded_fuel_l)}L ` : ""}${v.has_elec ? `充电 ${num(s.diff.recorded_elec_kwh)}kWh` : ""}<br>购入量补差：${v.has_fuel ? `${num(s.diff.fuel_l ?? 0)}L ` : ""}${v.has_elec ? `${num(s.diff.elec_kwh ?? 0)}kWh` : ""}
              ${s.diff.inventory ? html`<br>库存模型补差：${v.has_fuel ? num(s.diff.inventory.fuel_l ?? 0) + "L " : ""}${v.has_elec ? num(s.diff.inventory.elec_kwh ?? 0) + "kWh" : ""}（已扣表显推算量）` : ""}</div></details>` : ""}
            <div class="field"><label>备注</label><input class="input" name="note" value="${s?.note || ""}" maxlength="200"></div>
          </section>
        </div>
        <div class="form-error"></div></div>`);
      const getMode = bindSegmented($("#s-mode", body), mode => { $("[data-mode-note]", body).hidden = mode !== "total"; });
      const btns = [`<button class="btn btn-primary grow" data-ok>${icon("check", 18)}保存</button>`];
      if (s) btns.unshift(`<button class="btn btn-danger" data-del>${icon("trash", 18)}</button>`);
      ctx.setFoot(btns.join(""));
      $("[data-del]", ctx.foot)?.addEventListener("click", async () => {
        if (!await confirmDialog({title:"删除这条汇总？",message:"删除后会重新计算这段账期。",ok:"删除",danger:true})) return;
        if (currentVehicle()?.id !== v.id || state.user !== account) return;
        try { await api(`/api/summaries/${s.id}`, {method:"DELETE", headers}); ctx.close(); emit("data-changed"); }
        catch (error) { toastError(error); }
      });
      $("[data-ok]", ctx.foot).onclick = async (e) => {
        const g = (n) => $(`[name=${n}]`, body);
        const payload = {
          vehicle_id: v.id, start_date: g("start_date").value, end_date: g("end_date").value, mode: getMode(),
          start_odometer_km: toNum(g("start_odometer_km").value), end_odometer_km: toNum(g("end_odometer_km").value),
          fuel_liters: g("fuel_liters") ? toNum(g("fuel_liters").value) : null, fuel_cents: g("fuel_yuan") ? yuanToCents(g("fuel_yuan").value) : null,
          fuel_price: g("fuel_price") ? toNum(g("fuel_price").value) : null,
          elec_kwh: g("elec_kwh") ? toNum(g("elec_kwh").value) : null, elec_cents: g("elec_yuan") ? yuanToCents(g("elec_yuan").value) : null,
          elec_price: g("elec_price") ? toNum(g("elec_price").value) : null, note: g("note").value.trim(), version: s?.version,
        };
        if (!payload.start_date || !payload.end_date) return ($(".form-error", body).textContent = "请填写起止日期");
        const button = e.currentTarget;
        if (ctx.busy) return;
        ctx.busy = true;
        setLoading(button, true);
        body.inert = ctx.foot.inert = true;
        const live = () => body.isConnected && state.user === account && currentVehicle()?.id === v.id;
        try {
          const check = await api("/api/summaries/preview", {method:"POST",headers,body:{...payload,editing_id:s?.id}});
          if (!live()) return;
          const warnings = [];
          if (check.warnings.some(w => w.endsWith("_negative"))) warnings.push("总数低于已结清量，已结清部分不会被调低。");
          if (check.warnings.some(w => w.endsWith("_overlap"))) warnings.push("账期重叠，重复部分不会计入。");
          if (check.new_incomplete) warnings.push(`有 ${check.new_incomplete} 个能耗区间将标记为「含汇总」，不再单独计算。`);
          if (warnings.length && !await confirmDialog({title:"核对这次补录", message:warnings.map(esc).join("<br>"), ok:"确认保存"})) return;
          if (!live()) return;
          const url = (s ? `/api/summaries/${s.id}` : "/api/summaries") + "?ledger_version=" + check.ledger_version;
          await api(url, {method:s ? "PUT" : "POST",body:payload,headers});
          ctx.close();
          emit("data-changed");
          toast("已保存汇总");
        } catch (ex) {
          if (live()) $(".form-error", body).textContent = ex.message;
        } finally {
          ctx.busy = false;
          body.inert = ctx.foot.inert = false;
          setLoading(button, false);
        }
      };
    },
  });
}

function editVehicle(v) {
  sheet({
    title: "车辆参数",
    render(body, ctx) {
      const c = v.calc_settings || {};
      body.innerHTML = String(html`<form class="stack" novalidate>
        <div class="sheet-columns">
          <section class="stack"><h3>基本参数</h3>
            <div class="grid-2"><div class="field"><label>车名</label><input class="input" name="name" value="${v.name}" maxlength="32"></div>
              <div class="field"><label>车牌</label><input class="input" name="plate" value="${v.plate}" maxlength="16"></div></div>
            <div class="field"><label>品牌型号</label><input class="input" name="model" value="${v.model}" maxlength="32"></div>
            <div class="field"><label>颜色</label><div class="swatches">${COLORS.map((col) => html`<button type="button" class="swatch ${v.color === col ? "on" : ""}" data-color="${col}" style="background:${col}"></button>`)}</div></div>
            <div class="grid-2">
              ${v.has_fuel ? html`<div class="field"><label>油箱容积</label><div class="input-wrap"><input class="input num" name="tank_capacity_l" inputmode="decimal" value="${v.tank_capacity_l ?? ""}"><span class="unit">L</span></div></div>` : ""}
              ${v.has_elec ? html`<div class="field"><label>电池可用容量</label><div class="input-wrap"><input class="input num" name="battery_usable_kwh" inputmode="decimal" value="${v.battery_usable_kwh ?? ""}"><span class="unit">kWh</span></div></div>` : ""}
            </div>
          </section>
          <section class="stack"><h3>记录与计算</h3>
            <div class="grid-2">
              ${v.has_elec ? html`<div class="field"><label>充电上限</label><div class="input-wrap"><input class="input num" name="charge_limit_pct" inputmode="numeric" value="${v.charge_limit_pct}"><span class="unit">%</span></div></div>` : ""}
              ${v.has_fuel ? html`<div class="field"><label>默认标号</label><select class="input" name="default_fuel_grade">${FUEL_GRADES.map((g) => html`<option value="${g}" ${v.default_fuel_grade === g ? "selected" : ""}>${gradeLabel(g)}</option>`)}</select></div>` : ""}
              ${v.has_elec ? html`<div class="field"><label>常用充电方式</label><select class="input" name="default_charge_type">${Object.entries(CHARGE_LABEL).map(([k, l]) => html`<option value="${k}" ${v.default_charge_type === k ? "selected" : ""}>${l}</option>`)}</select></div>` : ""}
              ${v.has_fuel ? html`<div class="field"><label>油表显示方式</label><select class="input" name="fuel_gauge_mode">${[["pct", "百分比"], ["bars", "格数"], ["liters", "升"]].map(([k, l]) => html`<option value="${k}" ${v.fuel_gauge_mode === k ? "selected" : ""}>${l}</option>`)}</select></div>
                <div class="field"><label>油表总格数</label><input class="input num" name="fuel_gauge_bars" inputmode="numeric" value="${v.fuel_gauge_bars ?? ""}" placeholder="格数显示时填"></div>` : ""}
              <div class="field"><label>记录习惯</label><select class="input" name="record_style"><option value="detailed" ${v.record_style === "detailed" ? "selected" : ""}>精细</option><option value="simple" ${v.record_style === "simple" ? "selected" : ""}>简单</option></select></div>
            </div>
            <details class="more"><summary>${raw(icon("down", 16))}提车信息（可选）</summary><div class="stack">
              <p class="tiny muted">填提车日期和里程可算「提车至今」，可留空或日后补填。</p>
              <div class="grid-2"><div class="field"><label>提车日期</label><input class="input" type="date" name="delivery_date" value="${v.delivery_date || ""}" max="${todayISO()}"></div>
                <div class="field"><label>提车里程</label><div class="input-wrap"><input class="input num" name="delivery_odo" inputmode="numeric" value="${v.delivery_date && v.initial_odometer_km != null ? v.initial_odometer_km : ""}" placeholder="新车一般 0–50"><span class="unit">km</span></div></div></div>
            </div></details>
            <details class="more"><summary>${raw(icon("down", 16))}计算设置</summary><div class="stack">
              <div class="grid-2"><div class="field"><label>最短单独计算里程</label><div class="input-wrap"><input class="input num" name="min_segment_km" value="${c.min_segment_km ?? 30}"><span class="unit">km</span></div><span class="hint">间隔短于此里程时自动合并到下一段，减少短途误差</span></div>
                <div class="field"><label>电能折算系数</label><div class="input-wrap"><input class="input num" name="kwh_per_l" value="${c.kwh_per_l ?? 8.9}"><span class="unit">kWh/L</span></div><span class="hint">算等效油耗用</span></div></div>
              ${v.has_fuel ? html`<div class="field"><label>油表读数误差</label><div class="input-wrap"><input class="input num" name="gauge_err_pct" value="${c.gauge_err_pct ?? 5}"><span class="unit">%</span></div><span class="hint">车机能精确到 1% 的可以填 2</span></div>
                ${switchRow("allow_gauge_anchor", "未加满时允许用油表读数估算油耗", c.allow_gauge_anchor ?? true)}` : ""}
            </div></details>
          </section>
        </div>
        <div class="form-error"></div></form>`);
      let color = v.color;
      body.addEventListener("click", (e) => {
        const s = e.target.closest("[data-color]");
        if (!s) return;
        color = s.dataset.color;
        $$(".swatch", body).forEach((x) => x.classList.toggle("on", x === s));
      });
      ctx.setFoot(`<button class="btn btn-primary grow" data-ok>${icon("check", 18)}保存</button>`);
      $("[data-ok]", ctx.foot).onclick = async (e) => {
        const f = $("form", body);
        const n = (k, d = null) => (f[k] ? toNum(f[k].value) ?? d : d);
        const payload = {
          name: f.name.value.trim(), plate: f.plate.value.trim(), brand: v.brand, model: f.model.value.trim(), year: v.year,
          energy_type: v.energy_type, tank_capacity_l: n("tank_capacity_l"), battery_usable_kwh: n("battery_usable_kwh"),
          charge_limit_pct: n("charge_limit_pct", v.charge_limit_pct), default_fuel_grade: f.default_fuel_grade?.value || v.default_fuel_grade,
          default_charge_type: f.default_charge_type?.value || v.default_charge_type, fuel_gauge_mode: f.fuel_gauge_mode?.value || v.fuel_gauge_mode,
          fuel_gauge_bars: n("fuel_gauge_bars"), factory_fuel_l: v.factory_fuel_l, record_style: f.record_style.value,
          initial_odometer_km: v.initial_odometer_km, delivery_date: v.delivery_date, purchase_price_cents: v.purchase_price_cents, color,
          calc_settings: { min_segment_km: n("min_segment_km", 30), kwh_per_l: n("kwh_per_l", 8.9), gauge_err_pct: n("gauge_err_pct", 5),
            allow_gauge_anchor: f.allow_gauge_anchor ? f.allow_gauge_anchor.checked : true },
        };
        if (!payload.name) return ($(".form-error", body).textContent = "请填写车名");
        setLoading(e.currentTarget, true);
        try {
          // 提车信息走专门接口：会同时改提车快照和提车当天的加油，没有提车快照时新建
          const dDate = f.delivery_date.value || null;
          const dOdo = toNum(f.delivery_odo.value);
          const deliveryChanged = dDate && dOdo != null && (dDate !== v.delivery_date || dOdo !== v.initial_odometer_km);
          if ((dDate && dOdo == null) || (!dDate && dOdo != null)) {
            throw new Error("提车日期和提车里程要一起填，不填就都留空");
          }
          await api(`/api/vehicles/${v.id}`, { method: "PUT", body: payload });
          if (deliveryChanged) await api(`/api/vehicles/${v.id}/delivery`, { method: "POST", body: { odometer_km: dOdo, delivery_date: dDate } });
          await loadVehicles();
          refreshChrome();
          ctx.close();
          emit("data-changed");
          toast("已保存，能耗已按新参数重新计算");
        } catch (ex) {
          $(".form-error", body).textContent = ex.message;
        } finally {
          setLoading(e.currentTarget, false);
        }
      };
    },
  });
}

export { state };
