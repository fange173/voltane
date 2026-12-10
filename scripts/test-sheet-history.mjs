import assert from 'node:assert/strict';
import test from 'node:test';
import { sheetHistory } from '../app/static/js/sheet-history.js';

function fixture() {
  const url = 'https://example.invalid/records', entries = [{ url, state: {} }];
  let position = 0, pendingBack = false, layers = 0, busy = false;
  const win = { location: { href: url }, history: {
    get state() { return entries[position].state; },
    pushState(state, _, next) { entries.splice(++position, Infinity, {url:next, state}); win.location.href = next; },
    replaceState(state, _, next) { entries[position] = {url:next, state}; win.location.href = next; },
    back() { assert(!pendingBack); pendingBack = true; },
  }};
  const history = sheetHistory(win, () => layers > 0, force => {
    if (busy && !force) return false;
    layers--; return true;
  });
  return { history, win, entries,
    open() { layers++; history.arm(); },
    close() { layers--; history.empty(); },
    setBusy(v) { busy = v; },
    get count() { return layers; },
    get queuedBack() { return pendingBack; },
    back() { assert(position > 0); pendingBack = false; position--; win.location.href = entries[position].url; return history.pop(); },
  };
}
test('Back closes nested sheets one at a time without changing the route', () => {
  const f = fixture(); f.open(); f.open();
  assert.equal(f.entries.length, 2); assert(f.back()); assert.equal(f.count, 1);
  assert(f.back()); assert.equal(f.count, 0);
  assert.equal(f.win.location.href, 'https://example.invalid/records');
  assert.equal(f.queuedBack, false);
});
test('Synchronous picker handoff keeps a single boundary without a back traversal', async () => {
  const f=fixture(); f.open(); f.close(); f.open(); await Promise.resolve();
  assert.equal(f.queuedBack,false); assert(f.back()); assert.equal(f.count,0);
});
test('Delayed picker handoff before popstate does not dismiss the new form', async () => {
  const f=fixture(); f.open(); f.close(); await Promise.resolve(); f.open();
  assert(f.queuedBack); assert(f.back()); assert.equal(f.count,1); assert(f.back()); assert.equal(f.count,0);
});
test('Navigation waits for cleanup and occurs exactly once; busy forms cannot be dismissed by Back', () => {
  const f = fixture(); f.open(); f.setBusy(true);
  assert(f.back()); assert.equal(f.count,1);
  let navs=0; f.history.navigate(()=>navs++); assert.equal(navs,0);
  f.setBusy(false); f.close(); f.history.navigate(()=>navs++); assert.equal(navs,0);
  assert(f.back()); assert.equal(navs,1); assert.equal(f.count,0);
});
test('A late popstate on a different route never replays a deferred navigation', () => {
  const f=fixture(); f.open(); let replayed=false; f.history.navigate(()=>{replayed=true;});
  f.win.location.href='https://example.invalid/stats';
  assert.equal(f.history.pop(),false); assert.equal(replayed,false);
});
