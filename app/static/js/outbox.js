/* 本地发件箱按账号隔离；只在当前请求的账号与服务端会话一致时重放。 */
import { emit, state } from "./state.js";
import { toast } from "./ui.js";
import { api } from "./util.js";

const prefix = (uid) => "vt:outbox:" + uid + ":";
const keyOf = (uid, id) => prefix(uid) + id;
const busy = new Set();
const valid = (it) => ["/api/records", "/api/expenses"].includes(it?.url) &&
  typeof it.body?.client_id === "string" && it.body.client_id && it.body.vehicle_id === it.vehicle_id;

export function pending(uid = state.user?.id, unreadable = []) {
  if (!uid) return [];
  const items = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix(uid))) continue;
    const raw = localStorage.getItem(key);
    if (raw == null) continue;
    try {
      const it = JSON.parse(raw);
      if (valid(it) && key === keyOf(uid, it.body.client_id)) items.push(it);
      else unreadable.push({ key, raw });
    } catch { unreadable.push({ key, raw }); }
  }
  return items.sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)));
}

function put(key, item) {
  try { localStorage.setItem(key, JSON.stringify(item)); }
  catch { throw new Error("未能写入本地存储，记录尚未保存，请保留表单重试"); }
}

export function enqueue(item, expected = state.user?.id) {
  const uid = state.user?.id;
  if (!uid || uid !== expected || !valid(item)) throw new Error("未能确认离线记录所属账号或车辆，请保留表单重试");
  put(keyOf(uid, item.body.client_id), { ...item, queued_at: new Date().toISOString() });
  emit("outbox-changed");
}

/** 新建核对幂等编号，编辑核对原行和版本；代理页面、错误类型和回收项不算成功。 */
export function savedEntry(result, url, body, recordId = null) {
  const row = url === "/api/records" ? result?.record : url === "/api/expenses" ? result?.expense : null;
  if (!Number.isSafeInteger(row?.id) || row.id < 1 || row.vehicle_id !== body.vehicle_id ||
      (recordId == null ? !body.client_id || row.client_id !== body.client_id :
        row.id !== recordId || (body.version != null && row.version !== body.version + 1))) {
    throw new Error("未收到与这笔账匹配的回执，请先核对账本");
  }
  if (row.deleted_at) throw new Error("同编号记录已在回收站，请核对后再处理；没有重新入账");
  return row;
}

/** 新建遇到不确定回执时先保留原编号；已入账记录的编辑不能作为新记录排队。 */
export async function submitEntry(url, body, uid, label, recordId = null) {
  if (!uid || state.user?.id !== uid) throw new Error("账号已变化，未提交");
  const creating = recordId == null;
  const item = { url, vehicle_id: body.vehicle_id, body, label };
  const keepLocal = (error = null, existing_id = null, unconfirmed = !state.offlineOnly) => {
    enqueue({ ...item, error, unconfirmed, ...(existing_id ? { existing_id } : {}) }, uid);
    return { local: true, message: error, unconfirmed };
  };
  let result;
  try {
    result = await api(creating ? url : url + "/" + recordId, {
      method: creating ? "POST" : "PUT", body, headers: { "X-Voltane-Account": String(uid) },
    });
  } catch (err) {
    if (!creating || (err.status !== 0 && !(err.status >= 500))) throw err;
    return keepLocal(err.status === 0 ? null : "服务器未确认入账，请先核对后按原编号重试");
  }
  let saved;
  try { saved = savedEntry(result, url, body, recordId); }
  catch (err) { if (!creating) throw err; return keepLocal(err.message); }
  if (creating && result.replayed)
    return keepLocal("服务器已有同编号记录，请核对后移除本机副本；没有覆盖已入账内容", saved.id);
  return { result };
}

function exclusive(key, handler) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(key, { ifAvailable: true }, lock => lock ? handler() : false);
  }
  if (busy.has(key)) return Promise.resolve(false);
  busy.add(key);
  try { return Promise.resolve(handler()).finally(() => busy.delete(key)); }
  catch (e) { busy.delete(key); throw e; }
}

// 人工操作要求仍是打开时看到的那一笔；另一标签页已同步或修改时绝不复活旧项。
export async function changePending(uid, item, change) {
  if (state.user?.id !== uid) throw new Error("登录账号已变化，未修改记录");
  const key = keyOf(uid, item.body.client_id);
  const changed = await exclusive(key, () => {
    if (state.user?.id !== uid || localStorage.getItem(key) !== JSON.stringify(item)) return false;
    if (change === null) localStorage.removeItem(key);
    else {
      const next = change(item);
      if (!valid(next) || next.url !== item.url || next.vehicle_id !== item.vehicle_id ||
          next.body.client_id !== item.body.client_id) throw new Error("不能更改记录身份");
      put(key, next);
    }
    return true;
  });
  if (!changed) throw new Error("记录正在同步或已变化，请刷新列表后重试");
  emit("outbox-changed");
}

export async function confirmDuplicate(id, uid = state.user?.id, snapshot = null) {
  const it = snapshot || pending(uid).find(item => item.body.client_id === id && item.duplicate);
  if (!it || !it.duplicate || it.body.client_id !== id) return;
  await changePending(uid, it, x => ({ ...x, error: null, duplicate: false, body: { ...x.body, force: true } }));
  await flush();
}

let flushing = false;
export async function flush() {
  const uid = state.user?.id;
  if (!uid || state.offlineOnly || state.user.must_change_password || flushing) return;
  flushing = true;
  let sent = 0;
  try {
    for (const it of pending(uid)) {
      if (state.user?.id !== uid || state.offlineOnly) break;
      if (it.duplicate || it.error) continue;
      const key = keyOf(uid, it.body.client_id);
      const outcome = await exclusive(key, async () => {
        const original = JSON.stringify(it);
        if (localStorage.getItem(key) !== original || state.user?.id !== uid) return "skip";
        try {
          const result = await api(it.url, { method: "POST", body: it.body, headers: { "X-Voltane-Account": String(uid) } });
          let saved;
          try { saved = savedEntry(result, it.url, it.body); }
          catch (err) {
            if (localStorage.getItem(key) === original) put(key, { ...it, error: err.message });
            return "next";
          }
          if (localStorage.getItem(key) === original) {
            if (result.replayed && it.edited) {
              put(key, { ...it, existing_id: saved.id, error: "服务器已有同一编号的记录，请核对后移除本机副本；没有覆盖已入账内容" });
            } else { localStorage.removeItem(key); sent++; }
          }
        } catch (e) {
          if (!e.status || e.status === 401 || e.status === 429 || e.status >= 500 || e.detail?.code === "account_changed") return "stop";
          if (localStorage.getItem(key) === original) {
            put(key, { ...it, error: e.message, duplicate: e.status === 409 && e.detail?.code === "duplicate" });
            if (state.user?.id === uid) toast("离线记录未同步：" + e.message, { error: true });
          }
        }
        return "next";
      });
      if (outcome === "stop") break;
    }
  } finally {
    flushing = false;
    if (sent && state.user?.id === uid) { toast("已同步 " + sent + " 条离线记录"); emit("data-changed"); }
    emit("outbox-changed");
  }
}

let started = false;
export function startOutbox() {
  if (!started) {
    started = true;
    try {
      const legacy = localStorage.getItem("vt:outbox");
      if (legacy && legacy !== "[]") toast("本机有旧版待同步记录，因无法确认所属账号已保留，请核对原账本");
    } catch { /* 本地存储不可用时仍可使用在线账本。 */ }
    window.addEventListener("online", backgroundFlush);
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && backgroundFlush());
    setInterval(backgroundFlush, 60000);
  }
  backgroundFlush();
}

function backgroundFlush() {
  flush().catch(() => { /* 无法读取本机存储时保留原数据，由发件箱显示提示。 */ });
}
