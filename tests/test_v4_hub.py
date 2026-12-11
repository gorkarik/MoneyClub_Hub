"""MoneyClub Hub v4.0 tests: new strategies (grid, retrace, agrid), quiet
hours, diversify, spread filters, price-mismatch guard, 2-layer transfer
detector, auto-leverage, .halted persistence, Telegram quiet controls, and
clean Winter Edition branding."""
import asyncio
import datetime
import json
import os
import sys
import time

import pytest
import yaml

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from entropy_arb import agrid, diversify, quiethours, retrace, spreadgate, version  # noqa: E402
from entropy_arb.book import reverse_bps  # noqa: E402
from entropy_arb.config import load_config  # noqa: E402
from entropy_arb.engine import Engine  # noqa: E402
from entropy_arb.risk import LossGuard, Sample  # noqa: E402
from entropy_arb.strategy import MODES, STRATEGIES, strategy_title  # noqa: E402
from test_guard import _arb_engine  # noqa: E402
from test_tickers import BASE, RH  # noqa: E402


def _set_books(eng, e_bid: float, e_ask: float, h_bid: float, h_ask: float) -> None:
    eng.entropy.book.apply_levels([[e_bid, 100.0]], [[e_ask, 100.0]])
    eng.hedge.book.apply_levels([[h_bid, 100.0]], [[h_ask, 100.0]])
    eng.entropy.last_traded_ts = 0.0
    eng.hedge.last_traded_ts = 0.0


def test_branding_and_strategies_list():
    assert version.APP_NAME == "MoneyClub Hub"
    assert version.EDITION == "Winter Edition"
    assert version.VERSION == "4.0"
    assert MODES == ("simultaneous", "volume", "grid", "retrace", "agrid")
    assert "entropy_first" not in STRATEGIES
    assert strategy_title("grid") == "Стратегия 3 · Сетка"
    assert strategy_title("retrace") == "Стратегия 4 · Спокойный откат"
    assert strategy_title("agrid") == "Стратегия 5 · Адаптивная сетка"


def test_quiethours_msk_parsing_and_midnight_wrap():
    wins = quiethours.parse_windows("06:00-11:00, 14:00-15:00, 17:20-18:00")
    assert len(wins) == 3
    # 07:30 UTC == 10:30 MSK -> inside 06:00-11:00
    ts_in = datetime.datetime(2026, 12, 10, 7, 30,
                              tzinfo=datetime.timezone.utc).timestamp()
    assert quiethours.in_quiet_window(ts_in, "06:00-11:00,14:00-15:00") == "06:00-11:00"
    # 09:00 UTC == 12:00 MSK -> outside
    ts_out = datetime.datetime(2026, 12, 10, 9, 0,
                               tzinfo=datetime.timezone.utc).timestamp()
    assert quiethours.in_quiet_window(ts_out, "06:00-11:00,14:00-15:00") is None
    # midnight wrap 23:00-02:00 MSK (20:00-23:00 UTC)
    ts_wrap = datetime.datetime(2026, 12, 10, 22, 15,
                                tzinfo=datetime.timezone.utc).timestamp()
    assert quiethours.in_quiet_window(ts_wrap, "23:00-02:00") == "23:00-02:00"
    assert quiethours.in_quiet_window(ts_in, "") is None


def test_diversify_and_spreadgate():
    o1, t1 = diversify.auto_values("0xabc")
    o2, t2 = diversify.auto_values("0xabc")
    assert (o1, t1) == (o2, t2)
    assert diversify.auto_values("") == (0.0, 0.0)
    assert diversify.side_add_bps(0.5, 0.25, True) == pytest.approx(0.75)
    assert diversify.side_add_bps(0.5, 0.25, False) == pytest.approx(0.25)

    sm = spreadgate.SpreadMeter(hours=6.0)
    now = time.time()
    for i in range(60):
        sm.add(now - 3600 + i * 60, 2.0)
    assert sm.usual() == pytest.approx(2.0)
    assert spreadgate.limit_bps(8.0, 2.5, sm.usual()) == pytest.approx(5.0)
    assert spreadgate.limit_bps(0.0, 0.0, 2.0) is None


def test_agrid_step_and_ladder():
    conf = agrid.AGridConf(step_min_bps=4.0, step_max_bps=8.0,
                           night_start_utc=0, night_end_utc=8, night_mult=1.5)
    ts_day = datetime.datetime(2026, 12, 10, 12, 0,
                               tzinfo=datetime.timezone.utc).timestamp()
    ts_night = datetime.datetime(2026, 12, 10, 2, 0,
                                 tzinfo=datetime.timezone.utc).timestamp()
    assert agrid.step_for(conf, 5.0, ts_day, 6.0) == pytest.approx(5.0)
    assert agrid.step_for(conf, 5.0, ts_night, 6.0) == pytest.approx(7.5)
    assert agrid.step_for(conf, 20.0, ts_night, 6.0) == pytest.approx(8.0)

    lad = agrid.Ladder()
    lad.on_trade(0.0, -1.0, 6.0)
    assert lad.levels == [6.0]
    sell_at, buy_at = lad.bound(10.0, 4.0, -1.0, 4.0, 0.0)
    assert buy_at == pytest.approx(2.0)  # never closes tighter than 6 - 4


def test_engine_grid_strategy_levels_and_execution(tmp_path):
    async def run():
        eng = _arb_engine(tmp_path)
        eng.cfg.exec_mode = "grid"
        eng.cfg.grid_step_bps = 10.0
        eng.cfg.midline_bps = 0.0
        eng.cfg.premium_persist_sec = 0.0
        eng.grid = __import__("entropy_arb.autonomy", fromlist=["Centre"]).Centre(
            __import__("entropy_arb.autonomy", fromlist=["grid_conf"]).grid_conf(24.0), 0.0)
        eng.grid.live = 0.0
        # +11 bps on sell_entropy -> clears 10 bps step
        _set_books(eng, 100.10, 100.12, 99.98, 100.00)
        eng._scan(time.time())
        best = eng._scan(time.time())
        assert best is not None and best[1] is eng.entropy
        # Only +5 bps -> below 10 bps step -> no signal
        _set_books(eng, 100.04, 100.06, 99.99, 100.00)
        assert eng._scan(time.time()) is None
    asyncio.run(run())


def test_engine_retrace_strategy_arms_waits_fires_and_closes(tmp_path):
    async def run():
        eng = _arb_engine(tmp_path)
        eng.cfg.exec_mode = "retrace"
        eng.cfg.midline_bps = 0.0
        eng.cfg.premium_persist_sec = 0.0
        eng.cfg.cooldown_sec = 0.0
        eng.retrace_tracker = retrace.RetraceTracker(
            retrace.RetraceConf(entry_bps=9.0, pullback_bps=2.5, exit_bps=1.0))

        # 1) Impulse hits +10.0 bps (>= 9.0) -> persistence arms, then RetraceTracker arms peak & waits
        _set_books(eng, 100.15, 100.16, 99.99, 100.00)
        assert eng._scan(time.time()) is None
        assert eng._scan(time.time()) is None
        assert "sell_entropy" in eng.retrace_tracker.peaks
        first_pk = eng.retrace_tracker.peaks["sell_entropy"]
        assert first_pk >= 9.0
        assert eng.retrace_waits == 1

        # 2) Further spike +18 bps -> updates peak, still holds
        _set_books(eng, 100.20, 100.21, 99.99, 100.00)
        assert eng._scan(time.time()) is None
        assert eng.retrace_tracker.peaks["sell_entropy"] > first_pk

        # 3) Calm pullback (-4 bps from ~20 bps peak, well above floor 6.5) -> FIRES!
        _set_books(eng, 100.14, 100.15, 99.99, 100.00)
        best = eng._scan(time.time())
        assert best is not None and best[1] is eng.entropy

        # 4) Execute trade & test close without waiting for pullback
        await eng._execute(*best)
        assert "sell_entropy" not in eng.retrace_tracker.peaks
        # Short Entropy, so buy_entropy closes smoothly at exit_bps=1.0
        _set_books(eng, 99.94, 99.95, 100.02, 100.04)
        eng._scan(time.time())
        close_best = eng._scan(time.time())
        assert close_best is not None and close_best[0] is eng.entropy

        # 5) Impulse fading back to centre (< 2.0 bps) disarms cleanly
        _set_books(eng, 100.15, 100.16, 99.99, 100.00)
        assert eng._scan(time.time()) is None
        assert eng._scan(time.time()) is None
        assert "sell_entropy" in eng.retrace_tracker.peaks
        _set_books(eng, 100.00, 100.01, 100.00, 100.01)
        assert eng._scan(time.time()) is None
        assert "sell_entropy" not in eng.retrace_tracker.peaks
    asyncio.run(run())


def test_quiet_hours_spread_pending_and_price_mismatch_guards(tmp_path):
    async def run():
        eng = _arb_engine(tmp_path)
        eng.cfg.premium_persist_sec = 0.0
        eng.cfg.upper_bps = 4.0
        eng.cfg.lower_bps = 4.0

        # Price mismatch > 20% blocks both _scan and _maker_ok
        _set_books(eng, 125.0, 125.1, 100.0, 100.1)
        assert eng._price_mismatch_blocks()
        assert eng._scan(time.time()) is None
        assert not eng._maker_ok()

        # Restore aligned books (+10 bps sell_entropy)
        _set_books(eng, 100.10, 100.11, 99.99, 100.00)
        assert not eng._price_mismatch_blocks()

        # Quiet hours block opening, NEVER closing
        eng.cfg.quiet_hours_msk = "00:00-23:59"
        assert eng._scan(time.time()) is None
        eng.entropy.position = 1.0  # long Entropy -> sell_entropy now CLOSES
        eng._scan(time.time())
        assert eng._scan(time.time()) is not None
        eng.entropy.position = 0.0
        eng.cfg.quiet_hours_msk = ""

        # LossGuard pending blocks opening, allows closing
        eng.risk_guard = LossGuard(100.0, 2.0, 5.0)
        eng.risk_guard.observe(Sample(97.0, {"entropy": time.time(), "hedge": time.time()}, time.time()))
        assert eng.risk_guard.pending is not None
        assert eng._scan(time.time()) is None
        eng.entropy.position = 1.0
        eng._scan(time.time())
        assert eng._scan(time.time()) is not None
        eng.entropy.position = 0.0
        eng.risk_guard = None

        # Combined spread gate blocks wide book openings, allows closes
        eng.cfg.combined_spread_max_bps = 6.0
        _set_books(eng, 100.10, 100.18, 99.95, 100.00)  # 8 bps + 5 bps = 13 bps > 6
        assert eng._scan(time.time()) is None
        eng.entropy.position = 1.0
        eng._scan(time.time())
        assert eng._scan(time.time()) is not None
    asyncio.run(run())


def test_detect_transfer_2layer_and_halted_marker(tmp_path, monkeypatch):
    eng = _arb_engine(tmp_path)
    eng.session_base_total = 200.0
    eng.risk_guard = LossGuard(200.0, 2.0, 5.0)
    eng._prev_risk_total = 200.0
    eng._prev_risk_vals = {"entropy": 100.0, "hedge": 100.0}
    eng.last_trade_ts = 0.0

    # HL official ledger deposit of +50
    async def ledger(_since_ms):
        return [("tx1", 50.0, "deposit")]
    eng.entropy.fetch_ledger_transfers = ledger
    now = time.time()
    s1 = Sample(250.0, {"entropy": now, "hedge": now}, now)
    tr = asyncio.run(eng._detect_transfer(s1, {"entropy": 150.0, "hedge": 100.0}))
    assert tr == pytest.approx(50.0)
    assert eng.session_base_total == pytest.approx(250.0)
    assert eng.risk_guard.base_total == pytest.approx(250.0)

    # Loss on hedge venue (-10) is NEVER erased as a withdrawal!
    s2 = Sample(240.0, {"entropy": now, "hedge": now}, now)
    tr2 = asyncio.run(eng._detect_transfer(s2, {"entropy": 150.0, "hedge": 90.0}))
    assert tr2 == 0.0
    assert eng.risk_guard.base_total == pytest.approx(250.0)

    # _trip writes .halted marker even if flatten returns False
    async def no_flatten(_why):
        return False
    eng._flatten = no_flatten
    asyncio.run(eng._trip(10.0))
    halted_path = os.path.join(os.path.dirname(eng.cfg.trades_csv), ".halted")
    assert os.path.exists(halted_path)
    assert json.load(open(halted_path))["reason"] == "loss_limit"


def test_apply_leverage_and_tgcontrol_quiet_controls(tmp_path, monkeypatch):
    eng = _arb_engine(tmp_path)
    eng.cfg.leverage = 5
    calls = []
    eng.entropy.max_leverage = 3
    eng.hedge.max_leverage = 10

    async def set_e(lev):
        calls.append(("e", lev))
    async def set_h(lev):
        calls.append(("h", lev))
    eng.entropy.set_leverage = set_e
    eng.hedge.set_leverage = set_h
    asyncio.run(eng._apply_leverage())
    assert eng.leverage_set == 3
    assert calls == [("e", 3), ("h", 3)]

    import club
    import tgcontrol
    monkeypatch.chdir(tmp_path)
    (tmp_path / "config.example.yaml").write_text(
        open(os.path.join(os.path.dirname(__file__), "..", "config.example.yaml"),
             encoding="utf-8").read())
    (tmp_path / "config.yaml").write_text(BASE)
    monkeypatch.setattr(club, "APP_DIR", str(tmp_path))
    monkeypatch.setattr(club, "LOG_DIR", str(tmp_path / "logs"))
    monkeypatch.setattr(club, "CONFIG", str(tmp_path / "config.yaml"))
    monkeypatch.setattr(club, "CONFIG_EXAMPLE", str(tmp_path / "config.example.yaml"))
    monkeypatch.setattr(club, "TICKERS_DIR", str(tmp_path / "tickers"))
    monkeypatch.setattr(club, "find_bots", lambda: [])
    club.ensure_ticker_files()
    cfg = load_config(str(tmp_path / "config.yaml"), "/nonexistent",
                      symbol="SNDK", hedge_venue=RH)
    assert cfg.leverage == 3

    from test_tgcontrol import FakeApi
    api = FakeApi()
    ctl = tgcontrol.Control(api)
    ctl.handle("button", "qh:toggle")
    assert club.cfg_values()["quiet_hours_msk"] != ""
    ctl.handle("text", "/quiet off")
    assert club.cfg_values()["quiet_hours_msk"] == ""
    ctl.handle("text", "/quiet 07:00-09:00")
    assert club.cfg_values()["quiet_hours_msk"] == "07:00-09:00"
    assert "07:00-09:00" in ctl.api.last()
    assert tgcontrol.HEADER.startswith("❄️🎄 <b>MoneyClub Hub</b>")


def test_cli_hub_render_halted_resume_and_clean_branding(tmp_path, monkeypatch):
    import club
    from rich.console import Console

    root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    monkeypatch.chdir(tmp_path)
    (tmp_path / "config.example.yaml").write_text(
        open(os.path.join(root, "config.example.yaml"), encoding="utf-8").read())
    (tmp_path / "config.yaml").write_text(BASE)
    monkeypatch.setattr(club, "APP_DIR", str(tmp_path))
    monkeypatch.setattr(club, "LOG_DIR", str(tmp_path / "logs"))
    monkeypatch.setattr(club, "CONFIG", str(tmp_path / "config.yaml"))
    monkeypatch.setattr(club, "CONFIG_EXAMPLE", str(tmp_path / "config.example.yaml"))
    monkeypatch.setattr(club, "TICKERS_DIR", str(tmp_path / "tickers"))
    monkeypatch.setattr(club, "ENV_FILE", str(tmp_path / ".env"))
    monkeypatch.setattr(club, "HALTED_FILE", str(tmp_path / "logs" / ".halted"))
    monkeypatch.setattr(club, "AUTORUN_FILE", str(tmp_path / "logs" / ".autorun"))
    monkeypatch.setattr(club, "AUTORUN_LOG", str(tmp_path / "logs" / ".autorun_restarts"))
    monkeypatch.setattr(club, "find_bots", lambda: [])
    club.ensure_ticker_files()

    rec = Console(record=True, width=140)
    monkeypatch.setattr(club, "console", rec)
    monkeypatch.setattr(club, "clear", lambda: None)
    monkeypatch.setattr(club.meteora_ctl, "status_summary",
                        lambda: {"running": False, "mode": "paper", "state": None})
    club.main_screen()
    out = rec.export_text()
    assert "MoneyClub Hub" in out
    assert "Entropy Arb" in out
    assert "Meteora LP" in out

    # .halted blocks cron auto-resume
    os.makedirs(tmp_path / "logs", exist_ok=True)
    club.autorun_save(RH, "SNDK", False)
    (tmp_path / "logs" / ".halted").write_text('{"reason":"loss_limit"}')
    launched = []
    monkeypatch.setattr(club, "launch_bot", lambda *a: launched.append(a) or True)
    monkeypatch.setattr(club, "tg_listener", lambda *a, **k: None)
    monkeypatch.setattr(club.meteora_ctl, "resume_if_needed", lambda: None)
    assert club.resume_main() == 0
    assert launched == []

    # Clean branding across deliverables (zero old author/license tokens)
    forbidden = ("yourQuantGuy", "MoneyClub_entropybot",
                 "money-club-3", "moneyclub3")
    for rel in ("LICENSE", "README.md", "install.sh", "club.py",
                "tgcontrol.py", "meteora_lp/controller.py"):
        txt = open(os.path.join(root, rel), encoding="utf-8").read()
        for bad in forbidden:
            assert bad not in txt, f"{bad!r} found in {rel}"
