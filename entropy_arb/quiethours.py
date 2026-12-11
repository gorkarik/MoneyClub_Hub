"""Time-of-day entry pause windows (MSK / UTC+3) for MoneyClub Hub.

Closing trades are never blocked; only opening / adding to positions is
held during configured windows (e.g. "06:00-11:00,14:00-15:00,17:20-18:00").
Users can turn this off at any time from Settings or Telegram.
"""
from __future__ import annotations

import time
from typing import List, Optional, Tuple

MSK_OFFSET_SEC = 3 * 3600
DEFAULT_QUIET_HOURS = "06:00-11:00,14:00-15:00,17:20-18:00"


def _parse_hm(token: str) -> int:
    s = token.strip()
    if ":" in s:
        h_s, m_s = s.split(":", 1)
        h, m = int(h_s), int(m_s)
    else:
        h, m = int(s), 0
    if h == 24 and m == 0:
        return 1440
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise ValueError(f"bad time: {token!r}")
    return h * 60 + m


def parse_windows(spec: str) -> List[Tuple[int, int, str]]:
    """Parse '06:00-11:00,14:00-15:00,17:20-18:00' into (start, end, label)."""
    out: List[Tuple[int, int, str]] = []
    for raw in (spec or "").split(","):
        part = raw.strip()
        if not part:
            continue
        if "-" not in part:
            raise ValueError(f"quiet_hours window needs '-': {part!r}")
        a, b = part.split("-", 1)
        s, e = _parse_hm(a), _parse_hm(b)
        if s == e:
            raise ValueError(f"quiet_hours empty window: {part!r}")
        out.append((s, e, part))
    return out


def in_quiet_window(now_ts: float, spec: str,
                    tz_offset_sec: int = MSK_OFFSET_SEC) -> Optional[str]:
    """Return matching window label if now_ts (in MSK) is inside a quiet window."""
    if not spec or not spec.strip():
        return None
    windows = parse_windows(spec)
    if not windows:
        return None
    tm = time.gmtime(now_ts + tz_offset_sec)
    minute = tm.tm_hour * 60 + tm.tm_min
    for s, e, label in windows:
        if s < e:
            if s <= minute < e:
                return label
        else:
            if minute >= s or minute < e:
                return label
    return None
