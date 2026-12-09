import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = { addEventListener() {} };
globalThis.document = { addEventListener() {} };
const { bindFormHints } = await import('../app/static/js/record-form.js');
const { forgetOffline, forgetVehicle, lastOffline, loadVehicles, offlineCanEdit, state } = await import('../app/static/js/state.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const stamp = day => '2026-05-' + String(day).padStart(2, '0') + 'T10:30';

function formHarness(t) {
  const oldState = { ...state };
  state.user = { id: 11 };
  state.offlineOnly = false;
  t.after(() => { Object.assign(state, oldState); });
  const error = {}, ctx = { root: { querySelector: () => null }, foot: {}, body: { querySelectorAll: () => [] } };
  const form = Object.assign(new EventTarget(), {
    occurred_at: { value: stamp(1), validity: { valid: true } },
    querySelector: sel => sel === '.form-error' ? error : null, isConnected: true,
  });
  const st = { ownerId: 11, kind: 'charge', prefill: { places: [] }, started: 0 };
  const requests = [];
  // Deliberately allow an aborted response to finish, to exercise the stale-result guard.
  t.mock.method(globalThis, 'fetch', (url, init) => new Promise((resolve, reject) => {
    const query = new URL(url, 'http://fixture.invalid').searchParams;
    requests.push({ query, init, drop: () => reject(new TypeError('disconnected')),
      deny: () => resolve(Response.json({detail:'车辆不存在'}, {status:404})),
      finish: fields => resolve(Response.json({ at: query.get('at'), ...fields })) });
  }));
  let updates = 0;
  return { form, st, ctx, error, requests, updates: () => updates,
    bind: () => bindFormHints(form, ctx, { id: 4 }, st, { id: 9 }, () => updates++),
    move: day => { form.occurred_at.value = stamp(day); form.dispatchEvent(new Event('input')); },
  };
}

test('快速补录：只接收最后一个时间的提示，不重复取地点，始终绑定原账号和编辑行', async t => {
  const h = formHarness(t);
  h.bind();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].query.get('editing_id'), '9');
  assert.equal(h.requests[0].query.get('options'), 'true');
  assert.equal(h.requests[0].init.headers['X-Voltane-Account'], '11');
  h.move(2);
  assert.ok(h.requests[0].init.signal.aborted);
  h.requests[1].finish({ prev: ['new', 200], places: [], k: .23 });
  await tick();
  h.requests[0].finish({ prev: ['stale', 100], places: [], k: .01 });
  await tick();
  assert.deepEqual(h.st.near.prev, ['new', 200]);
  assert.equal(h.st.prefill.k, .23);
  h.move(3);
  assert.equal(h.st.near, null);
  assert.equal(h.requests[2].query.get('options'), 'false');
  // An ordinary input at the same minute must not issue another lookup.
  h.form.dispatchEvent(new Event('input'));
  assert.equal(h.requests.length, 3);
  h.st.stopHints();
  h.requests[2].finish({ prev: ['stopped', 250] });
  await tick();
  assert.equal(h.st.near, null);
});

test('提交、切账号和离线：在途预填不能改值，提交失败后可重试，离线不发请求', async t => {
  const h = formHarness(t);
  h.bind();
  h.st.submitting = true;
  h.st.stopHints();
  h.requests[0].finish({ places: [], k: .2 });
  await tick();
  assert.equal(h.st.near, null);
  assert.equal(h.st.hintsLoading, false);
  h.st.resumeHints();
  assert.equal(h.requests.length, 1);
  h.st.submitting = false;
  h.st.resumeHints();
  assert.equal(h.requests.length, 2);
  const updates = h.updates();
  state.user = { id: 12 };
  h.requests[1].finish({ places: [], k: .3 });
  await tick();
  assert.equal(h.st.near, null);
  assert.equal(h.updates(), updates);
  h.st.stopHints();
  state.user = { id: 11 };
  state.offlineOnly = true;
  h.bind();
  assert.equal(h.requests.length, 2);
});

test('确认撤权或退出后清除概览缓存和离线车辆，不删除其他车的缓存、草稿或发件箱', async t => {
  const previous = { ...state }, oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map([
    ['vt:home-cache-allowed:month', 'allowed'], ['vt:home-cache-removed:month', 'removed'],
    ['vt:home-cache-legacy', 'old'], ['vt:draft:11:4:charge', 'draft'], ['vt:outbox:11:fixture', 'queued'],
  ]);
  globalThis.localStorage = { get length() { return data.size; }, key: i => [...data.keys()][i],
    getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
  t.after(() => {
    Object.assign(state, previous);
    if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
    else delete globalThis.localStorage;
  });
  state.user = { id: 11, username: 'fixture' };
  const cars = [{ id: 4, role: 'owner', cache_scope: 'removed' }, { id: 5, role: 'editor', cache_scope: 'allowed' }];
  state.vid = 4;
  await loadVehicles(cars);
  assert.ok(!data.has('vt:home-cache-legacy'));
  assert.ok(offlineCanEdit(4));
  forgetVehicle(4);
  assert.ok(!offlineCanEdit(4));
  assert.ok(offlineCanEdit(5));
  assert.equal(state.vid, 5);
  assert.deepEqual(lastOffline().vehicles.map(v => v.id), [5]);
  assert.ok(!data.has('vt:home-cache-removed:month'));
  assert.ok(data.has('vt:home-cache-allowed:month'));
  forgetOffline();
  assert.equal(lastOffline(), null);
  assert.ok(!data.has('vt:home-cache-allowed:month'));
  assert.equal(data.get('vt:draft:11:4:charge'), 'draft');
  assert.equal(data.get('vt:outbox:11:fixture'), 'queued');
});

test('断网时同一分钟的键入不产生请求风暴，明确撤权立即停用此表单', async t => {
  const h = formHarness(t);
  state.vehicles = [{ id: 4, role: 'owner' }];
  state.vid = 4;
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  h.bind();
  h.requests[0].drop();
  await tick();
  for (let i = 0; i < 12; i++) h.form.dispatchEvent(new Event('input'));
  assert.equal(h.requests.length, 1);
  now += 5001;
  h.form.dispatchEvent(new Event('input'));
  assert.equal(h.requests.length, 2);
  h.requests[1].deny();
  await tick();
  assert.equal(h.st.accessLost, true);
  assert.equal(h.ctx.foot.inert, true);
  assert.equal(state.vehicles.length, 0);
  assert.match(h.error.textContent, /不能提交/);
  h.move(3);
  assert.equal(h.requests.length, 2);
});
