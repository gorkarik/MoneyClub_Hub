#!/usr/bin/env python3
"""Терминальный дашборд Meteora DLMM LP (Solana) в стиле MoneyClub v3.

Открывается из общего меню `moneyclub` -> `1. Дашборд`.
Показывает состояние Meteora LP (PAPER или LIVE), резерв SOL, открытые пулы,
начисленные комиссии, сравнение с HODL и последние личные события.
Выход в меню — клавиша Q (или Ctrl+C).
"""
from __future__ import annotations

import csv
import os
import select
import sys
import termios
import time
import tty
from datetime import datetime

from rich.console import Console
from rich.layout import Layout
from rich.live import Live
from rich.panel import Panel
from rich.table import Table
from rich.text import Text

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, ROOT_DIR)

from meteora_lp import controller as mc  # noqa: E402


def _read_recent_events(limit: int = 8):
    if not os.path.exists(mc.EVENTS_CSV):
        return []
    rows = []
    try:
        with open(mc.EVENTS_CSV, newline="", encoding="utf-8") as fh:
            for r in csv.DictReader(fh):
                rows.append(r)
    except Exception:
        return []
    return rows[-limit:][::-1]


def build_view() -> Panel:
    info = mc.status_summary()
    running = info["running"]
    mode = info["mode"]
    st = info["state"] or {}

    status_badge = (
        "[bold green]● РАБОТАЕТ[/bold green]" if running else "[bold yellow]⏹ ОСТАНОВЛЕН[/bold yellow]"
    )
    mode_badge = (
        "[bold cyan]LIVE (реальные средства)[/bold cyan]"
        if mode == "live"
        else "[bold magenta]PAPER (бумажный тест)[/bold magenta]"
        if mode == "paper"
        else "[dim]не запускался[/dim]"
    )

    grid = Table.grid(expand=True, padding=(0, 1))
    grid.add_column(ratio=1)

    # Верхняя сводка
    sol_price = float(st.get("solPriceUsd") or 0)
    total_usd = float(st.get("totalUsd") or 0)
    hodl_usd = float(st.get("hodlUsd") or 0)
    lp_usd = float(st.get("lpUsd") or 0)
    unclaimed = float(st.get("unclaimedUsd") or 0)
    claimed = float(st.get("totalFeesClaimedUsd") or 0)
    wallet_sol = float(st.get("walletSol") or 0)
    wallet_usdc = float(st.get("walletUsdc") or 0)
    vs_hodl = total_usd - hodl_usd
    vs_color = "green" if vs_hodl >= 0 else "red"
    updated = st.get("updatedAt")
    upd_str = (
        datetime.fromtimestamp(updated).strftime("%H:%M:%S")
        if updated
        else "—"
    )

    summary = Table.grid(expand=True, padding=(0, 2))
    summary.add_column(style="bold")
    summary.add_column()
    summary.add_column(style="bold")
    summary.add_column()

    summary.add_row(
        "Статус:", f"{status_badge}  ·  {mode_badge}",
        "Обновлено:", upd_str,
    )
    summary.add_row(
        "Итого оценка:", f"[bold]${total_usd:,.2f}[/bold] (в LP: ${lp_usd:,.2f})",
        "vs 50/50 HODL:", f"[{vs_color}]{vs_hodl:+.2f} USD[/{vs_color}]",
    )
    summary.add_row(
        "Комиссии:", f"[green]+${unclaimed + claimed:.4f}[/green] (к сбору ${unclaimed:.4f})",
        "Цена SOL:", f"${sol_price:.2f}" if sol_price > 0 else "—",
    )
    if mode == "live":
        res_ok = wallet_sol >= 0.12
        res_txt = "[green]OK[/green]" if res_ok else "[red]МАЛО (<0.12 SOL)[/red]"
        summary.add_row(
            "Кошелёк:", f"{wallet_sol:.4f} SOL + ${wallet_usdc:.2f} USDC",
            "Резерв SOL:", res_txt,
        )
    else:
        init_dep = float(st.get("initialDepositUsd") or 0)
        pnl_p = total_usd - init_dep
        p_col = "green" if pnl_p >= 0 else "red"
        summary.add_row(
            "Вирт. депозит:", f"${init_dep:,.2f}",
            "Итог к старту:", f"[{p_col}]{pnl_p:+.2f} USD[/{p_col}]",
        )

    grid.add_row(Panel(summary, title="🌊 MONEY CLUB · Meteora DLMM LP (Solana)", border_style="cyan"))

    # Таблица позиций
    pt = Table(title="Открытые консервативные пулы (белый список)", expand=True)
    pt.add_column("Пара", style="bold")
    pt.add_column("В пуле", justify="right")
    pt.add_column("Комиссии", justify="right", style="green")
    pt.add_column("Диапазон", justify="center")
    pt.add_column("Статус", justify="center")

    positions = st.get("positions") or []
    if positions:
        for p in positions:
            in_r = p.get("inRange", False)
            st_lbl = (
                "[green]🟢 В диапазоне[/green]"
                if in_r
                else f"[yellow]🟡 Вне ({p.get('outOfRangeMinutes', 0):.0f} мин)[/yellow]"
            )
            pt.add_row(
                str(p.get("pair") or p.get("label")),
                f"${float(p.get('lpUsd') or 0):,.2f}",
                f"${float(p.get('unclaimedUsd') or 0):.4f}",
                str(p.get("binRange") or "—"),
                st_lbl,
            )
    else:
        pt.add_row("[dim]Нет открытых позиций[/dim]", "—", "—", "—", "—")
    grid.add_row(pt)

    # Последние личные события
    et = Table(title="Последние личные события (logs/meteora_events.csv)", expand=True)
    et.add_column("Время", style="dim")
    et.add_column("Режим")
    et.add_column("Событие", style="bold")
    et.add_column("Пул")
    et.add_column("Детали")

    events = _read_recent_events(6)
    if events:
        for ev in events:
            iso = str(ev.get("iso") or "")[:19].replace("T", " ")
            et.add_row(
                iso,
                str(ev.get("mode") or ""),
                str(ev.get("event") or ""),
                str(ev.get("pool") or ""),
                str(ev.get("note") or "")[:60],
            )
    else:
        et.add_row("[dim]Пока нет событий[/dim]", "", "", "", "")
    grid.add_row(et)

    if st.get("lastError"):
        grid.add_row(f"[red]Последняя ошибка: {st['lastError']}[/red]")

    footer = Text("Нажмите Q для возврата в меню (бот продолжит работать в фоне)", style="dim")
    grid.add_row(footer)
    return Panel(grid, border_style="bright_black")


def run_dashboard() -> None:
    console = Console()
    fd = sys.stdin.fileno() if sys.stdin.isatty() else None
    old_settings = termios.tcgetattr(fd) if fd is not None else None
    try:
        if fd is not None:
            tty.setcbreak(fd)
        with Live(build_view(), console=console, refresh_per_second=1, screen=True) as live:
            while True:
                live.update(build_view())
                if fd is not None:
                    rlist, _, _ = select.select([sys.stdin], [], [], 1.0)
                    if rlist:
                        ch = sys.stdin.read(1)
                        if ch in ("q", "Q", "й", "Й", "\x03", "\x1b"):
                            break
                else:
                    time.sleep(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        if fd is not None and old_settings is not None:
            termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)


if __name__ == "__main__":
    run_dashboard()
