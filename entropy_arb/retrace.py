"""Strategy 4 «Спокойный откат» (retrace): skip the peak HFT stampede,
enter on the calm pullback after an impulse, close back toward centre.

How it works for an opening trade (per direction):
  1. Wait for deviation `dev` from the 24h centre to reach >= `entry_bps`
     (e.g. +9.0 bps for selling Entropy, -9.0 bps for buying Entropy).
  2. Arm `peak_dev` and track its maximum while the spike continues.
  3. Trigger entry ONLY when the premium pulls back by `pullback_bps`
     (e.g. 2.5 bps from `peak_dev`), while remaining at least
     `entry_bps - pullback_bps` (floor >= 3.0 bps) away from centre.
  4. Closing trades go smoothly toward centre ± `exit_bps` without waiting
     for a pullback.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Optional, Tuple


@dataclass(frozen=True)
class RetraceConf:
    entry_bps: float = 9.0
    pullback_bps: float = 2.5
    exit_bps: float = 1.0


def conf_from(cfg) -> RetraceConf:
    return RetraceConf(
        entry_bps=float(getattr(cfg, "retrace_entry_bps", 9.0)),
        pullback_bps=float(getattr(cfg, "retrace_pullback_bps", 2.5)),
        exit_bps=float(getattr(cfg, "retrace_exit_bps", 1.0)),
    )


class RetraceTracker:
    """Tracks impulse peaks per direction for Strategy 4 «Спокойный откат»."""

    def __init__(self, conf: RetraceConf) -> None:
        self.conf = conf
        self.peaks: Dict[str, float] = {}

    def reset(self, dkey: Optional[str] = None) -> None:
        if dkey is None:
            self.peaks.clear()
        else:
            self.peaks.pop(dkey, None)

    def update(self, dkey: str, dev_bps: float) -> Tuple[bool, Optional[float]]:
        """Update with current favourable deviation `dev_bps` from centre
        (> 0 means in the direction's favour).

        Returns (ready_to_enter, peak_dev).
        """
        c = self.conf
        floor = max(3.0, c.entry_bps - c.pullback_bps)
        pk = self.peaks.get(dkey)
        if dev_bps >= c.entry_bps:
            if pk is None or dev_bps > pk:
                self.peaks[dkey] = dev_bps
                pk = dev_bps
        elif pk is not None and dev_bps < min(2.0, floor * 0.5):
            # returned all the way to centre without firing -> disarm
            self.peaks.pop(dkey, None)
            return False, None
        if pk is None or pk < c.entry_bps:
            return False, None
        ready = (dev_bps <= pk - c.pullback_bps) and (dev_bps >= floor)
        return ready, pk

    def entry_floor_bps(self) -> float:
        return max(3.0, self.conf.entry_bps - self.conf.pullback_bps)
