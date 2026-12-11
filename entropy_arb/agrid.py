"""Strategy 5 «Адаптивная сетка»: grid whose step follows market volatility.

Default MoneyClub Hub range: 4..8 bps (×1.5 at night, capped at step_max),
with Ladder memory so a sudden step widening never closes an open clip
below step_min from its opening offset.
"""
from __future__ import annotations

import math
import time
from collections import deque
from dataclasses import dataclass
from typing import Deque, Dict, List, Optional, Tuple

VOL_MIN_MINUTES = 20
STEP_ROUND_BPS = 0.5
FLAT_CLIPS = 0.25


@dataclass(frozen=True)
class AGridConf:
    step_min_bps: float = 4.0
    step_max_bps: float = 8.0
    vol_mult: float = 1.0
    vol_minutes: float = 60.0
    night_start_utc: int = 0
    night_end_utc: int = 8
    night_mult: float = 1.5


def conf_from(cfg) -> AGridConf:
    d = AGridConf()
    g = lambda k, v: getattr(cfg, k, v)  # noqa: E731
    return AGridConf(
        step_min_bps=float(g("agrid_step_min_bps", d.step_min_bps)),
        step_max_bps=float(g("agrid_step_max_bps", d.step_max_bps)),
        vol_mult=float(g("agrid_vol_mult", d.vol_mult)),
        vol_minutes=float(g("agrid_vol_minutes", d.vol_minutes)),
        night_start_utc=int(g("agrid_night_start_utc", d.night_start_utc)),
        night_end_utc=int(g("agrid_night_end_utc", d.night_end_utc)),
        night_mult=float(g("agrid_night_mult", d.night_mult)),
    )


def is_night(conf: AGridConf, ts: float) -> bool:
    h = time.gmtime(ts).tm_hour
    a, b = conf.night_start_utc % 24, conf.night_end_utc % 24
    if a == b:
        return False
    return a <= h < b if a < b else (h >= a or h < b)


def step_for(conf: AGridConf, vol: Optional[float], ts: float,
             fallback: float) -> float:
    lo, hi = conf.step_min_bps, conf.step_max_bps
    base = fallback if vol is None else vol * conf.vol_mult
    s = max(lo, min(hi, base))
    if is_night(conf, ts):
        s = min(hi, s * conf.night_mult)
    s = round(s / STEP_ROUND_BPS) * STEP_ROUND_BPS
    return max(lo, min(hi, s))


class VolMeter:
    """Minute medians of the mid premium -> standard deviation."""

    def __init__(self, minutes: float) -> None:
        self.minutes = minutes
        self._cur: Dict[int, List[float]] = {}
        self.meds: Deque[Tuple[int, float]] = deque()

    def seed(self, rows) -> None:
        for ts, p in sorted(rows):
            m = int(ts // 60)
            if not self.meds or m > self.meds[-1][0]:
                self.meds.append((m, float(p)))

    def add(self, ts: float, premium: float) -> None:
        m = int(ts // 60)
        for k in [k for k in self._cur if k < m]:
            vals = sorted(self._cur.pop(k))
            n = len(vals)
            med = vals[n // 2] if n % 2 else (vals[n // 2 - 1]
                                             + vals[n // 2]) / 2.0
            if not self.meds or k > self.meds[-1][0]:
                self.meds.append((k, med))
        self._cur.setdefault(m, []).append(float(premium))
        self._trim(m)

    def _trim(self, minute: int) -> None:
        cut = minute - int(self.minutes)
        while self.meds and self.meds[0][0] < cut:
            self.meds.popleft()

    def std(self, now: Optional[float] = None) -> Optional[float]:
        if now is not None:
            self._trim(int(now // 60))
        vals = [p for _m, p in self.meds]
        if len(vals) < VOL_MIN_MINUTES:
            return None
        mu = sum(vals) / len(vals)
        return math.sqrt(sum((v - mu) ** 2 for v in vals) / (len(vals) - 1))


class Ladder:
    """Remembers open clip offsets (bps from centre) so widening step
    never closes an existing clip below step_min."""

    def __init__(self) -> None:
        self.levels: List[float] = []

    def on_trade(self, n_before: float, n_after: float, offset: float) -> None:
        if abs(n_after) < FLAT_CLIPS:
            self.levels = []
            return
        if n_before * n_after < 0 or abs(n_before) < FLAT_CLIPS:
            self.levels = [offset]
            return
        if abs(n_after) > abs(n_before) + 1e-9:
            self.levels.append(offset)
        elif self.levels:
            self.levels.pop()
        self.sync(n_after)

    def sync(self, n: float) -> None:
        if abs(n) < FLAT_CLIPS:
            self.levels = []
            return
        k = max(1, int(round(abs(n))))
        if len(self.levels) > k:
            self.levels = self.levels[len(self.levels) - k:]

    def bound(self, sell_at: float, buy_at: float, n: float, gap: float,
              centre: float) -> Tuple[float, float]:
        if not self.levels or abs(n) < FLAT_CLIPS:
            return sell_at, buy_at
        last = centre + self.levels[-1]
        return max(sell_at, last + gap), min(buy_at, last - gap)
