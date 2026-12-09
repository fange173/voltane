/* 首页微型趋势图；不引入统计页坐标系与大图组件。 */
const css = (name) => `var(--${name})`;

/** 迷你折线（首页卡片里），返回 SVG 字符串。 */
export function sparkline(values, { color = "brand", w = 120, h = 36, hollow = [] } = {}) {
  const vals = values.filter((v) => v != null);
  if (vals.length < 2) return "";
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const span = hi - lo || 1;
  const pts = values.map((v, i) => [
    (i / (values.length - 1)) * (w - 6) + 3,
    h - 4 - ((v - lo) / span) * (h - 8),
  ]);
  const d = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const area = d + ` L${pts[pts.length - 1][0].toFixed(1)} ${h} L${pts[0][0].toFixed(1)} ${h} Z`;
  const last = pts[pts.length - 1];
  const id = "sg" + Math.random().toString(36).slice(2, 8);
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none">
    <defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stop-color="${css(color)}" stop-opacity=".28"/><stop offset="1" stop-color="${css(color)}" stop-opacity="0"/></linearGradient></defs>
    <path d="${area}" fill="url(#${id})"/>
    <path d="${d}" fill="none" stroke="${css(color)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    ${pts.map((p, i) => (hollow[i] ? `<circle cx="${p[0]}" cy="${p[1]}" r="2.2" fill="var(--surface-1)" stroke="${css(color)}" stroke-width="1.5"/>` : "")).join("")}
    ${hollow[pts.length - 1] ? "" : `<circle cx="${last[0]}" cy="${last[1]}" r="3" fill="${css(color)}"/>`}</svg>`;
}

/** 首页迷你折线交互提示：触摸/悬停显示对应分段日期与能耗数值。 */
export function bindSparkTooltip(box, points, unit) {
  if (!box || !points || points.length < 2) return;
  const svg = box.querySelector("svg.spark");
  if (!svg) return;
  let tip = box.querySelector(".spark-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "spark-tip hidden";
    box.appendChild(tip);
  }
  const show = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (points.length - 1));
    const p = points[idx];
    if (!p || p.per100 == null) return;
    const day = p.ts ? p.ts.slice(5, 10) : `#${idx + 1}`;
    tip.textContent = `${day} · ${Number(p.per100).toFixed(1)} ${unit}/100km`;
    tip.classList.remove("hidden");
    const px = rect.left - box.getBoundingClientRect().left + (idx / (points.length - 1)) * rect.width;
    const hw = (tip.offsetWidth || 90) / 2;
    tip.style.left = `${Math.max(hw, Math.min(box.clientWidth - hw, px))}px`;
  };
  const hide = () => tip.classList.add("hidden");
  svg.addEventListener("pointermove", (e) => show(e.clientX));
  svg.addEventListener("pointerdown", (e) => show(e.clientX));
  svg.addEventListener("pointerleave", hide);
  svg.addEventListener("pointercancel", hide);
}
