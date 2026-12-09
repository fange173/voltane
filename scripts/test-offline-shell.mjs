import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';

test('离线启动能读取有版本参数的入口、CSS、所有表单模块；缓存不碰API及其他应用', async () => {
  const handlers = {}, cached = new Map(), deleted = [];
  const origin = 'https://voltane.example';
  const cache = {addAll: async urls => { for (const path of urls) cached.set(path, path); },
    match: async path => cached.get(path), put: async (path, body) => cached.set(path, body)};
  let active;
  const caches = {open:async key => { active = key; return cache; }, keys:async () => ['voltane-shell-obsolete','unrelated',active],
    delete:async key => deleted.push(key)};
  const scope = {URL, location:{origin}, caches, fetch: async () => { throw new TypeError('offline'); },
    self:{addEventListener:(key,cb)=>handlers[key]=cb, skipWaiting(){},clients:{claim(){}}}};
  vm.runInNewContext(readFileSync(new URL('../app/static/sw.js',import.meta.url),'utf8'),scope);
  let job;
  handlers.install({waitUntil:p=>{job=p;}});await job;
  handlers.activate({waitUntil:p=>{job=p;}});await job;
  assert.match(active, /^voltane-shell-v[0-9]+$/);
  assert.deepEqual(deleted,['voltane-shell-obsolete']);
  const fetchPath=async (path,mode='cors') => {
    let response;
    handlers.fetch({request:{method:'GET',mode,url:origin+path},respondWith:p=>{response=p;}});
    return response;
  };
  assert.equal(await fetchPath('/new/charge','navigate'),'/');
  assert.equal(await fetchPath('/static/js/main.js?v=42'),'/static/js/main.js');
  assert.equal(await fetchPath('/static/style.css?v=42'),'/static/style.css');
  for(const f of readdirSync(new URL('../app/static/js/',import.meta.url)).filter(f=>f.endsWith('.js')))
    assert.equal(await fetchPath('/static/js/'+f),'/static/js/'+f);
  assert.equal(await fetchPath('/api/auth/me'),undefined);
  assert.equal(await fetchPath('/api/records'),undefined);
});
