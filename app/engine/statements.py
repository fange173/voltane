"""历史账单核对：现金/购买数量与库存模型各自对账；月账优先于包住它的年账。"""
from __future__ import annotations

from datetime import timedelta

DAY = timedelta(days=1)
FIELDS = ("fuel_l", "fuel_cents", "elec_kwh", "elec_cents")


def allocated(value, windows, start, end, scale=1):
    """从累计整数单位取差，拆月、拆年后仍守恒；不把差额摊回已结清的小账期。"""
    if not value or end < start or not windows:
        return 0
    total = sum((hi - lo).days + 1 for lo, hi in windows)
    before = through = 0
    for lo, hi in windows:
        length = (hi - lo).days + 1
        before += min(length, max(0, (start - lo).days))
        through += min(length, max(0, (end - lo).days + 1))
    units = round(value * scale)
    diff = units * through // total - units * before // total
    return diff if scale == 1 else diff / scale


def complement(start, end, covered):
    out = []
    pos = start
    for lo, hi in sorted(covered):
        if lo > end:
            break
        if hi < pos:
            continue
        if lo > pos:
            out.append((pos, lo - DAY))
        if hi >= end:
            return out
        pos = hi + DAY
    if pos <= end:
        out.append((pos, end))
    return out


def allocation(diff, field, start, end, *, inventory=False):
    value = (diff["_inventory"] if inventory else diff).get(field) or 0
    scale = 1 if field.endswith("cents") else (1000 if inventory else 100)
    events = diff["_adjustments"].get((field, inventory), ())
    residual = value - sum(q for _, q in events)
    return (allocated(residual, diff["_windows"].get(field, []), start, end, scale)
            + sum(q for day, q in events if start <= day <= end))


def _estimate_adjustments(delta, estimates, scale):
    """负补差只能冲减有来源的估算，不能平摊到无补能记录的日子。"""
    weights = [(day, weight) for day, weight in estimates if weight and weight > 0]
    total = sum(weight for _, weight in weights)
    if delta >= 0 or total <= 0:
        return []
    units = min(round(-delta * scale), round(total * scale))
    running = previous = 0
    result = []
    for day, weight in weights:
        running += weight
        cumulative = round(units * running / total)
        if cumulative > previous:
            result.append((day, (previous - cumulative) / scale))
        previous = cumulative
    return result


def inventory_overlaps(diff, field, lo, hi):
    value = diff["_inventory"].get(field) or 0
    if not value:
        return False
    events = diff["_adjustments"].get((field, True), ())
    return (any(lo <= day <= hi for day, _ in events)
            or (abs(value - sum(q for _, q in events)) >= .0005 and
                any(lo <= last and hi >= first for first, last in diff["_windows"][field])))


def summary_diffs(summaries, records, modeled, price_at):
    # 较短的总账锁定其日期；同区间旧数据以最近录入的一条为准。
    ordered = sorted(summaries, key=lambda s: (s.mode == "total", (s.end - s.start).days, -s.id))
    out, totals = {}, {key: [] for key in FIELDS}
    for s in ordered:
        rows = [r for r in records if s.start <= r.ts.date() <= s.end]
        d = {"mode": s.mode, "warnings": [], "_windows": {}, "_inventory": {}, "_covers": [], "_adjustments": {}}
        for key in FIELDS:
            fuel = key.startswith("fuel")
            energy = "fuel" if fuel else "elec"
            money = key.endswith("cents")
            attr = "cost_cents" if money else ("fuel_l" if fuel else "charge_kwh")
            group = [r for r in rows if r.kind == ("fuel" if fuel else "charge")]
            raw = sum(getattr(r, attr) or 0 for r in group)
            d["recorded_" + key] = round(raw, 2)
            total = getattr(s, key)
            if not money:
                cents = s.fuel_cents if fuel else s.elec_cents
                d[energy + "_estimated"] = False
                if total is None and cents:
                    # 金额推算的短账期数量不能反过来覆盖包含它的总账实量。
                    exact_parent = any(other is not s and other.mode == "total"
                                       and other.start <= s.start and s.end <= other.end
                                       and getattr(other, key) is not None for other in summaries)
                    if not exact_parent:
                        price = (s.fuel_price if fuel else s.elec_price) or price_at(energy, s.end)
                        if price:
                            total = cents / 100 / price
                            d[energy + "_estimated"] = True
            d[key] = None
            if total is None or s.end < s.start:
                continue
            windows = [(s.start, s.end)]
            cash_delta = balance_delta = total
            if s.mode == "total":
                nested = [(lo, hi) for lo, hi in totals[key] if lo <= s.end and s.start <= hi]
                if any(lo < s.start or hi > s.end or (lo == s.start and hi == s.end) for lo, hi in nested):
                    d["warnings"].append(key + "_overlap")
                    continue
                windows = complement(s.start, s.end, nested)
                # 已结清区间内的明细与差额、区间外的小票/实付，不能被外层账单减掉。
                def locked(day):
                    return any(lo <= day <= hi for lo, hi in nested)
                previous = sum(allocation(v, key, s.start, s.end) for v in out.values())
                firm = previous + sum(getattr(r, attr) or 0 for r in group if money or
                                      attr not in r.estimated_fields or locked(r.ts.date()))
                if total + 0.005 < firm:
                    d["warnings"].append(energy + "_negative")
                target = max(total, firm)
                cash_delta = target - raw - previous
                if not money:
                    used = sum(modeled.get(r.id, getattr(r, attr)) or 0 for r in group)
                    previous_inv = sum(allocation(v, key, s.start, s.end, inventory=True) for v in out.values())
                    balance_delta = target - used - previous_inv
                if windows and not money:
                    eligible = [r for r in group if not locked(r.ts.date()) and (
                        getattr(r, attr) is None or attr in r.estimated_fields)]
                    for inventory, val, scale in ((False, cash_delta, 100), (True, balance_delta, 1000)):
                        estimates = [(r.ts.date(), modeled.get(r.id) if inventory else getattr(r, attr))
                                     for r in eligible]
                        d["_adjustments"][key, inventory] = _estimate_adjustments(val, estimates, scale)
                if not windows and abs(cash_delta) > 0.005:
                    d["warnings"].append(key + "_overlap")
                totals[key].append((s.start, s.end))
                d["_covers"].append(key)
            d["_windows"][key] = windows
            d[key] = (round(cash_delta) if money else round(cash_delta, 2)) if windows else 0
            if not money:
                d["_inventory"][key] = round(balance_delta, 3) if windows else 0
        out[s.id] = d
    return out
