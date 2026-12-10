/* 表单交互：名称、单位、输入错误与固定操作区。 */
let serial = 0;
function uid(el, prefix) {
  if (!el.id) el.id = prefix + (++serial);
  return el.id;
}
function describe(input, el) {
  const ids = new Set((input.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean));
  ids.add(uid(el, "vt-desc-"));
  input.setAttribute("aria-describedby", [...ids].join(" "));
}
export function labelFields(root) {
  for (const group of root.querySelectorAll(".field")) {
    const label = group.querySelector(":scope > label");
    if (!label || label.htmlFor) continue;
    const input = group.querySelector("input.input:not([type=hidden]),textarea,select");
    if (!input || input.closest(".field") !== group) continue;
    if (label.control && label.control !== input && /^(INPUT|SELECT|TEXTAREA)$/.test(label.control.tagName)) continue;
    label.htmlFor = uid(input, "vt-field-");
  }
  for (const input of root.querySelectorAll("input.input, textarea.input, select.input")) {
    const wrap = input.closest(".input-wrap");
    const name = wrap?.querySelector(".ins-name");
    if (name) input.setAttribute("aria-label", name.textContent.trim());
    if (input.hasAttribute("data-lit")) input.setAttribute("aria-label", "油表读数（升）");
    const unit = wrap?.querySelector(".unit");
    if (unit) describe(input, unit);
    const hint = input.closest(".field")?.querySelector(":scope > .hint");
    if (hint) describe(input, hint);
  }
}
export function clearProblem(form, ctx) {
  for (const el of form.querySelectorAll("[data-field-error]")) {
    const input = form.querySelector('[aria-invalid="true"]');
    if (input) {
      const ids = (input.getAttribute("aria-describedby") || "").split(/\s+/).filter(k => k && k !== el.id);
      if (ids.length) input.setAttribute("aria-describedby", ids.join(" ")); else input.removeAttribute("aria-describedby");
      input.removeAttribute("aria-invalid");
    }
    el.remove();
  }
  ctx.foot.querySelector("[data-save-error]")?.remove();
}
export function showProblem(form, ctx, message, input = null) {
  clearProblem(form, ctx);
  const note = document.createElement("p");
  note.className = "form-error save-feedback";
  note.textContent = message;
  if (!input) {
    note.dataset.saveError = "";
    note.setAttribute("role", "alert");
    ctx.foot.prepend(note);
    return;
  }
  for (let block = input.parentElement; block && block !== form; block = block.parentElement) {
    if (block.tagName === "DETAILS") block.open = true;
  }
  const field = input.closest(".field") || input.parentElement;
  // A percentage or hidden bars field can be represented by the visible litre input or buttons.
  if (!input.getClientRects().length || input.type === "hidden") {
    input = [...field.querySelectorAll("input:not([type=hidden]),button,select,textarea")]
      .find(e => !e.disabled && e.getClientRects().length) || input;
  }
  note.dataset.fieldError = "";
  field.append(note);
  input.setAttribute("aria-invalid", "true");
  describe(input, note);
  input.focus({preventScroll:true});
  field.scrollIntoView({block:"center",behavior:"instant"});
}
export function updateTimeLabel(form, format) {
  const el = form.querySelector("[data-time-value]");
  if (el && form.occurred_at) el.textContent = format(form.occurred_at.value, {time:true});
}
export function wireAmountMode(form) {
  const b = form.querySelector("[data-amount-mode]");
  if (!b || !form.amount) return;
  b.onclick = () => {
    const expr = form.amount.inputMode !== "text";
    form.amount.inputMode = expr ? "text" : "decimal";
    b.setAttribute("aria-pressed", String(expr));
    b.textContent = expr ? "改用数字键盘" : "用算式输入金额";
    form.amount.focus();
  };
}
