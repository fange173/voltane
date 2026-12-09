import assert from 'node:assert/strict';
import test from 'node:test';
import { state } from '../app/static/js/state.js';

test('逐笔确认出队：并发新增、疑似重复、账号切换和明确确认', async () => {
  const rows = new Map();
  const el = () => ({ appendChild() {}, querySelectorAll: () => [], classList: { add() {} }, remove() {} });
  globalThis.window = { addEventListener() {} };
  globalThis.document = { addEventListener() {}, createElement: el, body: el() };
  const { confirmDuplicate, enqueue, flush, pending } = await import('../app/static/js/outbox.js');
  globalThis.localStorage = { get length() { return rows.size; }, key: i => [...rows.keys()][i],
    getItem: k => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v), removeItem: k => rows.delete(k) };
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  const add = id => enqueue({ url: '/api/records', vehicle_id: 1, body: { vehicle_id: 1, client_id: id } });
  const saved = id => Response.json({ record: { id: 12, vehicle_id: 1, client_id: id } });
  try {
    state.user = { id: 7 };
    add('a');
    let respond;
    globalThis.fetch = () => new Promise(resolve => { respond = resolve; });
    const flight = flush();
    add('b');
    respond(saved('a'));
    await flight;
    assert.deepEqual(pending().map(it => it.body.client_id), ['b']);
    state.user = { id: 8 };
    assert.deepEqual(pending(), []);
    state.user = { id: 7 };
    globalThis.fetch = async () => Response.json({ detail: { code: 'duplicate', message: '可能重复' } }, { status: 409 });
    await flush();
    assert.equal(pending()[0].duplicate, true);
    const sent = [];
    globalThis.fetch = async (_, opts) => { sent.push(JSON.parse(opts.body)); return saved('b'); };
    await flush();
    assert.equal(sent.length, 0);
    await confirmDuplicate('b');
    assert.deepEqual(sent, [{ vehicle_id: 1, client_id: 'b', force: true }]);
    assert.deepEqual(pending(), []);
    add('c');
    globalThis.fetch = async () => saved('not-c');
    await flush();
    assert.equal(pending()[0].body.client_id, 'c');
    globalThis.fetch = async () => { throw Error('offline'); };
    await flush();
    assert.equal(pending().length, 1);
  } finally { globalThis.setTimeout = timer; }
});

test('离线上下文只保留可记账的车辆和最小资料，退出后不能离线打开', async () => {
  const { rememberOffline, lastOffline, forgetOffline } = await import('../app/static/js/state.js');
  const rows = new Map();
  globalThis.localStorage = { setItem: (k,v) => rows.set(k,v), getItem: k => rows.get(k) ?? null, removeItem: k => rows.delete(k) };
  rememberOffline({ id: 21, username: 'gltest_a', name: '甲', is_admin: true, settings: { private: true } }, [
    {id: 2, role:'owner', name:'测试车', has_elec:true, plate:'样例车牌', purchase_price_cents:12345},
    {id: 4, role:'viewer', name:'只看'}, {id: 5, role:'editor', is_archived:true, name:'归档'},
  ]);
  const ctx = lastOffline();
  assert.deepEqual(ctx.user, {id:21, username:'gltest_a', name:'甲'});
  assert.deepEqual(ctx.vehicles, [{id:2, name:'测试车', has_elec:true}]);
  forgetOffline();
  assert.equal(lastOffline(), null);
  rememberOffline({id: 21, username:'gltest_a', must_change_password:true}, []);
  assert.equal(lastOffline(), null);
});

test('离线只写本机；修改、拒绝写入、幂等冲突和人工移除均不丢数据', async () => {
  const { enqueue, pending, changePending, flush } = await import('../app/static/js/outbox.js');
  const rows = new Map();
  globalThis.localStorage = { get length() { return rows.size; }, key: i => [...rows.keys()][i],
    getItem: k => rows.get(k) ?? null, setItem: (k,v) => rows.set(k,v), removeItem: k => rows.delete(k) };
  state.user = {id: 7};
  const item = {url:'/api/expenses',vehicle_id:5,label:'费用',body:{client_id:'sample-exp', vehicle_id:5, amount_cents:500}};
  try {
    state.offlineOnly = true;
    globalThis.fetch = () => assert.fail('离线入口不能获取或发送服务端数据');
    assert.throws(() => enqueue(item, 8));
    enqueue(item, 7);
    await flush();
    assert.equal(pending().length, 1);
    const original = pending()[0];
    await changePending(7, original, x => ({...x, edited:true, body:{...x.body, amount_cents:800}}));
    await assert.rejects(changePending(7, original, null));
    state.user = {id: 8};
    assert.deepEqual(pending(), []);
    await assert.rejects(changePending(7, pending(7)[0], null));
    state.user = {id: 7}; state.offlineOnly = false;
    globalThis.fetch = async (_, opts) => {
      assert.equal(opts.headers['X-Voltane-Account'], '7');
      return Response.json({detail:'没有车辆写入权限'}, {status:403});
    };
    await flush();
    assert.equal(pending()[0].error, '没有车辆写入权限');
    globalThis.fetch = () => assert.fail('永久错误未被用户处理，不应自动重复提交');
    await flush();
    await changePending(7, pending()[0], x => ({...x, error:null}));
    globalThis.fetch = async () => Response.json({replayed:true, expense:{id:12,client_id:'sample-exp', vehicle_id:5, amount_cents:500}});
    await flush();
    assert.equal(pending()[0].existing_id, 12);
    assert.equal(pending()[0].body.amount_cents, 800);
    await changePending(7, pending()[0], null);
    assert.equal(pending().length, 0);
  } finally { state.offlineOnly = false; }
});
