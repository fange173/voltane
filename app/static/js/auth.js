/* auth.js — 登录页、未登录时的邀请注册页 */
import { icon } from "./icons.js";
import { setLoading } from "./ui.js";
import { $, api, html, raw } from "./util.js";

export function loginPage(onDone, { code = null } = {}) {
  const app = $("#app");
  app.innerHTML = String(html`<div class="auth-page"><div class="auth-card">
    <div class="auth-brand"><img src="/static/icon.svg" alt=""><h1>油电簿</h1><p>一车两能，一本算清</p></div>
    <div id="invite-box"></div>
    <form class="card stack" id="login-form" novalidate>
      <div class="field"><label for="lu">用户名</label><input class="input" id="lu" name="username" autocomplete="username" required></div>
      <div class="field"><label for="lp">密码</label><input class="input" id="lp" name="password" type="password" autocomplete="current-password" required></div>
      <label class="mini-check"><input type="checkbox" name="remember" checked> 记住登录（90 天）</label>
      <div class="form-error" role="alert"></div>
      <button class="btn btn-primary btn-block" type="submit">登 录</button>
    </form>
    <p class="tiny muted" style="text-align:center">账号由管理员创建，或通过车主分享的邀请链接注册</p>
  </div></div>`);
  const form = $("#login-form");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("button[type=submit]", form);
    setLoading(btn, true);
    try {
      const user = await api("/api/auth/login", { method: "POST", body: {
        username: form.username.value.trim(), password: form.password.value, remember: form.remember.checked } });
      // COOKIE_SECURE=true 时浏览器在 http 下不保存登录 Cookie，登录看起来没反应，这里明确提示
      if (user.cookie_secure && location.protocol === "http:") {
        $(".form-error", form).textContent = "服务端开启了 COOKIE_SECURE，只能通过 https 地址登录；局域网用 http 访问请把它改回 false";
        return;
      }
      let boot;
      try {
        boot = await api("/api/bootstrap", { headers: { "X-Voltane-Account": String(user.id) } });
      } catch (error) {
        if (error.status !== 401) throw error;
        $(".form-error", form).textContent = "登录成功，但浏览器没有保存登录状态，请检查是否通过 https 访问，或浏览器是否禁用了 Cookie";
        return;
      }
      await onDone(boot.user, { vehicles: boot.vehicles });
    } catch (ex) {
      $(".form-error", form).textContent = ex.message;
    } finally {
      setLoading(btn, false);
    }
  });
  if (code) inviteBox(code, onDone);
  if (!code && !matchMedia("(any-pointer: coarse)").matches) form.username?.focus();
}

async function inviteBox(code, onDone) {
  let p;
  try {
    p = await api(`/api/invites/${code}`);
  } catch (e) {
    $("#invite-box").innerHTML = String(html`<div class="callout warn">${e.message}</div>`);
    return;
  }
  const box = $("#invite-box");
  box.innerHTML = String(html`<div class="callout" data-invitation></div>
    ${p.allow_signup ? html`<form class="card stack" id="signup-form" novalidate style="margin-bottom:12px">
      <div class="field"><label for="invite-name">用户名</label><input id="invite-name" class="input" name="username" autocomplete="username" placeholder="字母、数字、下划线"></div>
      <div class="field"><label for="invite-nick">昵称</label><input id="invite-nick" class="input" name="display_name" placeholder="家人怎么称呼你"></div>
      <div class="field"><label for="invite-pass">密码（至少 6 位）</label><input id="invite-pass" class="input" type="password" name="password" autocomplete="new-password"></div>
      <div class="form-error" role="alert"></div><button class="btn btn-primary btn-block" type="submit">注册并加入</button>
      <a class="link-btn" href="#lu">已有账号？登录</a></form>` : ""}`);
  const inviteHelp = p.allow_signup ? "" : "请先登录。";
  const invitation = $("[data-invitation]", box);
  invitation.innerHTML = icon("car", 18);
  const message = document.createElement("span");
  const inviter = document.createElement("b");
  inviter.textContent = p.inviter;
  message.append(inviter, ` 邀请你以「${p.role_label}」加入「${p.vehicle_name}」。${inviteHelp}`);
  invitation.append(message);
  const f = $("#signup-form");
  if (!f) return;
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("button[type=submit]", f);
    setLoading(btn, true);
    try {
      const user = await api("/api/auth/signup", { method: "POST", body: { code, username: f.username.value.trim(), password: f.password.value, display_name: f.display_name.value.trim() } });
      onDone(user, { joined: true });
    } catch (ex) {
      $(".form-error", f).textContent = ex.message;
    } finally {
      setLoading(btn, false);
    }
  });
}
