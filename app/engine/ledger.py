"""
ledger.py — 能耗计算核心：时点排序、各时点存量、区间消耗、分段、异常与漏记识别

消耗量(A→B) = A 补能后存量 − B 补能前存量 + A、B 之间的补能量
油的单位是升；电的单位是电网侧 kWh（SOC% × k）。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from functools import cached_property
from statistics import median
from typing import Optional

from app.engine.calibration import Calibration, calibration_history
from app.engine.form_context import FormReadings
from app.engine.statements import inventory_overlaps, summary_diffs
from app.engine.types import IDLE_MIN_DAYS, Level, Mark, Rec, Segment, Summary, VehicleParams, worse

# 里程小于该值的段视为静置
IDLE_KM = 1.0
# 估算段相对误差超过该值时不出数
MAX_REL_ERR = 0.5
# 异常识别：基线最少段数、倍数阈值、停放判定
ANOMALY_MIN_BASE = 3
ANOMALY_HIGH = 1.5
ANOMALY_LOW = 0.5
PARKED_MIN_DAYS = 2.0
PARKED_KM_PER_DAY = 2.0
# 估算标成静置的段的行驶部分：参考最近多少段正常行驶段的中位数
DRIVE_BASE_SEGS = 20
# 静置耗电异常：段至少半天、日均耗电至少 0.3 kWh 才判断
IDLE_MIN_KWH_DAY = 0.3
# 补录估算数量的相对误差
EST_QTY_ERR = 0.05
# 出厂自带油量的估算误差（升）
DELIVERY_FUEL_ERR = 3.0
# 综合段两端没有电量读数时，按 SOC 差 ±20 个百分点计误差
COMBINED_SOC_ERR_PCT = 20.0


@dataclass
class Point:
    rec: Rec
    odo: float  # 有效里程（未知时为插值）
    odo_estimated: bool
    fuel: tuple = (None, None)  # (before, after) Level
    elec: tuple = (None, None)

    calib: Optional[Calibration] = None
    elec_offset: float = 0.0  # 校准换挡的账面平移；不是充电量
    epoch: int = 0
    odo_conflict: bool = False
    hybrid: bool = False

    @property
    def k(self):
        return self.calib.k if self.calib else None

    @property
    def id(self) -> int:
        return self.rec.id

    @property
    def ts(self) -> datetime:
        return self.rec.ts

    def levels(self, energy: str) -> tuple:
        return self.fuel if energy == "fuel" else self.elec


@dataclass
class Hint:
    key: str
    kind: str  # missed_charge | missed_fuel
    after_id: int
    before_id: int
    from_value: float
    to_value: float


@dataclass
class Ledger:
    params: VehicleParams
    calib: Calibration
    points: list
    records: list[Rec]  # 有效原始记录；现金和笔数不要求有里程时点
    fuel_segments: list = field(default_factory=list)
    elec_segments: list = field(default_factory=list)
    combined_segments: list = field(default_factory=list)
    hints: list = field(default_factory=list)
    summaries: list = field(default_factory=list)
    summary_diffs: dict = field(default_factory=dict)

    @cached_property
    def form_readings(self):
        return FormReadings(self.records, self.points)

    def point_index(self) -> dict:
        return {p.id: i for i, p in enumerate(self.points)}


# ---------- 排序与里程插值 ----------


def order_points(records: list[Rec]) -> list[Point]:
    """按实际时间和 id 排序；里程未知的按时间在前后两个已知里程之间线性插值。"""
    by_ts = sorted(records, key=lambda r: (r.ts, r.id))
    known = [(r.ts, r.odo) for r in by_ts if r.odo is not None and not r.odo_estimated]
    pts = []
    for r in by_ts:
        if r.odo is not None and not r.odo_estimated:
            pts.append(Point(r, float(r.odo), False))
            continue
        prev = next((k for k in reversed(known) if k[0] <= r.ts), None)
        nxt = next((k for k in known if k[0] > r.ts), None)
        if prev and nxt:
            span = (nxt[0] - prev[0]).total_seconds()
            frac = (r.ts - prev[0]).total_seconds() / span if span > 0 else 0
            odo = prev[1] + (nxt[1] - prev[1]) * frac
        elif prev:
            odo = prev[1]
        elif nxt:
            odo = nxt[1]
        elif r.odo is not None:
            odo = float(r.odo)
        else:
            continue
        pts.append(Point(r, round(odo, 1), True))
    # 不用里程重排补能事件。矛盾的观测仍可查看、修正，但不能结算。
    high = None
    for pt in pts:
        if not pt.odo_estimated:
            pt.odo_conflict = high is not None and pt.odo < high
            high = pt.odo if high is None else max(high, pt.odo)
    return pts


# ---------- 各时点存量 ----------


def fuel_levels(r: Rec, p: VehicleParams) -> tuple:
    T = p.tank_l
    gerr = p.gauge_err_pct / 100 * T if T else 0.0
    est = r.estimated_fields

    def pct_level(pct):
        if pct is None or not T:
            return None
        err = max(gerr, DELIVERY_FUEL_ERR) if r.snapshot_tag == "delivery" else gerr
        return Level(pct / 100 * T, err, "estimated")

    if r.kind != "fuel":
        lv = pct_level(r.fuel_before_pct)
        return lv, lv

    liters = r.fuel_l
    # 油箱容积未知时以「满」为 0 点，满到满时容积会被抵消
    full_ref = T if T else 0.0
    before = after = None
    if r.fuel_full:
        after = Level(full_ref, 0.0, "exact")
        if liters is not None and "fuel_l" not in est:
            before = Level(full_ref - liters, 0.0, "exact")
        elif r.fuel_before_pct is not None and T:
            before = pct_level(r.fuel_before_pct)
        elif liters is not None:
            before = Level(full_ref - liters, gerr, "estimated")
    else:
        before = pct_level(r.fuel_before_pct)
        if r.fuel_after_pct is not None:
            after = pct_level(r.fuel_after_pct)
        elif before is not None and liters is not None:
            after = Level(before.value + liters, before.err, before.conf)
        if before is None and after is not None and liters is not None:
            before = Level(after.value - liters, after.err, after.conf)
    return before, after


def elec_levels(r: Rec, p: VehicleParams, k: Optional[float]) -> tuple:
    est = r.estimated_fields

    def soc_level(v, name):
        if v is None or not k:
            return None
        if name in est:
            return Level(v * k, 3 * k, "estimated")
        return Level(v * k, 1 * k, "measured")

    if r.kind != "charge":
        lv = soc_level(r.soc_before, "soc_before")
        return lv, lv

    kwh = r.charge_kwh
    kwh_conf = "estimated" if "charge_kwh" in est else None
    before = soc_level(r.soc_before, "soc_before")
    after = soc_level(r.soc_after, "soc_after")
    if r.charge_full and r.soc_after is not None and "soc_after" in est and k:
        after = Level(r.soc_after * k, k, "exact")
    if after is None and before is not None and kwh is not None:
        after = Level(before.value + kwh, before.err, kwh_conf or before.conf, from_charge_quantity=True)
    if after is None and r.charge_full:
        # 老导入只有“到上限”没有当时读数，不用车辆今天的上限补造绝对 SOC。
        after = Level(0.0, 0.0, "exact", stock_reference=(r.soc_after,))
    if after is not None and kwh is not None and (before is None or (r.charge_full and not kwh_conf)):
        before = Level(after.value - kwh, after.err, kwh_conf or after.conf, after.stock_reference,
                       from_charge_quantity=True)
    return before, after


def raw_added(r: Rec, energy: str) -> float:
    if energy == "fuel":
        return float(r.fuel_l or 0) if r.kind == "fuel" else 0.0
    return float(r.charge_kwh or 0) if r.kind == "charge" else 0.0


def is_energy_rec(r: Rec, energy: str) -> bool:
    return r.kind == ("fuel" if energy == "fuel" else "charge")


def point_added(pt: Point, energy: str) -> Optional[float]:
    """优先小票/桩表实量；缺实量时才使用表显差或已标记的估算量。"""
    if not is_energy_rec(pt.rec, energy):
        return 0.0
    receipt = pt.rec.fuel_l if energy == "fuel" else pt.rec.charge_kwh
    if receipt is not None and not qty_estimated(pt.rec, energy):
        return receipt
    before, after = pt.levels(energy)
    if before is not None and after is not None and before.stock_reference == after.stock_reference:
        return after.value - before.value
    return receipt


def addition_error(pt: Point, energy: str) -> tuple[float, bool]:
    if not is_energy_rec(pt.rec, energy):
        return 0.0, False
    receipt = pt.rec.fuel_l if energy == "fuel" else pt.rec.charge_kwh
    if receipt is not None and not qty_estimated(pt.rec, energy):
        return 0.0, False
    before, after = pt.levels(energy)
    err = before.err + after.err if before is not None and after is not None else 0.0
    return max(err, abs(point_added(pt, energy) or 0) * EST_QTY_ERR), True


def boundary_adjustment(pt: Point, energy: str) -> float:
    """两段拼接时，中间一次补能的实量与库存增加量之差。不冒充静置耗电。"""
    if not is_energy_rec(pt.rec, energy):
        return 0.0
    before, after = pt.levels(energy)
    if before is None or after is None or before.stock_reference != after.stock_reference:
        return 0.0
    return point_added(pt, energy) - (after.value - before.value)


def metered_full_cycle(a: Point, b: Point, energy: str) -> bool:
    """同一充电上限的满到满仅依赖终点小票，不需要 SOC 换算系数。"""
    return (energy == "elec" and a.rec.kind == b.rec.kind == "charge"
            and a.rec.charge_full and b.rec.charge_full and a.rec.soc_after == b.rec.soc_after
            and b.rec.charge_kwh is not None and not qty_estimated(b.rec, energy))


def stock_delta(a: Point, b: Point, energy: str) -> Optional[float]:
    if metered_full_cycle(a, b, energy):
        return b.rec.charge_kwh
    left, right = a.levels(energy)[1], b.levels(energy)[0]
    if left is None or right is None or left.stock_reference != right.stock_reference:
        return None
    if energy == "elec" and a.epoch != b.epoch:
        return None
    adjustment = a.elec_offset - b.elec_offset if energy == "elec" else 0.0
    return left.value - right.value + adjustment


def interval_issue(points, i, j, energy):
    if any(p.odo_conflict for p in points[i:j + 1]):
        return "odo_conflict"
    if _has_missed(points, i, j, energy):
        return "missed"
    return None


def _has_missed(points, i, j, energy):
    return any(points[x].rec.missed_before and is_energy_rec(points[x].rec, energy) for x in range(i + 1, j + 1))


def qty_estimated(r: Rec, energy: str) -> bool:
    name = "fuel_l" if energy == "fuel" else "charge_kwh"
    return is_energy_rec(r, energy) and name in r.estimated_fields


# ---------- 区间消耗 ----------


@dataclass
class Span:
    amount: Optional[float]
    err: float
    quality: str
    status: str


def span(points: list[Point], i: int, j: int, energy: str) -> Span:
    """计算 points[i] 补能后到 points[j] 补能前的消耗量。"""
    a, b = points[i], points[j]
    la = a.levels(energy)[1]
    lb = b.levels(energy)[0]
    issue = interval_issue(points, i, j, energy)
    if issue:
        return Span(None, 0.0, "D", issue)
    amount = stock_delta(a, b, energy)
    if amount is None:
        return Span(None, 0.0, "D", "unknown")
    err = la.err + lb.err
    quality = "A" if la.precise and lb.precise else "B"
    if metered_full_cycle(a, b, energy):
        err, quality = 0.0, "A"
    elif energy == "elec" and b.calib.source == "default":
        quality = "B"
    for m in range(i + 1, j):
        p = points[m]
        q = point_added(p, energy)
        if q is None or q < 0:
            return Span(None, 0.0, "D", "unknown")
        amount += q
        qerr, estimated = addition_error(p, energy)
        err += qerr
        if estimated:
            quality = "B"
    status = "ok"
    if err > 0 and abs(amount) <= err + 1e-9:
        status, quality = "uncertain", "B"
    elif amount < 0:
        status = "net_gain" if energy == "elec" and b.hybrid else "negative"
    elif err > amount * MAX_REL_ERR + 1e-9:
        status, quality = "uncertain", "B"
    return Span(round(amount, 3), round(err, 3), quality, status)


def _make_segment(points, i, j, energy, sp: Span) -> Segment:
    a, b = points[i], points[j]
    seg = Segment(
        energy=energy,
        start_id=a.id,
        end_id=b.id,
        start_ts=a.ts,
        end_ts=b.ts,
        start_odo=a.odo,
        end_odo=b.odo,
        amount=sp.amount,
        err=sp.err,
        quality=sp.quality,
        status=sp.status,
        record_ids=[points[m].id for m in range(i, j + 1)],
        end_adjustment=boundary_adjustment(b, "fuel" if energy == "combined" else energy),
        elec_end_adjustment=boundary_adjustment(b, "elec") if energy == "combined" else 0.0,
    )
    adjustment = seg.end_adjustment or seg.elec_end_adjustment
    if adjustment:
        qty = b.rec.fuel_l if b.rec.kind == "fuel" else b.rec.charge_kwh
        seg.end_adjustment_cents = (round(b.rec.cost_cents * adjustment / qty)
                                    if qty and b.rec.cost_cents is not None else None)
    seg._i, seg._j = i, j  # 供合并短段时重算
    return seg


def _anchor_intervals(points, energy, eligible=lambda p: True):
    start = None
    for j, p in enumerate(points):
        if p.odo_estimated or not eligible(p):
            continue
        before, after = p.levels(energy)
        if before is None and after is None:
            continue
        if start is not None and before is not None:
            yield start, j
        start = j if after is not None else None


def _strict_fuel_anchor(p: Point) -> bool:
    return p.rec.kind == "fuel" and p.rec.fuel_full


def _merge_short_anchors(points, pairs, threshold, has_break):
    i = 0
    while i < len(pairs):
        a, b = pairs[i]
        while i + 1 < len(pairs) and points[b].odo - points[a].odo < threshold:
            c, d = pairs[i + 1]
            if b != c or has_break(a, d):
                break
            b = d
            i += 1
        yield a, b
        i += 1


# ---------- 汇总补差 ----------


def _summary_overlaps(seg: Segment, summaries, diffs, energy: str) -> bool:
    key = "fuel_l" if energy == "fuel" else "elec_kwh"
    for s in summaries:
        d = diffs[s.id]
        if inventory_overlaps(d, key, seg.start_ts.date(), seg.end_ts.date()):
            return True
    return False


# ---------- 价格 ----------


def _avg_price(recs: list[Rec], energy: str) -> Optional[float]:
    qty = cents = 0.0
    for r in recs:
        q = raw_added(r, energy)
        if q > 0 and r.cost_cents is not None:
            qty += q
            cents += r.cost_cents
    return cents / 100 / qty if qty > 0 else None


def recent_price(points: list[Point], upto: int, energy: str, n: int = 5) -> Optional[float]:
    recs = [p.rec for p in points[: upto + 1] if is_energy_rec(p.rec, energy)][-n:]
    return _avg_price(recs, energy)


def _electricity_cost(points, i, j) -> Optional[int]:
    """段内实付加上库存变化。终点充电发生在该段之后。"""
    price = recent_price(points, j - 1, "elec")
    cents = 0.0
    for p in points[i + 1:j]:
        r = p.rec
        if not is_energy_rec(r, "elec"):
            continue
        if r.cost_cents is not None:
            cents += r.cost_cents
        else:
            qty = r.charge_kwh if r.charge_kwh is not None else point_added(p, "elec")
            if qty is None or (qty != 0 and price is None):
                return None
            if qty != 0:
                cents += qty * price * 100
    delta = stock_delta(points[i], points[j], "elec")
    if delta:
        if price is None:
            return None
        cents += delta * price * 100
    return round(max(0, cents))


def _segment_cost(points, i, j, energy, amount) -> Optional[int]:
    if amount is None or amount < 0:
        return None
    if amount == 0:
        return 0
    if energy == "elec":
        return _electricity_cost(points, i, j)
    recs = [points[m].rec for m in range(i + 1, j + 1) if is_energy_rec(points[m].rec, energy)]
    price = _avg_price(recs, energy)
    if price is None:
        price = recent_price(points, j, energy)
    return round(amount * price * 100) if price is not None else None


# ---------- 分段 ----------


def _fuel_segments(points, p: VehicleParams) -> list[Segment]:
    strict = list(_anchor_intervals(points, "fuel", _strict_fuel_anchor))
    segs = []
    covered = []

    def has_break(a, b):
        return interval_issue(points, a, b, "fuel") or (p.has_elec and interval_issue(points, a, b, "elec"))

    for i, j in _merge_short_anchors(points, strict, p.min_segment_km, has_break):
        sp = span(points, i, j, "fuel")
        seg = _make_segment(points, i, j, "fuel", sp)
        seg.anchor = "full"
        if seg.distance < p.min_segment_km:
            seg.kind = "short"
        segs.append(seg)
        if sp.status == "ok":
            covered.append((i, j))
    if p.allow_gauge_anchor:
        loose = [(a, b) for a, b in _anchor_intervals(points, "fuel")
                 if not (_strict_fuel_anchor(points[a]) and _strict_fuel_anchor(points[b]))
                 and not any(ci <= a and b <= cj for ci, cj in covered)]
        for a, b in _merge_short_anchors(points, loose, p.min_segment_km, has_break):
            if points[b].odo - points[a].odo < p.min_segment_km:
                continue
            seg = _make_segment(points, a, b, "fuel", span(points, a, b, "fuel"))
            seg.anchor = "gauge"
            segs.append(seg)
    segs.sort(key=lambda s: (s.end_ts, s.end_id))
    return segs


def _elec_segments(points, p: VehicleParams) -> list[Segment]:
    raw = []
    for a, b in _anchor_intervals(points, "elec"):
        sp = span(points, a, b, "elec")
        seg = _make_segment(points, a, b, "elec", sp)
        if 0 <= points[b].odo - points[a].odo < IDLE_KM:
            seg.kind = "idle"
            start, end = points[a], points[b]
            r = end.rec
            start_level, end_level = start.elec[1], end.elec[0]
            if start_level.from_charge_quantity or end_level.from_charge_quantity:
                seg.idle_soc_required = True
                start_field = "soc_after" if start.rec.kind == "charge" else "soc_before"
                start_soc = getattr(start.rec, start_field)
                if (sp.amount is not None and end.k and start_soc is not None
                        and start_field not in start.rec.estimated_fields
                        and r.soc_before is not None and "soc_before" not in r.estimated_fields):
                    # 对账仍用桩表，停车归因将两次实录 SOC 放在同一换算系数下。
                    added = sp.amount - stock_delta(start, end, "elec")
                    amount = (start_soc - r.soc_before) * end.k + added
                    seg.idle_soc = Level(round(amount, 3), 2 * end.k, "measured")
        raw.append(seg)
    # 合并相邻的短行驶段：直接从首段起点到下一段终点重算
    out = []
    idx = 0
    while idx < len(raw):
        seg = raw[idx]
        children = [seg]
        while (
            seg.kind == "drive"
            and seg.status == "ok"
            and seg.distance < p.min_segment_km
            and idx + 1 < len(raw)
            and seg.end_id == raw[idx + 1].start_id
            and raw[idx + 1].kind == "drive"
            and raw[idx + 1].status == "ok"
        ):
            nxt = raw[idx + 1]
            merged = span(points, seg._i, nxt._j, "elec")
            if merged.status != "ok":
                break
            children.append(nxt)
            seg = _make_segment(points, seg._i, nxt._j, "elec", merged)
            idx += 1
        if len(children) > 1:
            seg.subsegments = children
        if seg.kind == "drive" and seg.distance < p.min_segment_km:
            seg.kind = "short"
        out.append(seg)
        idx += 1
    return out


def _combined_segments(points, fuel_segs: list[Segment]) -> list[Segment]:
    """综合段与油耗段一一对应（加满到加满，以及油表读数之间），同一区间再算期间用电。"""
    segs = []
    for fs in fuel_segs:
        i, j = fs._i, fs._j
        k = points[j].k
        fsp = span(points, i, j, "fuel")
        seg = _make_segment(points, i, j, "combined", fsp)
        seg.kind = fs.kind
        seg.anchor = fs.anchor
        esp = span(points, i, j, "elec")
        if esp.status == "unknown" and (points[i].elec[1] is None or points[j].elec[0] is None):
            # 端点 SOC 不全时只用期间充电量估算，不能把没有记录或缺数量当成零。
            charges = [point_added(pt, "elec") for pt in points[i + 1:j] if is_energy_rec(pt.rec, "elec")]
            if charges and all(q is not None and q >= 0 for q in charges):
                seg.elec_kwh = round(sum(charges), 3)
                seg.elec_err = COMBINED_SOC_ERR_PCT * k if k else None
                seg.elec_quality = "B"
        elif esp.status in ("ok", "uncertain"):
            seg.elec_kwh, seg.elec_err, seg.elec_quality = esp.amount, esp.err, esp.quality
        if seg.status == "ok" and (esp.status == "uncertain" or (
                seg.elec_quality == "B" and seg.elec_err is not None
                and seg.elec_err > seg.elec_kwh * MAX_REL_ERR)):
            seg.status = "uncertain"
        if seg.status == "ok" and seg.elec_quality == "B" and seg.elec_err is None:
            seg.status = "uncertain"
        if seg.elec_quality is None:
            seg.elec_quality = "D"
            if seg.status == "ok" or esp.status == "missed":
                seg.status = esp.status
        seg.quality = worse(seg.quality, seg.elec_quality)
        if seg.status == "ok":
            fuel_cost = _segment_cost(points, i, j, "fuel", fsp.amount)
            elec_cost = _segment_cost(points, i, j, "elec", seg.elec_kwh)
            if fuel_cost is not None and elec_cost is not None:
                seg.elec_cost_cents = elec_cost
                seg.cost_cents = fuel_cost + elec_cost
        segs.append(seg)
    return segs


def _apply_marks(segs: list[Segment], marks: dict, energy: str) -> None:
    for s in segs:
        m = marks.get((s.end_id, energy))
        if not m or (m.start_id is not None and m.start_id != s.start_id):
            continue
        s.tag = m.tag
        s.excluded = m.excluded
        if m.tag == "idle" and s.kind != "idle":
            s.kind = "idle"


def _split_tagged_idle(segs: list[Segment]) -> None:
    """标成静置但有行驶里程的段：行驶部分 = 里程 × 之前正常行驶段能耗的中位数（没有之前的就用全部），
    其余算静置，避免把行驶耗能算成静置损耗。没有行驶基线时整段算静置。"""
    base = [s.per100 for s in segs
            if s.status == "ok" and s.kind == "drive" and s.tag == "normal" and not s.excluded and s.per100 is not None]
    hist: list = []
    for s in segs:
        if s.status == "ok" and s.kind == "drive" and s.tag == "normal" and not s.excluded and s.per100 is not None:
            hist.append(s.per100)
            continue
        if s.kind != "idle" or s.tag != "idle" or s.distance < IDLE_KM or s.amount is None or s.status != "ok":
            continue
        ref = hist[-DRIVE_BASE_SEGS:] or base[-DRIVE_BASE_SEGS:]
        if not ref:
            continue
        s.drive_base100 = median(ref)
        s.drive_part = min(s.amount, s.distance * s.drive_base100 / 100)


def equiv_per100(s: Segment, kwh_per_l: float) -> Optional[float]:
    """综合段折合油耗：油 + 电按热值折成升。"""
    if s.amount is None or s.elec_kwh is None or s.distance < 1:
        return None
    return (s.amount + s.elec_kwh / kwh_per_l) / s.distance * 100


def _detect_anomalies(segs: list[Segment], energy: str, hybrid: bool = False, kwh_per_l: float = 8.9) -> None:
    """插混/增程每段油电比例随驾驶模式变化，单能源能耗偏高偏低没有意义：
    单能源只识别停放耗电，偏高偏低改看综合段的折合油耗。"""
    history = []
    for s in segs:
        if s.status != "ok" or s.kind != "drive":
            continue
        v = equiv_per100(s, kwh_per_l) if energy == "combined" else s.per100
        if v is None:
            continue
        if s.tag == "normal" and not s.excluded:
            if energy == "elec" and s.days >= PARKED_MIN_DAYS and s.distance / s.days < PARKED_KM_PER_DAY:
                s.anomaly = "parked"
            elif not hybrid and len(history) >= ANOMALY_MIN_BASE:
                base = median(history[-20:])
                if v > base * ANOMALY_HIGH:
                    s.anomaly = "high"
                elif v < base * ANOMALY_LOW:
                    s.anomaly = "low"
        if s.anomaly is None and s.tag == "normal" and not s.excluded:
            history.append(v)


def _detect_idle_anomalies(segs: list[Segment]) -> None:
    """静置段日均耗电明显高于以往静置（如哨兵、空调忘关），与车型无关。"""
    history = []
    for s in segs:
        if (s.status not in ("ok", "uncertain") or s.kind != "idle" or s.amount is None
                or s.distance >= IDLE_KM or s.days < IDLE_MIN_DAYS or s.excluded or s.tag != "normal"):
            continue
        # 低信号的停车段不发布耗电单值，但其上界仍能构成保守基线。
        if s.idle_soc_required and s.idle_soc is None:
            continue
        amount = s.idle_soc.value if s.idle_soc_required else s.amount
        err = s.idle_soc.err if s.idle_soc_required else s.err or 0
        low = max(amount - err, 0) / s.days
        upper = max(amount + err, 0) / s.days
        if s.attributed_idle is not None and len(history) >= ANOMALY_MIN_BASE:
            base = median(history[-20:])
            if low >= max(base * ANOMALY_HIGH, IDLE_MIN_KWH_DAY) and low > base:
                s.anomaly = "idle_high"
        if s.anomaly is None:
            history.append(upper)


def _detect_missed(points, p: VehicleParams) -> list[Hint]:
    hints = []
    checks = []
    if p.has_elec and not p.has_fuel:
        checks.append(("elec", "missed_charge", None, 3))
    if p.has_fuel and p.tank_l:
        checks.append(("fuel", "missed_fuel", p.tank_l / 100, max(10, 2 * p.gauge_err_pct)))
    for energy, kind, per_pct, threshold_pct in checks:
        prev = None
        for pt in points:
            before, after = pt.levels(energy)
            scale = pt.k if energy == "elec" else per_pct
            if pt.odo_conflict or not scale:
                prev = None
                continue
            if not pt.odo_estimated and before is not None and before.stock_reference is None and prev is not None:
                prev_id, value = prev
                # 计费可能使用「满减实充」的等价库存；漏记识别仍优先看车机原读数。
                reading = pt.rec.soc_before if energy == "elec" else pt.rec.fuel_before_pct
                current = before.value / scale if reading is None else reading
                if current - value > threshold_pct:
                    hints.append(Hint(
                        f"{kind}:{prev_id}:{pt.id}", kind, prev_id, pt.id,
                        round(value, 1), round(current, 1),
                    ))
            if not pt.odo_estimated and after is not None and after.stock_reference is None:
                prev = (pt.id, after.value / scale)
            elif is_energy_rec(pt.rec, energy):
                prev = None
    return hints


def build_ledger(
    params: VehicleParams,
    records: list[Rec],
    summaries: Optional[list[Summary]] = None,
    marks: Optional[dict] = None,
) -> Ledger:
    summaries = summaries or []
    marks = marks or {}
    history, calib = calibration_history(params, records)
    points = order_points(records)
    reference = None
    epoch = 0
    offset = 0.0
    full_references = {}
    for pt in points:
        pt.calib = history[pt.id]
        pt.hybrid = params.has_fuel and params.has_elec
        if params.has_fuel:
            pt.fuel = fuel_levels(pt.rec, params)
        if params.has_elec:
            pt.elec = elec_levels(pt.rec, params, pt.k)
            # k 改变时，把上一个已观测库存放在新尺子上作为共同零点，
            # 避免相同 SOC 因系数变动产生凭空耗电，同时不改写历史。
            if reference is not None:
                old, side = reference
                epoch, offset = old.epoch, old.elec_offset
                if old.k != pt.k:
                    rebased = elec_levels(old.rec, params, pt.k)[side]
                    if (old.k and pt.k and rebased is not None and rebased.stock_reference is None
                            and old.elec[side].stock_reference is None):
                        offset = old.elec_offset + old.elec[side].value - rebased.value
                    else:
                        epoch = old.epoch + 1
                        offset = 0.0
            # 同一上限的补后存量必须回到同一基准。否则在系数换挡前插入
            # 一个普通快照，就会让分段合计偏离满到满实充量。
            if (pt.k and pt.rec.kind == "charge" and pt.rec.charge_full and pt.elec[1] is not None
                    and pt.elec[1].stock_reference is None):
                full = pt.elec[1].value
                key = (epoch, pt.rec.soc_after)
                canonical = full_references.setdefault(key, full + offset)
                offset = canonical - full
            pt.elec_offset, pt.epoch = offset, epoch
            if pt.elec[1] is not None:
                reference = (pt, 1)
            elif pt.elec[0] is not None:
                reference = (pt, 0)

    def price_at(energy, through):
        # 用历史金额反推数量时，不使用账期之后的单价。
        receipts = [r for r in records if is_energy_rec(r, energy) and r.ts.date() <= through]
        price = _avg_price(receipts, energy)
        return (7.5 if energy == "fuel" else 0.6) if price is None else price

    modeled = {pt.id: point_added(pt, "fuel" if pt.rec.kind == "fuel" else "elec") for pt in points
               if pt.rec.kind in ("fuel", "charge")}
    diffs = summary_diffs(summaries, records, modeled, price_at)
    led = Ledger(params, calib, points, records=records, summaries=summaries, summary_diffs=diffs)

    led.fuel_segments = _fuel_segments(points, params) if params.has_fuel else []
    if params.has_elec:
        led.elec_segments = _elec_segments(points, params)
    if params.has_fuel and params.has_elec:
        led.combined_segments = _combined_segments(points, led.fuel_segments)

    for energy, segs in (("fuel", led.fuel_segments), ("elec", led.elec_segments), ("combined", led.combined_segments)):
        for s in segs:
            checks = ("fuel", "elec") if energy == "combined" else (energy,)
            if s.status == "ok" and any(_summary_overlaps(s, summaries, diffs, key) for key in checks):
                s.status = "incomplete"
                s.cost_cents = None
            if energy != "combined" and s.cost_cents is None:
                s.cost_cents = _segment_cost(points, s._i, s._j, energy, s.amount) if s.status == "ok" else None
        _apply_marks(segs, marks, energy)
        if energy != "combined":
            _split_tagged_idle(segs)
        _detect_anomalies(segs, energy, energy != "combined" and params.has_fuel and params.has_elec, params.kwh_per_l)
        if energy == "elec":
            _detect_idle_anomalies(segs)

    led.hints = _detect_missed(points, params)
    return led
