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
