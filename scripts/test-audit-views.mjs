import assert from 'node:assert/strict';
import { test } from 'node:test';

const noop = () => {};
globalThis.window = globalThis;
globalThis.addEventListener = noop;
globalThis.document = { addEventListener: noop, querySelector: () => null };
const storage = new Map();
globalThis.localStorage = { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) };
globalThis.location = { href: 'http://test.invalid/', pathname: '/' };
globalThis.setInterval = noop;

test('VT-012: month subtotal distinguishes unknown, zero, fees and ongoing charges', async () => {
  const { monthSummary } = await import('../app/static/js/records.js');
  const charge = (amount_cents, status = 'done') => ({ kind: 'charge', amount_cents, charge_kwh: 10, status });
  const snap = { kind: 'snapshot' };
  assert.equal(monthSummary([charge(null), charge(null), snap]), '金额未填 · 20kWh');
  assert.equal(monthSummary([charge(0), charge(0)]), '¥0.00 · 20kWh');
  assert.equal(monthSummary([{...snap,odometer_km:1000},{...snap,odometer_km:1100},
    {...snap,odometer_km:5000,pending:true},{...charge(700,'in_progress'),odometer_km:7000}]), '100km');
  assert.equal(monthSummary([charge(1250), charge(null)]), '已知 ¥12.50，1 笔未填 · 20kWh');
  assert.equal(monthSummary([{ kind: 'fuel', amount_cents: 7500, extra_fee_cents: 100, fuel_liters: 11 }]), '¥76.00 · 11L');
  assert.equal(monthSummary([charge(1000), { type: 'expense', amount_cents: 800 }, charge(2000, 'in_progress')]), '¥18.00 · 10kWh');
});

test('待同步项按车辆、类型、记录人和关键词筛选，不混入服务器估算结果', async () => {
  const { localTimelineRows } = await import('../app/static/js/records.js');
  const entry = (vehicle_id, url, body) => ({vehicle_id,url,body:{vehicle_id,...body}});
  const entries = [entry(1,'/api/records',{kind:'fuel',note:'油站 A'}), entry(1,'/api/expenses',{vendor:'店 B'}),entry(3,'/api/expenses',{vendor:'店 B'})];
  assert.deepEqual(localTimelineRows(entries,1,'mine','店 b').map(r=>r.type),['expense']);
  assert.deepEqual(localTimelineRows(entries,1,'charge',''),[]);
  assert.deepEqual(localTimelineRows(entries,1,'estimated_odometer',''),[]);
  assert.equal(localTimelineRows(entries,1,'fuel','油站')[0].pending,true);
});

test('普通编辑保留充电中，只有显式结束才完成；一次性记账仍直接完成', async () => {
  const { recordStatusOnSave } = await import('../app/static/js/record-form.js');
  assert.equal(recordStatusOnSave('charge',null,{startOnly:true}), 'in_progress');
  assert.equal(recordStatusOnSave('charge','in_progress'), 'in_progress');
  assert.equal(recordStatusOnSave('charge','in_progress',{finish:true}), 'done');
  assert.equal(recordStatusOnSave('charge',null), 'done');
  assert.equal(recordStatusOnSave('charge','done'), 'done');
  assert.equal(recordStatusOnSave('fuel',null), 'done');
});

test('费用详情显示实际填写的保险日期，无日期时不推断期间', async () => {
  const { detailHtml } = await import('../app/static/js/records.js');
  const start = '2098-05-07', end = '2099-05-06';
  const detail = (period_start, period_end) => String(detailHtml({ type: 'expense', category: 'insurance',
    occurred_at: '2098-05-01T10:00', amount_cents: 12850, period_start, period_end }, null));
  assert.ok(detail(null, end).includes('<span>保险止期</span><span>' + end + '</span>'));
  assert.ok(detail(start, null).includes('<span>保险起期</span><span>' + start + '</span>'));
  assert.ok(detail(start, end).includes('<span>保险期间</span><span>' + start + ' 至 ' + end + '</span>'));
  assert.doesNotMatch(detail(null, null), /保险(期间|起期|止期)/);
  assert.doesNotMatch(detail(null, end), /按前后记录推算/);
});

test('月小计与单笔数量保留相同精度，不把12.5度显示成13度', async () => {
  const { monthSummary } = await import('../app/static/js/records.js');
  assert.equal(monthSummary([{ kind: 'charge', charge_kwh: 12.5, amount_cents: 0 }]), '¥0.00 · 12.5kWh');
  assert.equal(monthSummary([{ kind: 'fuel', fuel_liters: 8.75, amount_cents: 0 },
    { kind: 'charge', charge_kwh: 0.25, amount_cents: 0 }]), '¥0.00 · 8.75L · 0.25kWh');
});

test('VT-019: tariff respects midnight and fractional minutes', async () => {
  const { tariffAmount } = await import('../app/static/js/record-form.js');
  const rates = { tou_tariff: [{ from: '12:00', to: '00:00', price: 1 }, { from: '00:00', to: '12:00', price: 2 }] };
  for (const [time, amount] of [['23:58', 8], ['23:55', 5], ['00:00', 10]]) {
    assert.equal(tariffAmount(rates, 5, `2026-11-01T${time}`, 5), amount);
  }
  rates.tou_tariff[1].price = 3;
  assert.equal(tariffAmount(rates, 1, '2026-11-01T23:59', 5), 2.6);
  assert.equal(tariffAmount(rates, 1, '2026-11-01T23:59:30', 1), 2);
});

test('VT-026: unusable combined segment never replaces the usable fuel segment', async () => {
  const { dedupeSegments } = await import('../app/static/js/records.js');
  const fuel = { energy: 'fuel', status: 'ok', start_id: 1, end_id: 2, per100: 10 };
  const unknown = { ...fuel, energy: 'combined', status: 'unknown', elec_per100: null };
  assert.deepEqual(dedupeSegments([unknown, fuel]), [unknown, fuel]);
  const usable = { ...unknown, status: 'ok', elec_per100: 5 };
  assert.deepEqual(dedupeSegments([usable, fuel]), [usable]);
  const zeroIdle = { energy: 'elec', kind: 'idle', status: 'ok', start_id: 3, end_id: 4, idle_amount: 0 };
  assert.deepEqual(dedupeSegments([zeroIdle]), []);
});

test('VT-033: opening a row dispatches once after rebinding', async () => {
  const { bindRows } = await import('../app/static/js/records.js');
  const callbacks = [];
  const root = { addEventListener: (name, fn) => callbacks.push(fn) };
  let requests = 0;
  globalThis.fetch = () => { requests++; return new Promise(noop); };
  for (let i = 0; i < 3; i++) bindRows(root);
  for (const fn of callbacks) fn({ target: { closest: () => ({ dataset: { id: '24', type: 'record' } }) } });
  assert.equal(requests, 1);
});

test('VT-040: normalize only displayed negative zero', async () => {
  const { num, fixed } = await import('../app/static/js/util.js');
  assert.equal(num(-0.004), '0');
  assert.equal(fixed(-0.004), '0.00');
  assert.equal(num(-0.01), '-0.01');
  assert.equal(num(0.01), '0.01');
});


test('首页区分历史综合、独立近期值、未覆盖里程和无法定点的油耗', async () => {
  const { heroCard, historyCard } = await import('../app/static/js/home.js');
  const v = { has_fuel: true, has_elec: true, role: 'viewer' };
  const hero = String(heroCard(v, { spark: {}, latest: {
    combined: { scope: 'segment', quality: 'B', anchor: 'gauge', start_ts: '2025-05-10', end_ts: '2025-10-23',
      fuel_l: 33.98, per100: 1.97, elec_per100: 20.12, equiv_per100: 4.23, distance: 1728, uncovered_km: 730 },
    elec: { quality: 'B', per100: 17.32, end_ts: '2025-12-06', distance: 200 }, fuel: { quality: 'D', per100: null },
    ledger_fuel_range: { distance: 730, low100: 0, high100: 1.64 }
  }}));
  assert.match(hero, /截至 (?:2025-)?10-23/);  // 跨年日期会带年份
  for (const text of ['历史折合油耗', '后续 730 km 未计入', '近期独立电耗', '0–1.64 L/100km']) {
    assert.ok(hero.includes(text), text);
  }
  assert.match(hero, /class="big-val num">17\.32<\/strong>/);
  assert.ok(hero.indexOf('17.32') < hero.indexOf('历史折合油耗'));
  const history = String(historyCard(v, { days: 60, elec: { per100: 20.3, distance: 2458, added: 499.04,
                                                            stocks_known: false, stock_delta: null } }));
  assert.match(history, /购电量折算（非行驶电耗）/);
  assert.match(history, /期间充入 499.04 kWh/);
});

test('分段详情将封顶余量、桩表差额与低信号区分开，不用零冒充实测', async () => {
  const { detailHtml, dedupeSegments } = await import('../app/static/js/records.js');
  const parked = { energy: 'elec', status: 'ok', kind: 'idle', amount: 25.93, drive_part: 25.93,
                   idle_amount: 0, idle_capped: true, distance: 166, end_id: 10, start_id: 8, days: 44.6 };
  assert.deepEqual(dedupeSegments([parked]), [parked]);
  const html = String(detailHtml({ type: 'record', kind: 'charge', occurred_at: '2025-10-01T09:00',
    charge_kwh: 16.55, soc_before_pct: 22, soc_after_pct: 100, segments: [parked],
    charge_balance: { k: 0.201, soc_kwh: 15.678, meter_kwh: 16.55, difference: 0.872 } }, null));
  assert.match(html, /不可分辨/);
  assert.match(html, /SOC 折算/);
  assert.match(html, /0.87 kWh（对账差额，不等同于充电损耗）/);
  const low = String(detailHtml({ kind: 'snapshot', occurred_at: '2025-12-06', segments: [
    { energy: 'elec', kind: 'short', status: 'uncertain', distance: 2, amount: .201 }] }, null));
  assert.match(low, /SOC 变化不足/);
  assert.doesNotMatch(low, /数据异常（消耗为负）/);
});

test('nextReminder ranks overdue km-only before soon/ok and excludes inactive', async () => {
  const { nextReminder } = await import('../app/static/js/reminders.js');
  const overdueKm = { id: 1, status: 'overdue', days_left: null, km_left: -300 };
  const soonDate = { id: 2, status: 'soon', days_left: 5, km_left: null };
  const okBoth = { id: 3, status: 'ok', days_left: 20, km_left: 1000 };
  assert.equal(nextReminder([okBoth, soonDate, overdueKm]).id, 1);

  const overdueLess = { id: 4, status: 'overdue', days_left: null, km_left: -100 };
  assert.equal(nextReminder([overdueLess, overdueKm]).id, 1);

  const soonLater = { id: 5, status: 'soon', days_left: 10, km_left: null };
  const soonEarlier = { id: 6, status: 'soon', days_left: 3, km_left: null };
  assert.equal(nextReminder([soonLater, soonEarlier]).id, 6);

  assert.equal(nextReminder([{ id: 7, status: 'inactive', days_left: -10 }]), undefined);
});

test("日历只将明确的零金额显示为免费，保留部分实付和附加费", async () => {
  const { calendarAmount } = await import("../app/static/js/stats.js");
  const row = { type:"record", kind:"charge", status:"done", amount_cents:null };
  const total = (cents, ...items) => calendarAmount({ cents, items });
  assert.equal(total(0, row), "金额未填");
  assert.equal(total(0, { ...row, amount_cents:0 }), "¥0.00");
  assert.equal(total(0, { ...row, status:"in_progress" }), "");
  assert.equal(total(0, { ...row, kind:"snapshot" }), "");
  assert.equal(total(500, { ...row, extra_fee_cents:500 }), "已知 ¥5.00，1 笔未填");
  assert.equal(total(0, row, { type:"expense", amount_cents:0 }), "已知 ¥0.00，1 笔未填");
});

test("分段详情同时展示SOC静置观测与桩侧待确认，并公开子段对账差", async () => {
  const { detailHtml } = await import("../app/static/js/records.js");
  const record = { kind: "charge", occurred_at: "2026-12-06", charge_kwh: 15 };
  const span = { energy: "elec", start_id: 1, end_id: 2, days: 0.52, distance: 0, kind: "idle",
    status: "net_gain", amount: -0.67, idle_soc_required: true, idle_balance_conflict: true,
    idle_amount: 1.21, per_day: 2.33 };
  const conflict = String(detailHtml({ ...record, segments: [span] }, null));
  assert.match(conflict, /桩侧对账待确认/);
  assert.match(conflict, /1\.21 <small>kWh/);
  assert.match(conflict, /本段仅计入静置损耗/);

  const merged = String(detailHtml({ ...record, segments: [{
    energy: "elec", kind: "drive", status: "ok", distance: 50, amount: 15, per100: 30,
    subsegment_balance: 3, subsegment_remainder: 0,
    subsegments: [
      { start_ts: "2026-12-01T00:00", end_ts: "2026-12-02T00:00", distance: 15, amount: 5 },
      { start_ts: "2026-12-02T00:00", end_ts: "2026-12-03T00:00", distance: 35, amount: 7 },
    ],
  }] }, null));
  assert.match(merged, /15 km · 5 kWh/);
  assert.match(merged, /35 km · 7 kWh/);
  assert.match(merged, /补能对账差额 3 kWh/);
  assert.match(merged, /合并用电 15 kWh/);
  assert.doesNotMatch(merged, /合并重算差额/);
});

test("月报支出条只显示有金额的分类，缺金额时标明已知实付", async () => {
  const { spendSplit } = await import("../app/static/js/stats.js");
  assert.equal(spendSplit({ total_cents: 0 }), "");
  const rep = { total_cents: 3075, fuel_cents: 0, elec_cents: 2025, other_cents: 1050, energy_cost_missing: 1 };
  const text = String(spendSplit(rep));
  assert.match(text, /已知实付/);
  assert.match(text, /¥30\.75/);
  assert.match(text, /充电 ¥20\.25/);
  assert.match(text, /其他 ¥10\.50/);
  assert.doesNotMatch(text, /加油/);
  assert.match(String(spendSplit({ ...rep, energy_cost_missing: 0 })), /实付合计/);
});

test("年度记账日历按本地日期计数，保留闰日、零元和快照，截到报告日", async () => {
  const { activityMonths } = await import("../app/static/js/year-activity.js");
  const months = [{ month: "2024-02" }, { month: "2024-03" }];
  const [feb, mar] = activityMonths(months, [
    { occurred_at: "2024-02-29T23:59:00", kind: "snapshot" },
    { occurred_at: "2024-02-29T00:00:00", type: "expense", amount_cents: 0 },
    { occurred_at: "2024-03-02T00:00:00", kind: "charge" },
  ], "2024-03-01");
  assert.equal(feb.offset, 3);
  assert.equal(feb.dates.length, 29);
  assert.equal(feb.count, 2);
  assert.equal(feb.active.length, 1);
  assert.equal(mar.count, 0);
  assert.equal(mar.dates.length, 1);
});

test("支出瀑布按分比较跨年同期，区分零元、无记录与金额未填", async () => {
  const { waterfall } = await import("../app/static/js/year-activity.js");
  const prev = { from: "2025-12-01", to: "2025-12-15", total_cents: 5000, fuel_cents: 4000, elec_cents: 1000, other_cents: 0 };
  const report = { from: "2026-01-01", to: "2026-01-15", total_cents: 4501, fuel_cents: 2000, elec_cents: 1501, other_cents: 1000 };
  const text = String(waterfall({ report, prev }));
  for (const part of ["少支出 ¥4.99", "-¥20.00", "+¥5.01", "+¥10.00", "2025-12-01 至 12-15"]) assert.ok(text.includes(part));
  assert.doesNotMatch(text, /NaN|Infinity/);
  const zero = { ...report, fuel_cents: 0, elec_cents: 0, other_cents: 0, total_cents: 0 };
  assert.match(String(waterfall({ report: zero, prev })), /缺少可对比/);
  assert.match(String(waterfall({ report: { ...zero, elec_count: 1 }, prev })), /少支出 ¥50.00/);
  assert.doesNotMatch(String(waterfall({ report, prev: { ...prev, energy_cost_missing: 1 } })), /少支出|wf-row/);
  const missing = String(waterfall({ report: { ...zero, energy_cost_missing: 2 }, prev }));
  assert.match(missing, /2笔补能金额未填/);
  assert.doesNotMatch(missing, /¥0\.00|wf-row/);
});
