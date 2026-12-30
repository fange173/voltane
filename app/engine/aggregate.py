"""
aggregate.py — 按时间范围汇总：里程、花费、能耗（按里程加权）、粗略口径与首页回退
"""
from __future__ import annotations

from bisect import bisect_left
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Optional

from app.engine.ledger import COMBINED_SOC_ERR_PCT, EST_QTY_ERR, MAX_REL_ERR, Ledger, addition_error, interval_issue, is_energy_rec, metered_full_cycle, point_added, stock_delta
from app.engine.statements import allocation, complement
from app.engine.types import IDLE_MIN_DAYS, Segment, worse

# 粗略口径至少需要的里程
ROUGH_MIN_KM = 100.0


# 按期间摊销的费用分类（每公里总成本用）；没填期间时按一年
AMORTIZE_CATS = ("insurance",)
AMORTIZE_DAYS = 365


@dataclass
class Exp:
    id: int
    category: str
    ts: datetime
    amount_cents: int
    odo: Optional[float] = None
    period_start: Optional[date] = None
    period_end: Optional[date] = None


def _d(x) -> date:
    return x.date() if isinstance(x, datetime) else x


# ---------- 里程 ----------


def odo_observations(led: Ledger, expenses: list[Exp]) -> list[tuple]:
    obs = [(p.ts, p.odo) for p in led.points if not p.odo_estimated]
    obs += [(e.ts, e.odo) for e in expenses if e.odo is not None]
    return sorted(obs)


def period_observations(led: Ledger, expenses: list[Exp], initial_odo=None) -> tuple:
    """汇总里程只参与周期报表，不伪装成表单、提醒或能耗段中的实测记录。"""
    obs = odo_observations(led, expenses)
    openings = set()
    for sm in sorted(led.summaries, key=lambda s: ((s.end - s.start).days, -s.id)):
        if (sm.start_odo is None or sm.end_odo is None or sm.end_odo < sm.start_odo
                or sm.end < sm.start or sm.end == date.max):
            continue
        pair = [(datetime.combine(sm.start, datetime.min.time()), sm.start_odo),
                (datetime.combine(sm.end + timedelta(days=1), datetime.min.time()), sm.end_odo)]
        if all(not any((t <= ts and value > val) or (t >= ts and value < val)
                       for t, value in obs) for ts, val in pair):
            openings.add(pair[0])
            obs.extend(point for point in pair if point not in obs)
    obs.sort()
    # 已有独立的期初表读数，不能把提车至期初的里程也灌进本期。
    return obs, None if obs and obs[0] in openings else initial_odo


def _odo_at(obs: list[tuple], t: datetime, initial_odo: Optional[float]) -> float:
    """t 时刻的里程：在前后两次观测之间按时间线性插值；早于第一次观测时用初始里程。"""
    first_t, first_o = obs[0]
    if t <= first_t:
        return initial_odo if (initial_odo is not None and initial_odo <= first_o) else first_o
    # (t,) sorts before all observations at t, preserving the first duplicate on an exact hit.
    i = bisect_left(obs, (t,))
    if i == len(obs):
        return obs[-1][1]
    prev_t, prev_o = obs[i - 1]
    ot, oo = obs[i]
    span = (ot - prev_t).total_seconds()
    return prev_o + (oo - prev_o) * ((t - prev_t).total_seconds() / span if span > 0 else 1)


def _mono(obs: list[tuple]) -> list[tuple]:
    """里程按时间取累计最大值，避免录错的回退把结果算成负数。"""
    mono = []
    top = None
    for t, o in obs:
        top = o if top is None else max(top, o)
        mono.append((t if isinstance(t, datetime) else datetime.combine(t, datetime.min.time()), top))
    return mono


def mileage(obs: list[tuple], d0: date, d1: date, initial_odo: Optional[float] = None) -> float:
    """范围内行驶的里程。两次记录之间的里程按天数平均分摊，补录前的长时间空档不会全算进某一个月。"""
    if not obs:
        return 0.0
    mono = _mono(obs)
    t0 = datetime.combine(d0, datetime.min.time())
    t1 = datetime.combine(d1 + timedelta(days=1), datetime.min.time())
    return round(max(_odo_at(mono, t1, initial_odo) - _odo_at(mono, t0, initial_odo), 0.0), 1)


def mileage_known(obs: list[tuple], d0: date, d1: date, initial_odo=None) -> bool:
    """周期与两个实测时点之间有交集，或首个读数在期内且比独立初始里程大。"""
    if not obs:
        return False
    first, last = obs[0][0], obs[-1][0]
    lo = datetime.combine(d0, datetime.min.time())
    hi = datetime.combine(d1 + timedelta(days=1), datetime.min.time())
    return (max(lo, first) < min(hi, last)
            or (initial_odo is not None and initial_odo < obs[0][1] and lo <= first < hi))


def latest_odo(obs: list[tuple]) -> Optional[float]:
    return max((o for _, o in obs), default=None)


def avg_daily_km(obs: list[tuple], today: date, days: int = 60) -> Optional[float]:
    """最近 days 天的日均里程；数据跨度不足 7 天时返回 None。"""
    recent = [(t, o) for t, o in obs if today - timedelta(days=days) <= _d(t) <= today]
    if len(recent) < 2:
        return None
    span_days = (_d(recent[-1][0]) - _d(recent[0][0])).days
    if span_days < 7:
        return None
    km = max(o for _, o in recent) - min(o for _, o in recent)
    return round(km / span_days, 1)


# ---------- 能耗汇总 ----------


def _fracs(s: Segment, d0: Optional[date], d1: Optional[date], mono: Optional[list]) -> tuple:
    """段落在 [d0, d1] 内的比例：(按里程, 按时间)。跨范围的段按段内里程插值分摊，静置部分按天数分摊；
    没有里程观测时按段结束日整段归属。"""
    if d0 is None and d1 is None:
        return 1.0, 1.0
    lo = datetime.combine(d0, datetime.min.time()) if d0 else s.start_ts
    hi = datetime.combine(d1 + timedelta(days=1), datetime.min.time()) if d1 else s.end_ts
    if mono is None:
        d = s.end_ts.date()
        inside = 1.0 if ((d0 is None or d >= d0) and (d1 is None or d <= d1)) else 0.0
        return inside, inside
    a, b = max(lo, s.start_ts), min(hi, s.end_ts)
    total = (s.end_ts - s.start_ts).total_seconds()
    if total <= 0:
        inside = 1.0 if lo <= s.end_ts < hi else 0.0
        return inside, inside
    if b <= a:
        return 0.0, 0.0
    f_time = (b - a).total_seconds() / total
    o0, o1 = _odo_at(mono, s.start_ts, None), _odo_at(mono, s.end_ts, None)
    if o1 - o0 >= 1:
        f_km = min(max((_odo_at(mono, b, None) - _odo_at(mono, a, None)) / (o1 - o0), 0.0), 1.0)
    else:
        f_km = f_time
    return f_km, f_time


def _pack(amount, distance, quality, err) -> dict:
    resolved = amount >= -0.0005
    per100 = max(amount, 0) / distance * 100 if distance >= 1 and resolved else None
    return {
        "amount": round(max(0, amount), 2) if resolved else None,
        "net_amount": round(amount, 2),  # 含对账差的有符号余额，不把负数当耗能率
        "distance": round(distance, 1),
        "per100": round(per100, 2) if per100 is not None else None,
        "quality": quality if resolved else "D",
        "err100": round(err / distance * 100, 2) if (err and distance >= 1) else None,
    }


def _joins(segs, d0=None, d1=None):
    """只合并真正共享补能时点的有效段；补差归该次交易的日期。"""
    starts = {s.start_id: s for s in segs if s.valid}
    for left in segs:
        right = starts.get(left.end_id)
        day = left.end_ts.date()
        if left.valid and right is not None and (not d0 or d0 <= day) and (not d1 or day <= d1):
            yield left, right


def energy_totals(segs: list[Segment], d0: Optional[date] = None, d1: Optional[date] = None,
                  obs: Optional[list] = None) -> dict:
    """行驶（不含静置和排除段）/ 静置 / 综合 三种口径，按里程加权。
    标成静置但有里程的段：估算的行驶部分进行驶口径（排除时不进），其余进静置。"""
    drive = [0.0, 0.0, "A", 0.0, 0]
    idle = [0.0, 0.0, "A", 0.0, 0]
    allv = [0.0, 0.0, "A", 0.0, 0]
    idle_days = daily_idle = measured_idle = estimated_idle = parking_balance = 0.0
    unresolved_idle = idle_balance_conflicts = 0
    mono = _mono(obs) if obs else None

    def add(t, amount, dist, quality, err):
        t[0] += amount
        t[1] += dist
        t[2] = worse(t[2], quality)
        t[3] += err
        t[4] += 1

    for s in segs:
        if not s.valid and not s.idle_balance_conflict:
            continue
        f_km, f_t = _fracs(s, d0, d1, mono)
        if f_km <= 0 and f_t <= 0:
            continue
        if s.kind == "idle":
            unresolved_idle += s.idle_capped
            idle_balance_conflicts += s.idle_balance_conflict
            part = s.drive_part or 0.0
            f_drive = f_km if s.distance >= 1 else f_t
            attributed = s.attributed_idle
            if s.valid:
                add(allv, part * f_drive + s.idle_amount * f_t, s.distance * f_drive, s.quality, (s.err or 0) * f_t)
                if s.idle_soc_required:
                    parking_balance += (s.amount - (attributed or 0)) * f_t
            if attributed is not None:
                err = s.idle_soc.err if s.idle_soc_required else s.err or 0
                add(idle, attributed * f_t, 0.0, s.quality, err * f_t)
                if s.distance < 1:
                    measured_idle += attributed * f_t
                    if s.days >= IDLE_MIN_DAYS:
                        daily_idle += attributed * f_t
                        idle_days += s.days * f_t
                else:
                    estimated_idle += attributed * f_t
            if s.drive_part is not None and not s.excluded and f_km > 0:
                add(drive, part * f_km, s.distance * f_km, worse(s.quality, "B"), 0.0)
            continue
        if f_km <= 0:
            continue
        share = s.amount * f_km
        quality = worse(s.quality, "B") if 0 < f_km < 1 else s.quality
        if s.subsegments:
            share, estimated = _located_energy(s, s.amount, f_km, d0, d1, mono,
                                              {part.end_id: part for part in s.subsegments})
            quality = worse(s.quality, "B") if estimated else s.quality
        add(allv, share, s.distance * f_km, quality, (s.err or 0) * f_km)
        if not s.excluded:
            add(drive, share, s.distance * f_km, quality, (s.err or 0) * f_km)
    # 只在两侧均实际覆盖时结算一次边界差；不可将充电桩与 SOC 的差额冒充哨兵损耗。
    reconciliation = {"drive": 0.0, "overall": 0.0}
    for left, right in _joins(segs, d0, d1):
        if not left.end_adjustment:
            continue
        reconciliation["overall"] += left.end_adjustment
        if not left.excluded and not right.excluded and left.kind != "idle" and right.kind != "idle":
            reconciliation["drive"] += left.end_adjustment
    out = {}
    for name, t in (("drive", drive), ("overall", allv)):
        t[0] += reconciliation[name]
        out[name] = _pack(t[0], t[1], t[2], t[3]) if t[4] or reconciliation[name] else None
        if out[name] is not None:
            out[name]["reconciliation"] = round(reconciliation[name], 3)
            if name == "overall" and abs(parking_balance) >= 0.0005:
                out[name]["parking_balance"] = round(parking_balance, 3)
    net_overall = allv[0] + reconciliation["overall"]
    out["idle"] = (
        {
            "amount": round(idle[0], 2),
            "days": round(idle_days, 1),
            "per_day": round(daily_idle / idle_days, 2) if idle_days > 0 else None,
            "measured_amount": round(measured_idle, 2),
            "estimated_amount": round(estimated_idle, 2),
            "unresolved_count": unresolved_idle,
            "balance_conflicts": idle_balance_conflicts,
            "share": (round(idle[0] / net_overall, 3)
                      if 0 < net_overall and idle[0] <= net_overall and not (unresolved_idle or idle_balance_conflicts)
                      else None),
            "count": idle[4],
        }
        if idle[4]
        else None
    )
    return out


def _located_energy(s, total, f_km, d0, d1, mono, by_end):
    """已闭合子段各自归期；只在剩余未覆盖里程（或时间）上分配余量。"""
    if d0 is None and d1 is None:
        return total, False
    if not by_end or mono is None or not s.record_ids:
        return total * f_km, 0 < f_km < 1
    ids = set(s.record_ids)
    known = inside = used_km = period_km = used_days = period_days = 0.0
    prev = None
    estimated = False
    for end_id in s.record_ids[1:]:
        child = by_end.get(end_id)
        if child is None or child.start_id not in ids:
            continue
        fk, ft = _fracs(child, d0, d1, mono)
        if prev and prev.end_id == child.start_id:
            known += prev.end_adjustment
            day = prev.end_ts.date()
            if (d0 is None or day >= d0) and (d1 is None or day <= d1):
                inside += prev.end_adjustment
        prev = child
        known += child.amount
        inside += ((child.drive_part or 0) * fk + child.idle_amount * ft
                   if child.kind == "idle" else child.amount * fk)
        estimated |= 0 < ft < 1 and child.amount != 0
        used_km += child.distance
        period_km += child.distance * fk
        used_days += child.days
        period_days += child.days * ft
    rest = total - known
    if known > total + 0.005:
        # 例如综合段只按购电估算，子段可能比它大；不能分配负的剩余耗电。
        return total * f_km, True
    if abs(rest) < 0.005 and known > 0:
        return inside * total / known, estimated
    remaining_km = s.distance - used_km
    if remaining_km > 0.05:
        share = (s.distance * f_km - period_km) / remaining_km
    elif s.days - used_days > 1e-8:
        ft = _fracs(s, d0, d1, mono)[1]
        share = (s.days * ft - period_days) / (s.days - used_days)
    else:
        share = f_km
    return inside + rest * min(1, max(share, 0)), estimated or (rest != 0 and 0 < share < 1)


def combined_totals(segs: list[Segment], d0=None, d1=None, kwh_per_l: float = 8.9,
                    obs: Optional[list] = None, elec_segments: Optional[list[Segment]] = None) -> Optional[dict]:
    fuel = elec = dist = 0.0
    cost = 0.0
    cost_ok = True
    quality = "A"
    n = 0
    mono = _mono(obs) if obs else None
    by_end = {part.end_id: part for el in elec_segments or () if el.valid
              for part in (el.subsegments if el.subsegments and el.kind != "idle" else [el])}
    for s in segs:
        if s.status != "ok" or s.elec_kwh is None or s.excluded:
            continue
        f, f_time = _fracs(s, d0, d1, mono)
        if f_time <= 0:
            continue
        kwh, allocated_estimate = _located_energy(s, s.elec_kwh, f, d0, d1, mono, by_end)
        if f <= 0 and abs(kwh) < 1e-9:
            continue
        fuel += s.amount * f
        elec += kwh
        dist += s.distance * f
        quality = worse(quality, worse(s.quality, "B") if allocated_estimate else s.quality)
        if s.cost_cents is None:
            cost_ok = False
        else:
            # 对每段的累计分取差，任何分月切法相加都等于整段金额。
            def cumulative_cost(km_fraction, electricity):
                raw = s.cost_cents * km_fraction
                if s.elec_cost_cents is not None and s.elec_kwh > 0:
                    raw += s.elec_cost_cents * (electricity / s.elec_kwh - km_fraction)
                return raw

            before = 0.0
            if d0 and d0 > s.start_ts.date():
                last = d0 - timedelta(days=1)
                prev_f, _ = _fracs(s, None, last, mono)
                prev_kwh, _ = _located_energy(s, s.elec_kwh, prev_f, None, last, mono, by_end)
                before = cumulative_cost(prev_f, prev_kwh)
            cost += round(round(before + cumulative_cost(f, kwh), 8)) - round(round(before, 8))
        n += 1
    fuel_adj = electric_adj = 0.0
    for left, right in _joins(segs, d0, d1):
        if left.excluded or right.excluded or not (left.end_adjustment or left.elec_end_adjustment):
            continue
        fuel_adj += left.end_adjustment
        electric_adj += left.elec_end_adjustment
        if left.end_adjustment_cents is None:
            cost_ok = False
        else:
            cost += left.end_adjustment_cents
    if not (n or fuel_adj or electric_adj):
        return None
    fuel += fuel_adj
    elec += electric_adj
    resolved = elec >= -0.0005 and fuel >= -0.0005
    cost_ok = cost_ok and resolved and cost >= 0
    return {
        "fuel_l": round(max(0, fuel), 2) if fuel >= -0.0005 else None,
        "fuel_reconciliation_l": round(fuel_adj, 3),
        "elec_reconciliation_kwh": round(electric_adj, 3),
        "elec_net_kwh": round(elec, 2),
        "elec_kwh": round(max(0, elec), 2) if resolved else None,
        "fuel_per100": round(max(0, fuel) / dist * 100, 2) if fuel >= -0.0005 and dist >= 1 else None,
        "elec_per100": round(max(0, elec) / dist * 100, 2) if resolved and dist >= 1 else None,
        "equiv_per100": round((fuel + max(0, elec) / kwh_per_l) / dist * 100, 2) if resolved and dist >= 1 else None,
        "elec_share": round(elec / (elec + fuel * kwh_per_l), 3) if resolved and (elec + fuel) > 0 else None,
        "cost_cents": round(cost) if cost_ok else None,
        "cost_per_km": round(cost / 100 / dist, 3) if cost_ok and dist >= 1 else None,
        "distance": round(dist, 1),
        "quality": quality if resolved else "D",
        "count": n,
    }


def segment_dict(s: Segment, kwh_per_l: float = 8.9) -> dict:
    d = {
        "energy": s.energy,
        "start_id": s.start_id,
        "end_id": s.end_id,
        "start_ts": s.start_ts.isoformat(timespec="minutes"),
        "end_ts": s.end_ts.isoformat(timespec="minutes"),
        "start_odo": s.start_odo,
        "end_odo": s.end_odo,
        "distance": s.distance,
        "days": round(s.days, 2),
        "amount": s.amount,
        "err": s.err,
        "per100": round(s.per100, 2) if s.per100 is not None else None,
        "err100": round(s.err / s.distance * 100, 2) if (s.err and s.distance >= 1) else None,
        "per_day": s.idle_per_day,
        "idle_soc_required": s.idle_soc_required,
        "idle_balance_conflict": s.idle_balance_conflict,
        "duration_minutes": round(s.days * 1440),
        "may_include_parking": s.energy == "elec" and s.kind != "idle" and s.days >= 2 and s.distance <= 5 * s.days,
        "anchor": s.anchor,
        "idle_amount": round(s.attributed_idle, 2) if s.kind == "idle" and s.attributed_idle is not None else None,
        "drive_part": round(s.drive_part, 2) if s.drive_part is not None else None,
        "idle_capped": s.idle_capped,
        "drive_base100": round(s.drive_base100, 2) if s.drive_base100 is not None else None,
        "quality": s.quality,
        "status": s.status,
        "kind": s.kind,
        "tag": s.tag,
        "excluded": s.excluded,
        "anomaly": s.anomaly,
        "cost_cents": s.cost_cents,
        "cost_per_km": round(s.cost_cents / 100 / s.distance, 3) if (s.cost_cents is not None and s.distance >= 1) else None,
        "record_ids": s.record_ids,
    }
    if s.subsegments:
        d["subsegments"] = [
            {"start_ts": p.start_ts.isoformat(timespec="minutes"), "end_ts": p.end_ts.isoformat(timespec="minutes"),
             "distance": p.distance, "amount": p.amount, "per100": round(p.per100, 2) if p.per100 is not None else None}
            for p in s.subsegments
        ]
        # 父段重算会包含中间补能差，也可能改用满到满的桩表口径。
        balance = round(sum(p.end_adjustment for p in s.subsegments[:-1]), 3)
        remainder = round(s.amount - sum(p.amount for p in s.subsegments) - balance, 3)
        d["subsegment_balance"] = balance
        d["subsegment_remainder"] = remainder
    if s.energy == "combined":
        dist = s.distance
        d["elec_kwh"] = s.elec_kwh
        d["elec_err"] = s.elec_err
        d["elec_quality"] = s.elec_quality
        d["elec_per100"] = round(s.elec_kwh / dist * 100, 2) if (s.valid and s.elec_kwh is not None and dist >= 1) else None
        d["equiv_per100"] = None
        d["elec_share"] = None
        if s.status == "ok" and s.amount is not None and s.elec_kwh is not None and dist >= 1:
            d["equiv_per100"] = round((s.amount + s.elec_kwh / kwh_per_l) / dist * 100, 2)
            tot = s.elec_kwh + s.amount * kwh_per_l
            d["elec_share"] = round(s.elec_kwh / tot, 3) if tot > 0 else None
    return d


# ---------- 粗略口径（C） ----------


def rough(led: Ledger, energy: str, start_idx: int, end_idx: Optional[int] = None) -> Optional[dict]:
    """长期口径：起点存量 − 终点存量 + 期间全部补能（含汇总补差）。两端存量未知时只用补能总量。"""
    pts = led.points
    real = [i for i, p in enumerate(pts) if not p.odo_estimated]
    if end_idx is None:
        # 优先取最后一个知道存量的时点作为终点，误差更小
        known = [i for i in real if i > start_idx and stock_delta(pts[start_idx], pts[i], energy) is not None]
        end_idx = known[-1] if known else (real[-1] if real else None)
    if end_idx is None or end_idx <= start_idx:
        return None
    a, b = pts[start_idx], pts[end_idx]
    issue = interval_issue(pts, start_idx, end_idx, energy)
    if issue == "odo_conflict":
        return None
    key = "fuel_l" if energy == "fuel" else "elec_kwh"
    first_day = a.ts.date() + timedelta(days=a.ts.time() != datetime.min.time())
    last_day = b.ts.date() - timedelta(days=b.ts.time() != datetime.max.time())
    # 只有完全位于端点之间、数量明确且不矛盾的日历总账才能解释缺口；
    # 外层账单的比例分摊和仅由金额推算的量都不是漏记已补齐的证据。
    settled_bills = [sm for sm in led.summaries if sm.mode == "total"
                     and first_day <= sm.start <= sm.end <= last_day and getattr(sm, key) is not None
                     and key in led.summary_diffs[sm.id]["_covers"]
                     and not any(w.startswith(energy) for w in led.summary_diffs[sm.id]["warnings"])]
    settled = [(sm.start, sm.end) for sm in settled_bills]
    reconciled = False
    if issue == "missed":
        prev_ts = a.ts
        for pt in pts[start_idx + 1:end_idx + 1]:
            if not is_energy_rec(pt.rec, energy):
                continue
            if pt.rec.missed_before:
                end_day = pt.ts.date() - timedelta(days=pt.ts.time() == datetime.min.time())
                if end_day < prev_ts.date() or complement(prev_ts.date(), end_day, settled):
                    return None
                surplus = sum(allocation(led.summary_diffs[sm.id], key, prev_ts.date(), end_day,
                                         inventory=True) for sm in settled_bills)
                if surplus <= 0:
                    return None  # 总账只确认了已记数量，不能反证明确漏记的补能为零。
                reconciled = True
            prev_ts = pt.ts
    distance = b.odo - a.odo
    if distance < 1:
        return None
    la = a.levels(energy)[1]
    lb = b.levels(energy)[0]
    delta = stock_delta(a, b, energy)
    stocks_known = delta is not None
    added = sum_err = 0.0
    metered = modeled = statement_delta = 0.0
    has_quantity = False
    # 库存平衡止于终点补能前；只按补能量粗估时则含终点这一次。
    for p in pts[start_idx + 1:end_idx if stocks_known else end_idx + 1]:
        if not is_energy_rec(p.rec, energy):
            continue
        qty = point_added(p, energy)
        if qty is None and any(lo <= p.ts.date() <= hi for lo, hi in settled):
            reconciled = True
            continue  # 发票的补差包含这笔；不能再按明细计算
        if qty is None or qty < 0:
            return None
        entry_err, inferred = addition_error(p, energy)
        sum_err += entry_err
        if inferred:
            modeled += qty
        else:
            metered += qty
        added += qty
        has_quantity = True
    d0, d1 = a.ts.date(), b.ts.date()
    for s in led.summaries:
        if d0 <= s.end and s.start <= d1:
            d = led.summary_diffs.get(s.id, {})
            if d.get(key) is None:
                continue
            q = allocation(d, key, d0, d1, inventory=True)
            added += q
            statement_delta += q
            has_quantity = True
            if d.get(energy + "_estimated"):
                sum_err += abs(q) * EST_QTY_ERR
    if stocks_known:
        full_cycle = metered_full_cycle(a, b, energy) or (
            energy == "fuel" and a.rec.fuel_full and b.rec.fuel_full and b.rec.fuel_l is not None
            and "fuel_l" not in b.rec.estimated_fields)
        if full_cycle:
            # 满到满展示为“期间含终点的小票 + 零库存修正”，而不是把终点小票称为库存。
            metered += delta
            added += delta
            delta = 0.0
        amount = delta + added
        err = sum_err if full_cycle else la.err + lb.err + sum_err
    elif has_quantity:
        amount = added
        err = None
    else:
        return None
    if amount < 0 and (not err or -amount > err):
        return None
    below_resolution = bool(stocks_known and err and amount <= err + 1e-9)
    range_only = bool(below_resolution or (stocks_known and err and err > amount * MAX_REL_ERR + 1e-9))
    return {
        "amount": round(amount, 2),
        "distance": round(distance, 1),
        "per100": None if range_only else round(amount / distance * 100, 2),
        "range_only": range_only,
        "below_resolution": below_resolution,
        "stocks_known": stocks_known,
        "statement_reconciled": reconciled,
        "added": round(added, 2),
        "metered_added": round(metered, 3),
        "modeled_added": round(modeled, 3),
        "statement_adjustment": round(statement_delta, 3),
        "stock_delta": round(delta, 2) if stocks_known else None,
        "err100": round(err / distance * 100, 2) if err else None,
        "low100": round(max(amount - err, 0) / distance * 100, 2) if err else None,
        "high100": round(max(amount + err, 0) / distance * 100, 2) if err else None,
        "quality": "C",
        "from_ts": a.ts.isoformat(timespec="minutes"),
        "to_ts": b.ts.isoformat(timespec="minutes"),
        "start_id": a.id,
        "end_id": b.id,
        "end_odo": b.odo,
    }


def _tag_index(led: Ledger, tag: str) -> Optional[int]:
    for i, p in enumerate(led.points):
        if p.rec.kind == "snapshot" and p.rec.snapshot_tag == tag and not p.odo_estimated:
            return i
    return None


def _first_real(led: Ledger) -> Optional[int]:
    return next((i for i, p in enumerate(led.points) if not p.odo_estimated), None)


def ledger_start_index(led: Ledger) -> Optional[int]:
    i = _tag_index(led, "ledger_start")
    return i if i is not None else _first_real(led)


def delivery_index(led: Ledger) -> Optional[int]:
    i = _tag_index(led, "delivery")
    return i if i is not None else _first_real(led)


def _crosses_excluded(led: Ledger, energy: str, start_id: int, end_id: int) -> bool:
    indices = led.point_index()
    start, end = indices[start_id], indices[end_id]
    segs = {"fuel": led.fuel_segments, "elec": led.elec_segments, "combined": led.combined_segments}[energy]
    return any(s.excluded and indices[s.start_id] < end and indices[s.end_id] > start for s in segs)


def ledger_fuel_range(led: Ledger) -> Optional[dict]:
    """正式建账区间不足以报告单值时给出范围；不恢复已手动排除的段。"""
    li = ledger_start_index(led)
    if li is None:
        return None
    r = rough(led, "fuel", li)
    if r and r["range_only"] and not _crosses_excluded(led, "fuel", r["start_id"], r["end_id"]):
        return r
    return None


def rough_best(led: Ledger, energy: str, *, respect_exclusions: bool = False) -> Optional[dict]:
    """在「记账期」和「提车至今」两个口径里取相对误差更小的；误差未知按 30% 计，同分取里程长的。"""
    li, di = ledger_start_index(led), delivery_index(led)
    cands = []
    for idx, scope in ((li, "ledger"), (di, "delivery")):
        if idx is None or any(c[1] == idx for c in cands):
            continue
        r = rough(led, energy, idx)
        if (r and r["per100"] is not None and r["distance"] >= ROUGH_MIN_KM
                and (not respect_exclusions or not _crosses_excluded(led, energy, r["start_id"], r["end_id"]))):
            cands.append((r, idx, scope))
    if not cands:
        return None

    def score(c):
        r = c[0]
        rel = (r["err100"] / r["per100"]) if (r["err100"] and r["per100"]) else 0.3
        return (round(rel, 3), -r["distance"])

    best = min(cands, key=score)
    # 提车快照同时也是第一条记录时，两个口径是同一个起点，按「提车至今」显示
    scope = "delivery" if led.points[best[1]].rec.snapshot_tag == "delivery" else best[2]
    return {**best[0], "scope": scope}


# ---------- 首页「最近能耗」回退 ----------


def _hint_code(led: Ledger, energy: str, *, has_estimate: bool = False) -> str:
    recs = [p.rec for p in led.points]
    if not recs:
        return "need_start"
    segs = led.fuel_segments if energy == "fuel" else led.elec_segments
    if not has_estimate and segs and segs[-1].status in ("missed", "net_gain", "odo_conflict"):
        return segs[-1].status
    if not has_estimate and energy == "elec" and segs and segs[-1].status == "uncertain":
        return "below_soc_resolution"
    if energy == "fuel":
        if not has_estimate:
            for idx in {ledger_start_index(led), delivery_index(led)} - {None}:
                candidate = rough(led, energy, idx)
                if candidate and candidate["range_only"]:
                    return "below_gauge_resolution" if candidate["below_resolution"] else "gauge_range_only"
        if not any(r.kind == "fuel" and r.fuel_full for r in recs):
            return "need_full"
        return "need_second_full"
    if not any(r.soc_before is not None or r.soc_after is not None for r in recs):
        return "need_soc"
    return "need_more"


def latest_energy(led: Ledger, energy: str) -> dict:
    """A → B → C → D 逐级回退。纯电取最近 3 个 A 段按里程加权。"""
    segs = led.fuel_segments if energy == "fuel" else led.elec_segments
    usable = [s for s in segs if s.status == "ok" and s.kind == "drive" and not s.excluded and s.amount is not None]
    a_segs = [s for s in usable if s.quality == "A"]
    if a_segs:
        take = a_segs[-3:] if energy == "elec" else a_segs[-1:]
        amount = sum(s.amount for s in take) + sum(a.end_adjustment for a, _ in _joins(take))
        if amount < -0.0005:
            return {"quality": "D", "per100": None, "hint": "balance_conflict"}
        dist = sum(s.distance for s in take)
        return {
            "quality": "A",
            "per100": round(amount / dist * 100, 2),
            "distance": round(dist, 1),
            "segments": len(take),
            "end_ts": take[-1].end_ts.isoformat(timespec="minutes"),
            "cost_per_km": _cost_per_km(take),
        }
    b_segs = [s for s in usable if s.quality == "B"]
    if b_segs:
        s = b_segs[-1]
        return {
            "quality": "B",
            "per100": round(s.per100, 2),
            "err100": round(s.err / s.distance * 100, 2) if s.err else None,
            "distance": s.distance,
            "segments": 1,
            "end_ts": s.end_ts.isoformat(timespec="minutes"),
            "cost_per_km": _cost_per_km([s]),
        }
    r = rough_best(led, energy, respect_exclusions=True)
    if r:
        return {**r, "hint": "statement_reconciled" if r["statement_reconciled"] else _hint_code(led, energy, has_estimate=True)}
    return {"quality": "D", "per100": None, "hint": _hint_code(led, energy)}


def latest_pair(led: Ledger) -> Optional[dict]:
    """油电混动首页：油耗和电耗取同一区间，再给出折合油耗。
    优先最近一段精确综合段，其次最近一段综合段，最后用油耗粗略口径的同一区间算期间用电。"""
    kwh = led.params.kwh_per_l
    comb = [s for s in led.combined_segments
            if s.status == "ok" and s.kind == "drive" and s.distance >= 1 and not s.excluded and s.elec_kwh is not None]
    exact = [s for s in comb if s.quality == "A"]
    if exact or comb:
        return {**segment_dict((exact or comb)[-1], kwh), "scope": "segment"}
    f = rough_best(led, "fuel", respect_exclusions=True)
    if not f:
        return None
    if _crosses_excluded(led, "combined", f["start_id"], f["end_id"]):
        return None
    idx = led.point_index()
    e = rough(led, "elec", idx[f["start_id"]], idx[f["end_id"]])
    if not e or e["per100"] is None or _crosses_excluded(led, "elec", f["start_id"], f["end_id"]):
        return None
    err100 = e["err100"]
    if not e["stocks_known"]:
        k = led.points[idx[f["end_id"]]].k
        if not k:
            return None
        err100 = COMBINED_SOC_ERR_PCT * k / e["distance"] * 100
    if err100 is not None and err100 > e["per100"] * MAX_REL_ERR:
        return None
    tot = e["amount"] + f["amount"] * kwh
    return {
        "energy": "combined",
        "start_id": f["start_id"],
        "end_id": f["end_id"],
        "start_ts": f["from_ts"],
        "end_ts": f["to_ts"],
        "end_odo": f["end_odo"],
        "distance": f["distance"],
        "amount": f["amount"],
        "per100": f["per100"],
        "low100": f.get("low100"),
        "high100": f.get("high100"),
        "quality": "C",
        "status": "ok",
        "scope": f["scope"],
        "elec_kwh": e["amount"],
        "elec_per100": e["per100"],
        "elec_quality": e["quality"],
        "equiv_per100": round((f["amount"] + e["amount"] / kwh) / f["distance"] * 100, 2),
        "elec_share": round(e["amount"] / tot, 3) if tot > 0 else None,
    }


def _cost_per_km(segs: list[Segment]) -> Optional[float]:
    if any(s.cost_cents is None for s in segs):
        return None
    dist = sum(s.distance for s in segs)
    corrections = [a.end_adjustment_cents for a, _ in _joins(segs)]
    if None in corrections or dist < 1:
        return None
    cents = sum(s.cost_cents for s in segs) + sum(corrections)
    return round(cents / 100 / dist, 3) if cents >= 0 else None


def since_last_full(led: Ledger) -> Optional[dict]:
    """距离上一次加满已行驶的里程（「累计中」提示）。"""
    real = [p for p in led.points if not p.odo_estimated]
    fulls = [p for p in real if p.rec.kind == "fuel" and p.rec.fuel_full]
    if not fulls or not real or real[-1].odo_conflict or fulls[-1].odo_conflict:
        return None
    return {"km": round(real[-1].odo - fulls[-1].odo, 1), "ts": fulls[-1].ts.isoformat(timespec="minutes")}


# ---------- 现金口径 ----------


def _alloc(total, s_start: date, s_end: date, d0: date, d1: date) -> float:
    """把汇总量按天数平均分摊到 [d0, d1]。"""
    if not total:
        return 0.0
    days = (s_end - s_start).days + 1
    lo, hi = max(s_start, d0), min(s_end, d1)
    if hi < lo or days <= 0:
        return 0.0
    return total * ((hi - lo).days + 1) / days


def amortized_cents(e: Exp, d0: date, d1: date) -> float:
    """每公里成本用的费用口径：保险按保险期间（没填按一年）按天摊到 [d0, d1]，其余按发生日计入。"""
    if e.category in AMORTIZE_CATS:
        start = e.period_start or e.ts.date()
        end = e.period_end or (start + timedelta(days=AMORTIZE_DAYS - 1))
        if end >= start:
            return _alloc(e.amount_cents, start, end, d0, d1)
    return float(e.amount_cents) if d0 <= e.ts.date() <= d1 else 0.0


def cash_and_qty(led: Ledger, expenses: list[Exp], d0: date, d1: date) -> dict:
    fuel_c = elec_c = extra_c = 0
    fuel_l = elec_kwh = 0.0
    fuel_n = elec_n = 0
    fuel_qty_missing = elec_qty_missing = fuel_cost_missing = elec_cost_missing = 0
    home_kwh = 0.0
    charge_type_missing = False
    sum_fuel_c = sum_elec_c = 0
    sum_fuel_l = sum_elec_kwh = 0.0

    coverage = {}
    for statement in led.summaries:
        for key in led.summary_diffs[statement.id]["_covers"]:
            coverage.setdefault(key, []).append((statement.start, statement.end))

    def covered(field, lo, hi):
        windows = coverage.get(field, ())
        if lo == hi:
            return any(a <= lo <= b for a, b in windows)
        return bool(windows) and not complement(lo, hi, windows)

    for r in led.records:
        if not d0 <= r.ts.date() <= d1:
            continue
        extra_c += r.extra_cents or 0
        if r.kind == "fuel":
            fuel_cost_missing += r.cost_cents is None and not covered("fuel_cents", r.ts.date(), r.ts.date())
            fuel_qty_missing += r.fuel_l is None and not covered("fuel_l", r.ts.date(), r.ts.date())
            fuel_c += r.cost_cents or 0
            fuel_l += r.fuel_l or 0
            fuel_n += 1
        elif r.kind == "charge":
            elec_cost_missing += r.cost_cents is None and not covered("elec_cents", r.ts.date(), r.ts.date())
            elec_qty_missing += r.charge_kwh is None and not covered("elec_kwh", r.ts.date(), r.ts.date())
            elec_c += r.cost_cents or 0
            elec_kwh += r.charge_kwh or 0
            elec_n += 1
            if r.charge_type == "home":
                home_kwh += r.charge_kwh or 0
            elif r.charge_type is None and (r.charge_kwh or 0) > 0:
                charge_type_missing = True
    for s in led.summaries:
        if s.end < d0 or s.start > d1:
            continue
        d = led.summary_diffs[s.id]
        sum_fuel_c += allocation(d, "fuel_cents", d0, d1)
        sum_elec_c += allocation(d, "elec_cents", d0, d1)
        sum_fuel_l += allocation(d, "fuel_l", d0, d1)
        sum_elec_kwh += allocation(d, "elec_kwh", d0, d1)
        for qty, cents in (("fuel_l", "fuel_cents"), ("elec_kwh", "elec_cents")):
            if (d.get(cents) is None and d["_inventory"].get(qty, 0) > 0
                    and any(max(lo, d0) <= min(hi, d1) for lo, hi in d["_windows"].get(qty, []))
                    and not covered(cents, max(d0, s.start), min(d1, s.end))):
                if qty == "fuel_l":
                    fuel_cost_missing += 1
                else:
                    elec_cost_missing += 1
    cats: dict = {}
    amort = 0.0
    for e in expenses:
        amort += amortized_cents(e, d0, d1)
        if d0 <= e.ts.date() <= d1:
            cats[e.category] = cats.get(e.category, 0) + e.amount_cents
    if extra_c:
        cats["parking"] = cats.get("parking", 0) + extra_c
    fuel_total_c = fuel_c + sum_fuel_c
    elec_total_c = elec_c + sum_elec_c
    other_c = sum(cats.values())
    return {
        "fuel_cents": fuel_total_c,
        "elec_cents": elec_total_c,
        "energy_cents": fuel_total_c + elec_total_c,
        "other_cents": other_c,
        "total_cents": fuel_total_c + elec_total_c + other_c,
        "amortized_cents": fuel_total_c + elec_total_c + extra_c + round(amort),
        "summary_cents": sum_fuel_c + sum_elec_c,
        "categories": cats,
        "fuel_l": round(fuel_l + sum_fuel_l, 2),
        "elec_kwh": round(elec_kwh + sum_elec_kwh, 2),
        "fuel_count": fuel_n,
        "elec_count": elec_n,
        "fuel_qty_missing": fuel_qty_missing,
        "elec_qty_missing": elec_qty_missing,
        "fuel_cost_missing": fuel_cost_missing,
        "elec_cost_missing": elec_cost_missing,
        "energy_cost_missing": fuel_cost_missing + elec_cost_missing,
        "home_share": (round(home_kwh / elec_kwh, 3)
                       if elec_kwh > 0 and not (elec_qty_missing or charge_type_missing or sum_elec_kwh) else None),
    }


def energy_spend_per_km(cash, km):
    return round(cash["energy_cents"] / 100 / km, 3) if km >= 1 and not cash["energy_cost_missing"] else None


def period_report(led: Ledger, expenses: list[Exp], d0: date, d1: date, initial_odo=None) -> dict:
    obs, initial_odo = period_observations(led, expenses, initial_odo)
    km = mileage(obs, d0, d1, initial_odo)
    cash = cash_and_qty(led, expenses, d0, d1)
    can_cost_per_km = km >= 1 and not cash["energy_cost_missing"]
    out = {
        "from": d0.isoformat(),
        "to": d1.isoformat(),
        "mileage": km,
        "mileage_known": mileage_known(obs, d0, d1, initial_odo),
        **cash,
        "energy_cost_per_km": energy_spend_per_km(cash, km),
        "total_cost_per_km": round(cash["amortized_cents"] / 100 / km, 3) if can_cost_per_km else None,
        "fuel": energy_totals(led.fuel_segments, d0, d1, obs) if led.params.has_fuel else None,
        "elec": energy_totals(led.elec_segments, d0, d1, obs) if led.params.has_elec else None,
        "combined": (combined_totals(led.combined_segments, d0, d1, led.params.kwh_per_l, obs, led.elec_segments)
                     if led.combined_segments else None),
    }
    return out


def month_bounds(y: int, m: int) -> tuple:
    d0 = date(y, m, 1)
    d1 = date(y + (m == 12), m % 12 + 1, 1) - timedelta(days=1)
    return d0, d1


def months_between(d0: date, d1: date) -> list[tuple]:
    out = []
    y, m = d0.year, d0.month
    while (y, m) <= (d1.year, d1.month):
        out.append((y, m))
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def data_span(led: Ledger, expenses: list[Exp]) -> Optional[tuple]:
    dates = [r.ts.date() for r in led.records] + [e.ts.date() for e in expenses]
    dates += [s.start for s in led.summaries] + [s.end for s in led.summaries]
    if not dates:
        return None
    return min(dates), max(dates)
