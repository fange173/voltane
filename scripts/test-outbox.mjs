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

test('在线和发件箱核对同一回执；不确定创建保留原编号，编辑失败不排成新账', async () => {
  const { submitEntry, pending, savedEntry, changePending, flush } = await import('../app/static/js/outbox.js');
  const storage = new Map();
  const original = { fetch: globalThis.fetch, storage: globalThis.localStorage, user: state.user, offline: state.offlineOnly };
  state.user = {id: 17}; state.offlineOnly = false;
  globalThis.localStorage = { get length() {return storage.size}, key: i => [...storage.keys()][i],
    getItem: k => storage.get(k) ?? null, setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) };
  const body = { client_id:'qa-exp-017', vehicle_id:4, amount_cents:1250 };
  const expense = { ...body, id:81, version:1 };
  const submit = (id = null, value = body) => submitEntry('/api/expenses', value, 17, '费用', id);
  const reply = data => async () => Response.json(data);
  try {
    globalThis.fetch = reply({ expense });
    assert.equal((await submit()).result.expense.id, 81);
    for (const invalid of [{record:expense}, {expense:{...expense, vehicle_id:2}}, {expense:{...expense, client_id:'other'}},
      {expense:{...expense,id:true}}, {expense:{...expense,deleted_at:'2099-04-13'}}, null]) {
      assert.throws(() => savedEntry(invalid, '/api/expenses', body));
    }
    globalThis.fetch = async () => new Response('<html>服务暂不可用</html>');
    assert.equal((await submit()).local,true);
    assert.match(pending()[0].error,/回执/);
    let sends = 0;
    globalThis.fetch = async (_, opts) => { sends++; assert.equal(opts.headers['X-Voltane-Account'],'17');
      assert.deepEqual(JSON.parse(opts.body),body); return Response.json({expense}); };
    await flush();
    assert.equal(sends,0);
    await changePending(17, pending()[0], it => ({...it,error:null}));
    await flush();
    assert.equal(sends,1); assert.deepEqual(pending(),[]);
    globalThis.fetch = reply({expense,replayed:true});
    assert.equal((await submit()).local,true);
    assert.equal(pending()[0].existing_id,81);
    await changePending(17,pending()[0],null);
    const edit = {vehicle_id:4,amount_cents:1500,version:1};
    for (const bad of [null, {expense}, {expense:{...expense,id:99,version:2}}]) {
      globalThis.fetch = reply(bad);
      await assert.rejects(submit(81,edit),/回执/);
      assert.deepEqual(pending(),[]);
    }
    globalThis.fetch = reply({expense:{...expense,...edit,version:2}});
    assert.equal((await submit(81,edit)).result.expense.version,2);
    globalThis.fetch = async () => Response.json({detail:'不可写'}, {status:403});
    await assert.rejects(submit(), /不可写/); assert.deepEqual(pending(),[]);
    globalThis.fetch = async () => ({text:async () => { throw new Error('body stream closed'); }});
    const local = await submit(); assert.equal(local.local,true); assert.equal(pending()[0].body.client_id,body.client_id);
    await changePending(17,pending()[0],null);
    globalThis.localStorage.setItem = () => { throw new Error('storage unavailable'); };
    await assert.rejects(submit(), /尚未保存/);
  } finally { globalThis.fetch = original.fetch; globalThis.localStorage = original.storage;
    state.user = original.user; state.offlineOnly = original.offline; }
});

test("损坏的本机记录仍可备份且不进入重放队列", async () => {
  const { pending } = await import("../app/static/js/outbox.js");
  const old = globalThis.localStorage;
  try {
    globalThis.localStorage = {length:2,key:i=>"vt:outbox:"+(17+i)+":draft",getItem:()=>"{bad"};
    const bad = [];
    assert.deepEqual(pending(17, bad), []);
    assert.deepEqual(bad, [{key:"vt:outbox:17:draft",raw:"{bad"}]);
  } finally { globalThis.localStorage = old; }
});
