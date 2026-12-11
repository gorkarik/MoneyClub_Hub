#!/usr/bin/env python3
"""Личный отчёт и экспорт CSV по торговле Meteora DLMM LP (Solana).

Читает ТОЛЬКО личные журналы пользователя:
  - logs/meteora_snapshots.csv
  - logs/meteora_events.csv

Использование:
  python tools/meteora_report.py --hours 24
  python tools/meteora_report.py --hours 168 --mode paper
  python tools/meteora_report.py --export-csv logs/meteora_export.csv
"""
from __future__ import annotations

import argparse
import csv
import os
import sys
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
LOG_DIR = os.path.join(ROOT_DIR, "logs")
SNAPSHOTS_CSV = os.path.join(LOG_DIR, "meteora_snapshots.csv")
EVENTS_CSV = os.path.join(LOG_DIR, "meteora_events.csv")


def _read_csv(path: str) -> List[Dict[str, str]]:
    if not os.path.exists(path):
        return []
    with open(path, newline="", encoding="utf-8") as fh:
        return list(csv.DictReader(fh))


def _filter_rows(rows: List[Dict[str, str]], hours: float, mode: str) -> List[Dict[str, str]]:
    cutoff = time.time() - hours * 3600 if hours > 0 else 0.0
    out = []
    for r in rows:
        try:
            ts = float(r.get("ts") or 0)
        except ValueError:
            continue
        if ts < cutoff:
            continue
        if mode != "all" and (r.get("mode") or "") != mode:
            continue
        out.append(r)
    return out


def build_report(hours: float = 24.0, mode: str = "all") -> str:
    snaps = _filter_rows(_read_csv(SNAPSHOTS_CSV), hours, mode)
    events = _filter_rows(_read_csv(EVENTS_CSV), hours, mode)

    if not snaps and not events:
        return (
            "Данных по Meteora LP за выбранный период пока нет.\n"
            "Запустите бумажный тест или реальную торговлю — записи появятся "
            "в logs/meteora_snapshots.csv и logs/meteora_events.csv."
        )

    period_lbl = "всё время" if hours <= 0 else (
        "24 часа" if hours == 24 else ("неделю" if hours == 168 else f"{hours:g} ч")
    )

    lines = [f"Отчёт Meteora DLMM LP (Solana) · период: {period_lbl}"]
    if mode != "all":
        lines.append(f"Фильтр режима: {mode}")

    if snaps:
        first = snaps[0]
        last = snaps[-1]
        t_start = float(first.get("ts") or 0)
        t_end = float(last.get("ts") or 0)
        span_h = max((t_end - t_start) / 3600.0, 0.01)

        start_eq = float(first.get("total_usd") or 0)
        end_eq = float(last.get("total_usd") or 0)
        end_hodl = float(last.get("hodl_usd") or end_eq)
        start_hodl = float(first.get("hodl_usd") or start_eq)

        eq_delta = end_eq - start_eq
        eq_pct = (eq_delta / start_eq * 100.0) if start_eq > 0 else 0.0
        vs_hodl = (end_eq - end_hodl) - (start_eq - start_hodl)
        unclaimed = float(last.get("unclaimed_usd") or 0)

        in_range_ratios = []
        for s in snaps:
            pos_c = int(float(s.get("positions_count") or 0))
            in_c = int(float(s.get("in_range_count") or 0))
            if pos_c > 0:
                in_range_ratios.append(in_c / pos_c)
        in_range_pct = (
            sum(in_range_ratios) / len(in_range_ratios) * 100.0
            if in_range_ratios
            else 0.0
        )

        lines.extend([
            f"Снимков: {len(snaps)} (охвачено ~{span_h:.1f} ч, последний режим: {last.get('mode', '—')})",
            f"Оценка портфеля: ${start_eq:,.2f} -> ${end_eq:,.2f} ({eq_delta:+.2f} USD / {eq_pct:+.2f}%)",
            f"Эффект vs 50/50 HODL: {vs_hodl:+.2f} USD",
            f"Несобранные комиссии сейчас: ${unclaimed:.4f}",
            f"Время в диапазоне (зарабатывает комиссии): {in_range_pct:.1f}%",
        ])

    # Сводка событий
    opens = sum(1 for e in events if e.get("event") == "OPEN")
    rebs = sum(1 for e in events if e.get("event") == "REBALANCE")
    claims = sum(1 for e in events if e.get("event") in ("CLAIM", "CLOSE", "CLOSE_ALL"))
    claimed_fees = sum(float(e.get("fees_usd") or 0) for e in events)
    gas_sol = sum(float(e.get("gas_sol") or 0) for e in events)

    lines.extend([
        "",
        "Личные действия бота:",
        f"  • Открытий позиций: {opens} | Авто-ребалансов: {rebs} | Сборов/закрытий: {claims}",
        f"  • Зафиксировано комиссий в событиях: ${claimed_fees:.4f}",
        f"  • Оценка расхода на газ Solana: {gas_sol:.5f} SOL",
    ])

    # Короткие рекомендации для улучшения настроек
    tips = []
    if snaps:
        if in_range_pct < 65.0 and len(snaps) >= 6:
            tips.append(
                "Время в диапазоне ниже 65%: рынок волатильный — держите стандартный широкий диапазон (34 бина) и не уменьшайте время ожидания."
            )
        elif in_range_pct >= 90.0 and len(snaps) >= 6:
            tips.append(
                "Отличное удержание диапазона (≥90%): стратегия спокойно собирает комиссии без лишних перестановок."
            )
    if rebs >= 4 and hours <= 24:
        tips.append(
            "Много ребалансов за сутки (≥4): рекомендуется увеличить METEORA_REBALANCE_COOLDOWN_H или METEORA_OUT_OF_RANGE_WAIT_MIN."
        )
    if tips:
        lines.append("")
        lines.append("Рекомендации по настройке:")
        for t in tips:
            lines.append(f"  • {t}")

    return "\n".join(lines)


def export_combined_csv(out_path: str, hours: float = 0.0, mode: str = "all") -> Tuple[bool, str]:
    snaps = _filter_rows(_read_csv(SNAPSHOTS_CSV), hours, mode)
    events = _filter_rows(_read_csv(EVENTS_CSV), hours, mode)
    if not snaps and not events:
        return False, "Нет данных для экспорта."

    os.makedirs(os.path.dirname(os.path.realpath(out_path)), exist_ok=True)
    header = [
        "record_type", "ts", "iso", "mode", "event_or_positions",
        "pool", "total_usd", "hodl_usd", "lp_usd", "fees_usd",
        "in_range_count", "sol_price", "gas_sol", "tx_sig", "note",
    ]
    rows = []
    for s in snaps:
        rows.append((
            float(s.get("ts") or 0),
            [
                "SNAPSHOT", s.get("ts", ""), s.get("iso", ""), s.get("mode", ""),
                f"positions={s.get('positions_count', '0')}", "",
                s.get("total_usd", ""), s.get("hodl_usd", ""), s.get("lp_usd", ""),
                s.get("unclaimed_usd", ""), s.get("in_range_count", ""),
                s.get("sol_price", ""), "", "", "",
            ],
        ))
    for e in events:
        rows.append((
            float(e.get("ts") or 0),
            [
                "EVENT", e.get("ts", ""), e.get("iso", ""), e.get("mode", ""),
                e.get("event", ""), e.get("pool", ""),
                e.get("amount_usd", ""), "", "", e.get("fees_usd", ""),
                "", "", e.get("gas_sol", ""), e.get("tx_sig", ""), e.get("note", ""),
            ],
        ))
    rows.sort(key=lambda x: x[0])

    with open(out_path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        for _, r in rows:
            w.writerow(r)

    return True, out_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Отчёт Meteora DLMM LP")
    parser.add_argument("--hours", type=float, default=24.0, help="Период в часах (0 = всё время)")
    parser.add_argument("--mode", choices=["all", "live", "paper"], default="all")
    parser.add_argument("--export-csv", default="", help="Путь для выгрузки объединённого CSV")
    args = parser.parse_args()

    if args.export_csv:
        ok, res = export_combined_csv(args.export_csv, hours=args.hours, mode=args.mode)
        if not ok:
            print(res, file=sys.stderr)
            return 1
        print(f"CSV сохранён: {res}")
        return 0

    print(build_report(hours=args.hours, mode=args.mode))
    return 0


if __name__ == "__main__":
    sys.exit(main())
