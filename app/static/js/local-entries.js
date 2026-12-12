/* 本机待同步记录：离线入口不初始化在线路由，也不加载历史账本。 */
import { changePending, confirmDuplicate, flush, pending } from "./outbox.js";
import { canEdit, offlineCanEdit, lastOffline, on, state } from "./state.js";
import { confirmDialog, sheet, toast, toastError } from "./ui.js";
import { $, html, money, store } from "./util.js";

function exportEntries(uid, rows, unreadable) {
  const a = document.createElement("a");
  const blob = new Blob([JSON.stringify({ app: "voltane-local-outbox", version: 1, account: uid,
    exported_at: new Date().toISOString(), items: rows, unreadable }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = "voltane-local-" + uid + "-" + new Date().toISOString().slice(0, 10) + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mountEntries(el) {
  const uid = state.user.id;
  let rows = [];
  function draw() {
    if (!el.isConnected || state.user?.id !== uid) return;
    const bad = [];
    try { rows = pending(uid, bad); }
    catch { el.textContent = "无法读取浏览器本地存储。请不要清除网站数据。"; return; }
    el.innerHTML = String(html`<div class="row between wrap"><strong>待同步 · ${rows.length}笔</strong>
      ${rows.length || bad.length ? html`<button class="btn btn-sm" data-act="export">导出本机副本</button>` : ""}</div>
      ${bad.length ? html`<p class="callout warn">有 ${bad.length} 笔无法读取，已保留原文。请导出副本，勿清除网站数据。</p>` : ""}
      ${rows.length ? rows.map((it, i) => {
        const v = state.vehicles.find(v => v.id === it.vehicle_id);
        const editable = state.offlineOnly ? offlineCanEdit(v?.id) : canEdit(v || null);
        return html`<article class="card stack" data-row="${i}">
          <div class="row between wrap"><strong>${it.label || "本机记录"}</strong><b class="num">${money(it.body.amount_cents)}</b></div>
          <div class="small muted">${v?.name || ("车辆 #" + it.vehicle_id)} · ${String(it.body.occurred_at || "").replace("T", " ")}</div>
          ${it.body.note ? html`<div class="small local-note">${it.body.note}</div>` : ""}
          <div class="${it.error ? "callout warn" : "tiny muted"}">${it.error || (it.unconfirmed ? "本机已保留 · 入账待核对" : "已存本机 · 待同步")}</div>
          <div class="row wrap">
            ${editable && !it.existing_id ? html`<button class="btn btn-sm" data-act="edit">编辑</button>` : ""}
            ${editable && !state.offlineOnly && !it.existing_id ? html`<button class="btn btn-sm btn-soft" data-act="retry">${it.duplicate ? "确认是另一笔" : "重试同步"}</button>` : ""}
            ${v && it.existing_id && !state.offlineOnly ? html`<button class="btn btn-sm" data-act="detail">核对已入账记录</button>` : ""}
            <button class="btn btn-sm btn-ghost" data-act="remove">移除本机副本</button>
          </div></article>`;
      }) : bad.length ? "" : html`<p class="callout">本账号没有待同步记录。</p>`}`);
  }
  el.onclick = async e => {
    const action = e.target.closest("button[data-act]");
    if (!action || state.user?.id !== uid) return;
    const op = action.dataset.act;
    if (op === "export") {
      const bad = [];
      try { exportEntries(uid, pending(uid, bad), bad); } catch (err) { toastError(err); }
      return;
    }
    const item = rows[Number(action.closest("[data-row]")?.dataset.row)];
    if (!item) return;
    try {
      if (op === "edit") {
        const vehicle = state.vehicles.find(v => v.id === item.vehicle_id);
        if (!vehicle) return;
        const { openRecordForm } = await import("./record-form.js");
        await openRecordForm({ vehicle, queuedItem: item });
      } else if (op === "remove") {
        if (await confirmDialog({ title: "移除这笔本机副本？", message: "不会删除已入账的记录。若这笔从未同步，移除后无法恢复；建议先导出本机副本。", ok: "移除本机副本", danger: true }))
          await changePending(uid, item, null);
      } else if (op === "retry" && !state.offlineOnly) {
        if (item.duplicate) {
          if (await confirmDialog({ title: "确定是另一笔？", message: "只有确认不是重复记账时才继续。", ok: "仍然保存" }))
            await confirmDuplicate(item.body.client_id, uid, item);
        } else {
          await changePending(uid, item, x => ({ ...x, error: null }));
          await flush();
          if (state.user?.id === uid && pending(uid).some(x => x.body.client_id === item.body.client_id && !x.error))
            toast("尚未收到服务器确认，本机副本已保留");
        }
      } else if (op === "detail" && !state.offlineOnly) {
        const { openDetail } = await import("./records.js");
        await openDetail(item.url === "/api/expenses" ? "expense" : "record", item.existing_id);
      }
    } catch (error) { toastError(error); }
    draw();
  };
  const off = on("outbox-changed", draw);
  const storage = e => { if (e.key?.startsWith("vt:outbox:" + uid + ":")) draw(); };
  window.addEventListener("storage", storage);
  draw();
  return () => { off(); window.removeEventListener("storage", storage); };
}

export function openLocalEntries() {
  let detach;
  return sheet({ title: "本机待同步记录", render(body) {
    body.classList.add("stack");
    detach = mountEntries(body);
  }, onClose() { detach?.(); } });
}

export function offlinePage(ctx) {
  state.user = ctx.user;
  state.vehicles = ctx.vehicles;
  const app = $("#app");
  const selected = ctx.vehicles.find(v => v.id === store.get("vid")) || ctx.vehicles[0];
  state.vid = selected?.id ?? null;
  app.innerHTML = String(html`<main class="local-page stack">
    <header class="card stack"><span class="badge warn">仅本机 · 离线</span><h1>离线记账</h1>
      <p class="small muted">上次账号：${ctx.user.username}。新记录只存本机；历史账本需联网查看。</p>
      <button class="btn" data-reconnect>重新连接并核对账号</button></header>
    ${selected ? html`<section class="card stack"><label class="field">记到哪辆车
      <select class="input" data-vehicle>${ctx.vehicles.map(v => html`<option value="${v.id}" ${v.id === selected.id ? "selected" : ""}>${v.name}</option>`)}</select></label>
      <button class="btn btn-primary" data-new>记一笔</button></section>`
      : html`<p class="callout">没有缓存可记账的车辆。仍可导出或移除本机待同步记录。</p>`}
    <section class="stack" data-local-list></section></main>`);
  mountEntries($("[data-local-list]", app));
  $("[data-reconnect]", app).onclick = () => location.reload();
  const picker = $("[data-vehicle]", app);
  let reconnectAfterForm = false;
  async function add(kind) {
    const v = state.vehicles.find(v => v.id === +picker?.value);
    if (!v || lastOffline()?.user?.id !== ctx.user.id) return;
    state.vid = v.id;
    const { openRecordForm } = await import("./record-form.js");
    await openRecordForm({ vehicle: v, kind: kind || (v.has_fuel ? "fuel" : "charge") });
    if (reconnectAfterForm && !document.querySelector(".sheet-root")) location.reload();
  }
  if (selected) {
    $("[data-new]", app).onclick = () => add().catch(toastError);
    const shortcut = location.pathname.match(/^\/new\/(fuel|charge|expense|snapshot)\/?$/);
    if (shortcut) add(shortcut[1]).catch(toastError);
  }
  window.addEventListener("online", () => {
    if (!document.querySelector(".sheet-root")) location.reload();
    else { reconnectAfterForm = true; toast("网络已恢复；请先保存表单，再重新连接核对账号。"); }
  });
}
