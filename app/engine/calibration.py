"""
calibration.py — 学习 k（每 1% SOC 对应的电网侧 kWh）
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from statistics import median
from typing import Optional

from app.engine.types import Rec, VehicleParams

# 有效样本的最小 SOC 跨度（百分点）
MIN_SAMPLE_DSOC = 20.0
SAMPLE_WINDOW_DAYS = 180
MAX_SAMPLES = 10
# 没有样本时按 90% 充电效率估算
DEFAULT_CHARGE_EFF = 0.90
DC_TYPES = ("dc", "super")


@dataclass
class Calibration:
    k: Optional[float]
    source: str  # learned | single | default | none
    samples: list = field(default_factory=list)  # [(record_id, k_i, charge_type, ts)]
    k_ac: Optional[float] = None
    k_dc: Optional[float] = None

    @property
    def capacity_est(self) -> Optional[float]:
        if self.k is None or self.source not in ("learned", "single"):
            return None
        return round(self.k * 100 * DEFAULT_CHARGE_EFF, 1)


def _sample(r: Rec) -> Optional[float]:
    if r.kind != "charge" or r.charge_type == "swap":
        return None
    if r.charge_kwh is None or r.charge_kwh <= 0:
        return None
    if r.soc_before is None or r.soc_after is None:
        return None
    estimated = set(r.estimated_fields)
    if r.charge_full:
        estimated.discard("soc_after")
    if {"charge_kwh", "soc_before", "soc_after"} & estimated:
        return None
    d = r.soc_after - r.soc_before
    if d < MIN_SAMPLE_DSOC:
        return None
    return r.charge_kwh / d


def _calibration(params: VehicleParams, samples: list) -> Calibration:
    ac = [s[1] for s in samples if s[2] not in DC_TYPES]
    dc = [s[1] for s in samples if s[2] in DC_TYPES]
    if samples:
        source = "learned" if len(samples) >= 2 else "single"
        return Calibration(round(median(s[1] for s in samples), 4), source, samples,
                           round(median(ac), 4) if ac else None, round(median(dc), 4) if dc else None)
    if params.battery_kwh:
        return Calibration(round(params.battery_kwh / DEFAULT_CHARGE_EFF / 100, 4), "default")
    return Calibration(None, "none")


def calibration_history(params: VehicleParams, records: list[Rec]) -> tuple[dict, Calibration]:
    """每笔记录只看当时已完成的充电；后续新增样本不会重估已闭合段。"""
    current = _calibration(params, [])
    samples = []
    history = {}
    for r in sorted(records, key=lambda x: (x.ts, x.id)):
        live = [s for s in samples if r.ts - s[3] <= timedelta(days=SAMPLE_WINDOW_DAYS)]
        k = _sample(r)
        if k is not None:
            live = [(r.id, k, r.charge_type, r.ts), *live][:MAX_SAMPLES]
        if live != samples:
            samples = live
            current = _calibration(params, samples)
        history[r.id] = current
    return history, current


def calibrate(params: VehicleParams, records: list[Rec]) -> Calibration:
    return calibration_history(params, records)[1]
