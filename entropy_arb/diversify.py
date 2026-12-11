"""«Разведение ботов»: bots of different users on one ticker should not
fire on the same signal in the same second.

With auto on (default), offset and tilt come deterministically from the
Entropy account address (or nickname): every user gets their own pair of
values from AUTO_VALUES so multiple bots stay out of each other's way.
"""
from __future__ import annotations

import hashlib
import random
import time
from typing import Dict, Optional, Tuple

AUTO_VALUES = (-1.0, -0.75, -0.5, -0.25, 0.0, 0.25, 0.5, 0.75, 1.0)
CHANCE_HOLD_SEC = 2.0


def auto_values(seed: str) -> Tuple[float, float]:
    """(offset, tilt) for an account/nickname; ('' -> 0, 0)."""
    seed = (seed or "").strip().lower()
    if not seed:
        return 0.0, 0.0
    h = hashlib.sha256(seed.encode()).digest()
    n = len(AUTO_VALUES)
    return AUTO_VALUES[h[0] % n], AUTO_VALUES[h[1] % n]


def values(cfg, seed: str) -> Tuple[float, float, float]:
    """(offset bps, tilt bps, chance 0..1) in force for this config."""
    if not getattr(cfg, "diversify_enabled", False):
        return 0.0, 0.0, 1.0
    if getattr(cfg, "diversify_auto", True):
        off, tilt = auto_values(seed)
    else:
        off = float(getattr(cfg, "diversify_offset_bps", 0.0))
        tilt = float(getattr(cfg, "diversify_tilt_bps", 0.0))
    ch = float(getattr(cfg, "diversify_chance_pct", 100.0)) / 100.0
    return off, tilt, min(max(ch, 0.1), 1.0)


def side_add_bps(offset: float, tilt: float, sell_entropy: bool) -> float:
    """How much stricter (bps) the hurdle of one direction gets."""
    return offset + (tilt if sell_entropy else -tilt)


class Chance:
    """Takes `p` of the opening signals (closing trades are never skipped)."""

    def __init__(self, p: float, rng: Optional[random.Random] = None) -> None:
        self.p = p
        self.rng = rng or random.Random()
        self._held: Dict[str, Tuple[float, bool]] = {}
        self.skipped = 0

    def allows(self, key: str, now: Optional[float] = None) -> bool:
        if self.p >= 1.0:
            return True
        now = time.time() if now is None else now
        until, ok = self._held.get(key, (0.0, True))
        if now >= until:
            ok = self.rng.random() < self.p
            self._held[key] = (now + CHANCE_HOLD_SEC, ok)
            if not ok:
                self.skipped += 1
        return ok


def describe(offset: float, tilt: float, chance: float) -> str:
    parts = []
    if offset:
        parts.append(f"порог {offset:+g} bps")
    if tilt:
        parts.append(("охотнее покупает Entropy" if tilt > 0 else
                      "охотнее продаёт Entropy") + f" ({abs(tilt):g} bps)")
    if chance < 1.0:
        parts.append(f"входит в {chance * 100:.0f}% сигналов")
    return " · ".join(parts) if parts else "как у всех (без сдвига)"
