import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';

test('同一版本只从缓存读；断网导航使用匹配的 HTML；不触碰 API、外部资源或其他缓存', async () => {
  const handlers = {}, saved = new Map(), deleted = [], fetched = [];
  const origin = 'https://voltane.example', base = '/static/v/test-release/';
  const modules = readdirSync(new URL('../app/static/js/',import.meta.url)).filter(f => f.endsWith('.js'));
  const files = ['shell.html', 'style.css', ...modules.map(f => 'js/' + f)].map(f => base + f);
  const cache = {addAll: async urls => { for (const path of urls) saved.set(path, path); },
    match: async path => saved.get(path)};
  const key = 'voltane-shell-test-release';
  const caches = {open: async name => { assert.equal(name,key); return cache; },
    keys: async () => [key,'voltane-shell-obsolete','unrelated'], delete: async k => deleted.push(k)};
  const self = {addEventListener:(k,cb)=>handlers[k]=cb,clients:{claim(){}}};
  const scope = {URL, location:{origin}, caches, self, fetch: async req => {
    fetched.push(req.url); throw new TypeError('offline');
  }};
  const source = readFileSync(new URL('../app/static/sw.js',import.meta.url),'utf8')
    .replace('"__CACHE_NAME__"', JSON.stringify(key)).replace('"__ASSET_LIST__"',JSON.stringify(files));
  vm.runInNewContext(source,scope);
  let job;
  handlers.install({waitUntil:p=>{job=p;}}); await job;
  handlers.activate({waitUntil:p=>{job=p;}}); await job;
  assert.deepEqual(deleted,['voltane-shell-obsolete']);
  const request = async (url, mode='cors', method='GET') => {
    let response;
    handlers.fetch({request:{method,mode,url:new URL(url,origin).href},respondWith:p=>{response=p;}});
    return response;
  };
  for (const path of files) assert.equal(await request(path),path);
  assert.deepEqual(fetched, []);
  assert.equal(await request('/new/charge','navigate'),base+'shell.html');
  assert.equal(await request('/api/records','navigate'),undefined);
  assert.equal(await request(files[0],'cors','POST'),undefined);
  assert.equal(await request('https://elsewhere.example'+files[0]),undefined);
  assert.equal(await request('/static/v/other/js/main.js'),undefined);
  assert.deepEqual(fetched, [origin+'/new/charge']);
});
