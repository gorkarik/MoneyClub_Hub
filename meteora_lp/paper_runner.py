#!/usr/bin/env python3
"""Личная бумажная торговля Meteora DLMM LP (Solana) для MoneyClub v3.

Работает на чистом Python без приватного ключа и без Node.js.
Пользователь задаёт любую виртуальную сумму депозита (--deposit), а бот
в реальном времени берёт цены и комиссии с официального API Meteora
(dlmm.datapi.meteora.ag) и моделирует работу на 1–3 консервативных парах:
  - SOL-USDC (binStep=10, 0.1% fee)
  - WBTC-SOL (binStep=5, 0.03% fee)
  - JLP-SOL  (binStep=50, 0.1% fee)

Никакого теневого сбора данных: записываются только личные сделки и снимки
этой симуляции в logs/meteora_events.csv и logs/meteora_snapshots.csv.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import signal
import ssl
import sys
import time
import urllib.request
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
LOG_DIR = os.path.join(ROOT_DIR, "logs")
PAPER_STATE_PATH = os.path.join(LOG_DIR, "meteora_paper_state.json")
EVENTS_CSV = os.path.join(LOG_DIR, "meteora_events.csv")
SNAPSHOTS_CSV = os.path.join(LOG_DIR, "meteora_snapshots.csv")

EVENTS_HEADER = [
    "ts", "iso", "mode", "event", "pool", "amount_usd",
    "fees_usd", "gas_sol", "tx_sig", "note",
]
SNAPSHOTS_HEADER = [
    "ts", "iso", "mode", "sol_price", "wallet_usd", "lp_usd",
    "unclaimed_usd", "total_usd", "hodl_usd", "in_range_count",
    "positions_count", "sol_balance", "usdc_balance",
]

# 5 супер-консервативных пар (единый белый список с боевым ботом)
CONSERVATIVE_POOLS = [
    {
        "address": "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
        "pair": "SOL-USDC",
        "label": "SOL-USDC (binStep=10, 0.1% fee)",
        "quote": "USDC",
        "range_pct": 0.035,
    },
    {
        "address": "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r",
        "pair": "cbBTC-USDC",
        "label": "cbBTC-USDC (binStep=4, 0.04% fee)",
        "quote": "USDC",
        "range_pct": 0.025,
    },
    {
        "address": "4kdxjt8pKEW4qV4ji4HANixwswDJw3Egn8L4x2BEWQqT",
        "pair": "WBTC-SOL",
        "label": "WBTC-SOL (binStep=5, 0.03% fee)",
        "quote": "SOL",
        "range_pct": 0.030,
    },
    {
        "address": "8e8EiakqpXzeJoZ1h5ZrTSN6SsXXukP2JN2E9N6cFwKm",
        "pair": "JLP-SOL",
        "label": "JLP-SOL (binStep=50, 0.1% fee)",
        "quote": "SOL",
        "range_pct": 0.045,
    },
    {
        "address": "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg",
        "pair": "JUP-SOL",
        "label": "JUP-SOL (binStep=80, 0.15% fee)",
        "quote": "SOL",
        "range_pct": 0.055,
    },
]

OUT_OF_RANGE_WAIT_SEC = 210 * 60
REBALANCE_COOLDOWN_SEC = 6 * 3600
EST_GAS_SOL = 0.0002
POLL_INTERVAL_SEC = 180


def _ssl_context() -> ssl.SSLContext:
    for ca in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"):
        if os.path.exists(ca):
            return ssl.create_default_context(cafile=ca)
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


SSL_CTX = _ssl_context()


def recommended_pools_count(deposit_usd: float) -> int:
    if deposit_usd >= 300:
        return 3
    if deposit_usd >= 90:
        return 2
    return 1


def fetch_pool_api(address: str) -> Optional[dict]:
    url = f"https://dlmm.datapi.meteora.ag/pools/{address}"
    req = urllib.request.Request(url, headers={"User-Agent": "MoneyClub-MeteoraLP/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=10, context=SSL_CTX) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def calc_clmm_value_usd(
    deposit_usd: float,
    p_entry: float,
    p_low: float,
    p_high: float,
    p_now: float,
    quote_entry_usd: float,
    quote_now_usd: float,
) -> float:
    """Точная формула стоимости концентрированной LP-позиции (Uniswap v3 / DLMM)."""
    if p_entry <= 0 or p_low <= 0 or p_high <= p_low or p_now <= 0:
        return deposit_usd
    sa, sb, s0 = math.sqrt(p_low), math.sqrt(p_high), math.sqrt(p_entry)
    # Доля депозита в единицах котируемой валюты (quote)
    deposit_q = deposit_usd / max(quote_entry_usd, 1e-9)
    denom = (s0 - sa) + (1.0 / s0 - 1.0 / sb) * p_entry
    if denom <= 0:
        return deposit_usd
    liq = deposit_q / denom
    if p_now <= p_low:
        x_amt = liq * (1.0 / sa - 1.0 / sb)
        y_amt = 0.0
    elif p_now >= p_high:
        x_amt = 0.0
        y_amt = liq * (sb - sa)
    else:
        sn = math.sqrt(p_now)
        x_amt = liq * (1.0 / sn - 1.0 / sb)
        y_amt = liq * (sn - sa)
    val_q = x_amt * p_now + y_amt
    return val_q * quote_now_usd


def calibrated_boost(range_pct: float) -> float:
    """Калиброванный множитель комиссий относительно активного TVL пула (~±8%)."""
    theoretical = 1.0 / max(1.0 - math.sqrt(1.0 / (1.0 + range_pct)), 1e-6)
    return max(0.65, min(1.6, theoretical / 13.5))


def _ensure_csv(path: str, header: List[str]) -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    if not os.path.exists(path):
        with open(path, "w", newline="", encoding="utf-8") as fh:
            csv.writer(fh).writerow(header)


def append_event(event: str, pool: str, amount_usd: float = 0.0,
                 fees_usd: float = 0.0, gas_sol: float = 0.0, note: str = "") -> None:
    _ensure_csv(EVENTS_CSV, EVENTS_HEADER)
    ts = int(time.time())
    iso = datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()
    with open(EVENTS_CSV, "a", newline="", encoding="utf-8") as fh:
        csv.writer(fh).writerow([
            ts, iso, "paper", event, pool,
            f"{amount_usd:.4f}", f"{fees_usd:.4f}", f"{gas_sol:.6f}", "", note,
        ])


def append_snapshot(state: dict) -> None:
    _ensure_csv(SNAPSHOTS_CSV, SNAPSHOTS_HEADER)
    ts = int(time.time())
    iso = datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()
    in_range = sum(1 for p in state["positions"] if p["inRange"])
    with open(SNAPSHOTS_CSV, "a", newline="", encoding="utf-8") as fh:
        csv.writer(fh).writerow([
            ts, iso, "paper",
            f"{state['solPriceUsd']:.4f}",
            f"{state['walletFreeUsd']:.4f}",
            f"{state['lpUsd']:.4f}",
            f"{state['unclaimedUsd']:.4f}",
            f"{state['totalUsd']:.4f}",
            f"{state['hodlUsd']:.4f}",
            in_range,
            len(state["positions"]),
            f"{state['walletSol']:.6f}",
            f"{state['walletUsdc']:.4f}",
        ])


def save_paper_state(state: dict) -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    tmp = PAPER_STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, PAPER_STATE_PATH)


def load_paper_state() -> Optional[dict]:
    try:
        with open(PAPER_STATE_PATH, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def _load_user_settings() -> dict:
    try:
        from meteora_lp import controller as mc
        return mc.load_settings()
    except Exception:
        return {
            "enabled_pools": [p["pair"] for p in CONSERVATIVE_POOLS],
            "allocation_mode": "smart_rotation",
            "min_fee_tvl_24h_pct": 0.25,
            "rotation_ratio": 2.0,
            "rotation_cooldown_hours": 24,
        }


def init_paper_state(deposit_usd: float, market: Dict[str, dict]) -> dict:
    settings = _load_user_settings()
    enabled = set(settings.get("enabled_pools") or [p["pair"] for p in CONSERVATIVE_POOLS])
    pool_candidates = [p for p in CONSERVATIVE_POOLS if p["pair"] in enabled] or list(CONSERVATIVE_POOLS)

    # Сортируем кандидатов по реальной доходности 24h Fee/TVL (лучшие первыми)
    def _fee_rate(cfg: dict) -> float:
        d = market.get(cfg["address"]) or {}
        return float((d.get("fee_tvl_ratio") or {}).get("24h") or 0.0)

    pool_candidates.sort(key=_fee_rate, reverse=True)

    sol_data = market.get(CONSERVATIVE_POOLS[0]["address"]) or {}
    sol_price = float(sol_data.get("current_price") or 100.0)
    by_cap = recommended_pools_count(deposit_usd)
    mode = settings.get("allocation_mode", "smart_rotation")
    mode_cap = (2 if deposit_usd >= 300 else 1) if mode == "smart_rotation" else by_cap
    n_pools = max(1, min(len(pool_candidates), by_cap, mode_cap))
    chosen = pool_candidates[:n_pools]
    per_pool = deposit_usd / len(chosen)
    now = time.time()

    positions = []
    for cfg in chosen:
        d = market.get(cfg["address"]) or {}
        price = float(d.get("current_price") or (sol_price if cfg["quote"] == "USDC" else 1.0))
        quote_usd = 1.0 if cfg["quote"] == "USDC" else sol_price
        rng = cfg["range_pct"]
        p_low = price * (1.0 - rng)
        p_high = price * (1.0 + rng)
        positions.append({
            "poolAddress": cfg["address"],
            "pair": cfg["pair"],
            "label": cfg["label"],
            "quote": cfg["quote"],
            "rangePct": rng,
            "depositUsd": round(per_pool, 4),
            "entryPrice": price,
            "quoteEntryUsd": quote_usd,
            "lowerPrice": p_low,
            "upperPrice": p_high,
            "currentPrice": price,
            "lpUsd": round(per_pool, 4),
            "unclaimedUsd": 0.0,
            "claimedUsd": 0.0,
            "inRange": True,
            "outOfRangeSince": None,
            "lastRebalanceAt": now,
            "outOfRangeMinutes": 0.0,
            "binRange": f"{p_low:.4g}..{p_high:.4g}",
        })
        append_event(
            "OPEN", cfg["pair"], amount_usd=per_pool, gas_sol=EST_GAS_SOL,
            note=f"Бумажный вход ±{rng * 100:.1f}%",
        )

    state = {
        "mode": "paper",
        "startedAt": int(now),
        "updatedAt": int(now),
        "initialDepositUsd": round(deposit_usd, 4),
        "solPriceUsd": round(sol_price, 4),
        "walletSol": 0.12,
        "walletUsdc": 0.0,
        "walletFreeUsd": 0.0,
        "lpUsd": round(deposit_usd, 4),
        "unclaimedUsd": 0.0,
        "totalFeesClaimedUsd": 0.0,
        "totalGasSol": round(EST_GAS_SOL * len(positions), 6),
        "totalUsd": round(deposit_usd, 4),
        "hodlAnchorSol": (deposit_usd / 2.0) / max(sol_price, 1e-6),
        "hodlAnchorUsdc": deposit_usd / 2.0,
        "hodlUsd": round(deposit_usd, 4),
        "rebalancesCount": 0,
        "maxPoolsTarget": n_pools,
        "positions": positions,
        "lastError": "",
    }
    save_paper_state(state)
    append_snapshot(state)
    return state


def step_paper(state: dict, dt_sec: float, market: Dict[str, dict]) -> dict:
    sol_data = market.get(CONSERVATIVE_POOLS[0]["address"]) or {}
    sol_price = float(sol_data.get("current_price") or state["solPriceUsd"] or 100.0)
    now = time.time()

    total_lp = 0.0
    total_unclaimed = 0.0
    for pos in state["positions"]:
        d = market.get(pos["poolAddress"])
        if not d:
            total_lp += pos["lpUsd"]
            total_unclaimed += pos["unclaimedUsd"]
            continue
        price = float(d.get("current_price") or pos["currentPrice"])
        tvl = float(d.get("tvl") or 0.0)
        fees_24h = float((d.get("fees") or {}).get("24h") or 0.0)
        quote_now_usd = 1.0 if pos["quote"] == "USDC" else sol_price

        lp_val = calc_clmm_value_usd(
            pos["depositUsd"],
            pos["entryPrice"],
            pos["lowerPrice"],
            pos["upperPrice"],
            price,
            pos["quoteEntryUsd"],
            quote_now_usd,
        )
        in_range = pos["lowerPrice"] <= price <= pos["upperPrice"]
        pos["currentPrice"] = price
        pos["lpUsd"] = round(lp_val, 4)
        pos["inRange"] = in_range

        if in_range and tvl > 0 and fees_24h > 0:
            share = lp_val / tvl
            boost = calibrated_boost(pos["rangePct"])
            earned = fees_24h * share * boost * (dt_sec / 86400.0)
            pos["unclaimedUsd"] = round(pos["unclaimedUsd"] + earned, 6)
            pos["outOfRangeSince"] = None
            pos["outOfRangeMinutes"] = 0.0
        elif not in_range:
            if pos["outOfRangeSince"] is None:
                pos["outOfRangeSince"] = now
            waited = now - float(pos["outOfRangeSince"])
            pos["outOfRangeMinutes"] = round(waited / 60.0, 1)
            since_reb = now - float(pos.get("lastRebalanceAt") or 0.0)
            if waited >= OUT_OF_RANGE_WAIT_SEC and since_reb >= REBALANCE_COOLDOWN_SEC:
                # Авто-ребаланс в бумажном режиме (с учётом газа)
                claimed = pos["unclaimedUsd"]
                pos["claimedUsd"] = round(pos.get("claimedUsd", 0.0) + claimed, 6)
                state["totalFeesClaimedUsd"] = round(
                    state["totalFeesClaimedUsd"] + claimed, 6
                )
                state["totalGasSol"] = round(state["totalGasSol"] + EST_GAS_SOL * 2, 6)
                state["rebalancesCount"] += 1
                new_dep = lp_val + claimed - (EST_GAS_SOL * 2 * sol_price)
                rng = pos["rangePct"]
                pos["depositUsd"] = round(max(1.0, new_dep), 4)
                pos["entryPrice"] = price
                pos["quoteEntryUsd"] = quote_now_usd
                pos["lowerPrice"] = price * (1.0 - rng)
                pos["upperPrice"] = price * (1.0 + rng)
                pos["binRange"] = f"{pos['lowerPrice']:.4g}..{pos['upperPrice']:.4g}"
                pos["lpUsd"] = pos["depositUsd"]
                pos["unclaimedUsd"] = 0.0
                pos["inRange"] = True
                pos["outOfRangeSince"] = None
                pos["outOfRangeMinutes"] = 0.0
                pos["lastRebalanceAt"] = now
                append_event(
                    "REBALANCE", pos["pair"], amount_usd=pos["depositUsd"],
                    fees_usd=claimed, gas_sol=EST_GAS_SOL * 2,
                    note="Бумажный авто-ребаланс",
                )

        total_lp += pos["lpUsd"]
        total_unclaimed += pos["unclaimedUsd"]

    hodl_usd = state["hodlAnchorSol"] * sol_price + state["hodlAnchorUsdc"]
    gas_cost_usd = state["totalGasSol"] * sol_price
    total_usd = total_lp + total_unclaimed + state["totalFeesClaimedUsd"] - gas_cost_usd

    state["updatedAt"] = int(now)
    state["solPriceUsd"] = round(sol_price, 4)
    state["lpUsd"] = round(total_lp, 4)
    state["unclaimedUsd"] = round(total_unclaimed, 4)
    state["totalUsd"] = round(total_usd, 4)
    state["hodlUsd"] = round(hodl_usd, 4)
    state["lastError"] = ""
    save_paper_state(state)
    append_snapshot(state)
    return state


def fetch_all_conservative() -> Dict[str, dict]:
    out = {}
    for cfg in CONSERVATIVE_POOLS:
        d = fetch_pool_api(cfg["address"])
        if d:
            out[cfg["address"]] = d
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="MoneyClub Meteora LP Paper Runner")
    parser.add_argument("--deposit", type=float, default=100.0,
                        help="Виртуальный депозит в USD (любая сумма >= $15)")
    parser.add_argument("--reset", action="store_true",
                        help="Начать новую бумажную сессию с указанной суммой")
    parser.add_argument("--once", action="store_true",
                        help="Сделать один шаг и выйти (для тестов)")
    args = parser.parse_args()

    deposit = max(15.0, float(args.deposit))
    running = True

    def _stop(_sig, _frame):
        nonlocal running
        running = False

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    market = fetch_all_conservative()
    state = None if args.reset else load_paper_state()
    if state is None or abs(float(state.get("initialDepositUsd") or 0) - deposit) > 0.01:
        state = init_paper_state(deposit, market)
        print(
            f"[METEORA PAPER] Старт новой симуляции на ${deposit:.2f} "
            f"({len(state['positions'])} консервативных пула)",
            flush=True,
        )
    else:
        print(
            f"[METEORA PAPER] Продолжаю симуляцию на ${state['initialDepositUsd']:.2f}",
            flush=True,
        )

    if args.once:
        step_paper(state, POLL_INTERVAL_SEC, market)
        return 0

    last_ts = time.time()
    while running:
        for _ in range(POLL_INTERVAL_SEC):
            if not running:
                break
            time.sleep(1)
        if not running:
            break
        now = time.time()
        dt = max(1.0, now - last_ts)
        last_ts = now
        try:
            market = fetch_all_conservative()
            state = step_paper(state, dt, market)
            in_r = sum(1 for p in state["positions"] if p["inRange"])
            print(
                f"[METEORA PAPER] SOL=${state['solPriceUsd']:.2f} | "
                f"Итого=${state['totalUsd']:.2f} (HODL=${state['hodlUsd']:.2f}) | "
                f"В диапазоне={in_r}/{len(state['positions'])} | "
                f"Комиссии=${state['unclaimedUsd'] + state['totalFeesClaimedUsd']:.4f}",
                flush=True,
            )
        except Exception as e:
            state["lastError"] = str(e)
            save_paper_state(state)
            print(f"[METEORA PAPER] Ошибка шага: {e}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
