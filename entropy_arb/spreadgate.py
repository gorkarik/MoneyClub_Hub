"""Entropy spread filter for opening trades (closing trades are never held)."""
from __future__ import annotations

from collections import deque
from typing import Deque, Dict, List, Optional, Tuple

SAMPLE_SEC = 1.0
MIN_MINUTES = 30


class SpreadMeter:
    """Minute medians of the Entropy spread (bps) over the last `hours`."""

    def __init__(self, hours: float) -> None:
        self.hours = hours
        self._cur: Dict[int, List[float]] = {}
        self.meds: Deque[Tuple[int, float]] = deque()
        self._last_ts = 0.0

    def add(self, ts: float, spread_bps: float) -> None:
        if ts - self._last_ts < SAMPLE_SEC:
            return
        self._last_ts = ts
        m = int(ts // 60)
        for k in [k for k in self._cur if k < m]:
            self.meds.append((k, _median(self._cur.pop(k))))
        self._cur.setdefault(m, []).append(float(spread_bps))
        cut = m - int(self.hours * 60)
        while self.meds and self.meds[0][0] < cut:
            self.meds.popleft()

    def usual(self) -> Optional[float]:
        if len(self.meds) < MIN_MINUTES:
            return None
        return _median([v for _m, v in self.meds])


def _median(vals: List[float]) -> float:
    v = sorted(vals)
    n = len(v)
    return v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) / 2.0


def limit_bps(max_bps: float, mult: float,
              usual: Optional[float]) -> Optional[float]:
    """The widest Entropy spread an opening trade may take (None = no limit)."""
    lims = []
    if max_bps > 0:
        lims.append(max_bps)
    if mult > 0 and usual is not None:
        lims.append(mult * usual)
    return min(lims) if lims else None
