"""Контроллер управления Meteora DLMM LP (Solana) для club.py и tgcontrol.py.

Запускает Meteora LP в отдельной фоновой tmux-сессии (<TMUX_SOCKET>-meteora),
чтобы арбитражный бот Entropy и Solana Meteora LP могли работать одновременно
без конфликтов.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from typing import Any, Dict, Optional, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
METEORA_DIR = os.path.join(ROOT_DIR, "meteora_lp")
LOG_DIR = os.path.join(ROOT_DIR, "logs")
LIVE_STATE_PATH = os.path.join(LOG_DIR, "meteora_live_state.json")
PAPER_STATE_PATH = os.path.join(LOG_DIR, "meteora_paper_state.json")
METEORA_LOG = os.path.join(LOG_DIR, "meteora.log")
AUTORUN_PATH = os.path.join(LOG_DIR, ".meteora_autorun.json")
SETTINGS_PATH = os.path.join(LOG_DIR, "meteora_settings.json")
EVENTS_CSV = os.path.join(LOG_DIR, "meteora_events.csv")
SNAPSHOTS_CSV = os.path.join(LOG_DIR, "meteora_snapshots.csv")

CONSERVATIVE_POOL_CATALOG = [
    ("SOL-USDC", "SOL-USDC (binStep=10, 0.1% fee) — базовый пул Solana/доллар"),
    ("cbBTC-USDC", "cbBTC-USDC (binStep=4, 0.04% fee) — биткоин Coinbase к USDC"),
    ("WBTC-SOL", "WBTC-SOL (binStep=5, 0.03% fee) — биткоин к SOL"),
    ("JLP-SOL", "JLP-SOL (binStep=50, 0.1% fee) — индекс ликвидности Jupiter к SOL"),
    ("JUP-SOL", "JUP-SOL (binStep=80, 0.15% fee) — токен Jupiter к SOL"),
]
ALL_CONSERVATIVE_PAIRS = [p[0] for p in CONSERVATIVE_POOL_CATALOG]

DEFAULT_SETTINGS = {
    "enabled_pools": list(ALL_CONSERVATIVE_PAIRS),
    "allocation_mode": "smart_rotation",
    "min_fee_tvl_24h_pct": 0.25,
    "rotation_ratio": 2.0,
    "rotation_cooldown_hours": 24,
}


def load_settings() -> Dict[str, Any]:
    """Читает пользовательские настройки пулов и Умного перелива."""
    try:
        with open(SETTINGS_PATH, encoding="utf-8") as fh:
            raw = json.load(fh)
    except Exception:
        return dict(DEFAULT_SETTINGS, enabled_pools=list(ALL_CONSERVATIVE_PAIRS))

    picked = [
        p for p in (raw.get("enabled_pools") or [])
        if p in ALL_CONSERVATIVE_PAIRS
    ]
    mode = "parallel" if raw.get("allocation_mode") == "parallel" else "smart_rotation"
    return {
        "enabled_pools": picked or list(ALL_CONSERVATIVE_PAIRS),
        "allocation_mode": mode,
        "min_fee_tvl_24h_pct": max(0.03, float(raw.get("min_fee_tvl_24h_pct", 0.25))),
        "rotation_ratio": max(1.3, float(raw.get("rotation_ratio", 2.0))),
        "rotation_cooldown_hours": max(6, int(raw.get("rotation_cooldown_hours", 24))),
    }


def save_settings(cfg: Dict[str, Any]) -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    tmp = SETTINGS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, SETTINGS_PATH)


def toggle_pool(pair: str) -> Tuple[bool, str]:
    """Включает или выключает конкретный консервативный пул (минимум 1 должен остаться)."""
    if pair not in ALL_CONSERVATIVE_PAIRS:
        return False, f"Пул {pair} не входит в консервативный белый список."
    cfg = load_settings()
    enabled = list(cfg["enabled_pools"])
    if pair in enabled:
        if len(enabled) <= 1:
            return False, "Нельзя выключить последний пул — должен остаться хотя бы один."
        enabled.remove(pair)
        msg = f"Пул {pair} выключен."
    else:
        enabled.append(pair)
        # Сохраняем канонический порядок
        enabled = [p for p in ALL_CONSERVATIVE_PAIRS if p in enabled]
        msg = f"Пул {pair} включён."
    cfg["enabled_pools"] = enabled
    save_settings(cfg)
    return True, msg


def set_allocation_mode(mode: str) -> Tuple[bool, str]:
    if mode not in ("smart_rotation", "parallel"):
        return False, "Неизвестный режим распределения."
    cfg = load_settings()
    cfg["allocation_mode"] = mode
    save_settings(cfg)
    lbl = "Умный перелив в лучший" if mode == "smart_rotation" else "Держать параллельно"
    return True, f"Режим Meteora LP: {lbl}."


def set_min_fee_tvl(pct: float) -> Tuple[bool, str]:
    pct = max(0.03, min(5.0, float(pct)))
    cfg = load_settings()
    cfg["min_fee_tvl_24h_pct"] = round(pct, 2)
    save_settings(cfg)
    return True, f"Порог «спящего» пула: {pct:.2f}%/день."


def settings_short_summary() -> str:
    cfg = load_settings()
    pools = ", ".join(cfg["enabled_pools"])
    mode_lbl = (
        "Умный перелив" if cfg["allocation_mode"] == "smart_rotation"
        else "Параллельно"
    )
    return f"{mode_lbl} · пулы ({len(cfg['enabled_pools'])}): {pools}"

BASE58_RE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]+$")


def _tmux_socket() -> str:
    base = os.path.basename(ROOT_DIR.rstrip("/")) or "moneyclubhub"
    if base in ("moneyclub-hub", "MoneyClub_Hub", "money-club-hub"):
        return "moneyclubhub"
    return "moneyclubhub-" + re.sub(r"[^A-Za-z0-9_-]", "", base).lower()


TMUX_SOCKET = _tmux_socket()
TMUX_SESSION_METEORA = TMUX_SOCKET + "-meteora"
TMUX_CONF = os.path.join(ROOT_DIR, ".moneyclub-tmux.conf")


def _tmux(*args, **kwargs):
    return subprocess.run(["tmux", "-L", TMUX_SOCKET, *args], **kwargs)


def _py() -> str:
    vpy = os.path.join(ROOT_DIR, "venv", "bin", "python")
    return vpy if os.path.exists(vpy) else sys.executable


def deposit_tier_info(amount_usd: float) -> Tuple[int, str]:
    """Возвращает (рекомендуемое_число_пулов, короткое_пояснение) по сумме."""
    if amount_usd < 15:
        return 0, "Меньше $15 — слишком мало для входа (комиссии и залог съедят доход)."
    if amount_usd < 50:
        return 1, "1 консервативный пул из выбранных. Минимальный тест."
    if amount_usd < 90:
        return 1, "1 консервативный пул из выбранных. Хорошо для старта и проверки."
    if amount_usd < 300:
        return 2, "До 2 консервативных пулов из выбранных (или 1 лучший в режиме Умного перелива)."
    return 3, "До 3 консервативных пулов из выбранных — лучшая диверсификация."


def short_deposit_hint() -> str:
    """Короткая и понятная памятка по суммам для экрана старта."""
    return (
        "Ориентиры по сумме (верхнего предела нет):\n"
        "  • Минимум: от $15 (разумный тест — от $50 на 1 пул, комфортно — от $200+).\n"
        "  • Выбранные пулы и «Умный перелив» настраиваются в Настройки → Meteora LP.\n"
        "  • Для реальной торговли держите запас ≥ 0.12 SOL на возвратный залог (~0.058 SOL/пул) и газ."
    )


def validate_solana_key(raw: str) -> Tuple[str, Optional[str], Optional[str]]:
    v = raw.strip().strip("\"'")
    if v.startswith("[") and v.endswith("]"):
        try:
            arr = json.loads(v)
            if isinstance(arr, list) and len(arr) == 64:
                return v, None, None
            return v, "JSON-ключ Solana должен содержать 64 числа.", None
        except Exception:
            return v, "Некорректный JSON-формат ключа Solana.", None
    v = v.replace(" ", "")
    if not BASE58_RE.match(v) or not (64 <= len(v) <= 96):
        return (
            v,
            f"Приватный ключ Solana (Base58 из Phantom) обычно 87–88 символов, а у вас {len(v)}.",
            None,
        )
    return v, None, None


def validate_rpc_url(raw: str) -> Tuple[str, Optional[str], Optional[str]]:
    v = raw.strip().strip("\"'")
    if not (v.startswith("https://") or v.startswith("http://")):
        return v, "RPC URL должен начинаться с https:// (например https://mainnet.helius-rpc.com/?api-key=...).", None
    warn = None
    if "api.mainnet-beta.solana.com" in v:
        warn = "Публичный RPC Solana часто ограничивает запросы. Рекомендуем бесплатный Helius (helius.dev)."
    return v, None, warn


def node_deps_ok() -> Tuple[bool, str]:
    node = shutil.which("node")
    npm = shutil.which("npm")
    if not node or not npm:
        return False, "Не установлен Node.js (нужен только для реальной торговли; бумажный тест работает на Python)."
    nm = os.path.join(METEORA_DIR, "node_modules", "@meteora-ag", "dlmm")
    if not os.path.isdir(nm):
        return False, "Не установлены npm-библиотеки Meteora (meteora_lp/node_modules)."
    return True, "OK"


def install_node_deps() -> bool:
    if not shutil.which("npm"):
        return False
    r = subprocess.run(
        ["npm", "install", "--ignore-scripts"],
        cwd=METEORA_DIR,
    )
    return r.returncode == 0


def is_running() -> bool:
    try:
        return _tmux("has-session", "-t", "=" + TMUX_SESSION_METEORA,
                     capture_output=True).returncode == 0
    except FileNotFoundError:
        return False


def read_autorun() -> Optional[dict]:
    try:
        with open(AUTORUN_PATH, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def save_autorun(mode: str, deposit: float = 0.0) -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    with open(AUTORUN_PATH, "w", encoding="utf-8") as fh:
        json.dump({"mode": mode, "deposit": deposit, "ts": time.time()}, fh)


def clear_autorun() -> None:
    try:
        os.remove(AUTORUN_PATH)
    except OSError:
        pass


def load_state() -> Tuple[str, Optional[dict]]:
    """Возвращает (активный_режим, state_dict) с приоритетом работающего режима."""
    ar = read_autorun()
    live = _read_json(LIVE_STATE_PATH)
    paper = _read_json(PAPER_STATE_PATH)
    if ar and ar.get("mode") == "live" and live:
        return "live", live
    if ar and ar.get("mode") == "paper" and paper:
        return "paper", paper
    if live and paper:
        return ("live", live) if live.get("updatedAt", 0) >= paper.get("updatedAt", 0) else ("paper", paper)
    if live:
        return "live", live
    if paper:
        return "paper", paper
    return "none", None


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def status_summary() -> Dict[str, Any]:
    running = is_running()
    ar = read_autorun()
    mode, st = load_state()
    if running and ar:
        mode = ar.get("mode", mode)
    return {
        "running": running,
        "mode": mode,
        "autorun": ar,
        "state": st,
    }


def start_paper(deposit_usd: float, reset: bool = True) -> Tuple[bool, str]:
    if is_running():
        stop_meteora(keep_autorun=False)
    os.makedirs(LOG_DIR, exist_ok=True)
    py = _py()
    q = shlex.quote
    reset_flag = " --reset" if reset else ""
    cmd = (
        f"cd {q(ROOT_DIR)} && exec {q(py)} {q(os.path.join(METEORA_DIR, 'paper_runner.py'))} "
        f"--deposit {deposit_usd:.2f}{reset_flag} >>{q(METEORA_LOG)} 2>&1"
    )
    r = _tmux("new-session", "-d", "-s", TMUX_SESSION_METEORA, "-x", "120", "-y", "35",
              cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return False, (r.stderr or "Не удалось запустить tmux-сессию").strip()
    save_autorun("paper", deposit_usd)
    time.sleep(1.5)
    if not is_running():
        return False, "Процесс бумажной торговли остановился сразу после старта. Проверьте logs/meteora.log."
    return True, f"Бумажный тест Meteora LP запущен на ${deposit_usd:.2f}."


def start_live() -> Tuple[bool, str]:
    ok, msg = node_deps_ok()
    if not ok:
        return False, msg
    if is_running():
        stop_meteora(keep_autorun=False)
    os.makedirs(LOG_DIR, exist_ok=True)
    q = shlex.quote
    cmd = (
        f"cd {q(METEORA_DIR)} && exec npx tsx src/bot.ts >>{q(METEORA_LOG)} 2>&1"
    )
    r = _tmux("new-session", "-d", "-s", TMUX_SESSION_METEORA, "-x", "120", "-y", "35",
              cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return False, (r.stderr or "Не удалось запустить tmux-сессию").strip()
    save_autorun("live", 0.0)
    time.sleep(2.0)
    if not is_running():
        return False, "Боевой Meteora LP остановился сразу после старта. Проверьте logs/meteora.log."
    return True, "Боевой Meteora LP (Solana) запущен."


def stop_meteora(keep_autorun: bool = False) -> Tuple[bool, str]:
    if not keep_autorun:
        clear_autorun()
    if not is_running():
        return True, "Meteora LP не был запущен."
    _tmux("send-keys", "-t", "=" + TMUX_SESSION_METEORA, "C-c", capture_output=True)
    for _ in range(15):
        if not is_running():
            return True, "Meteora LP остановлен."
        time.sleep(0.3)
    _tmux("kill-session", "-t", "=" + TMUX_SESSION_METEORA, capture_output=True)
    return True, "Meteora LP остановлен."


def run_preflight() -> Tuple[bool, dict]:
    ok, msg = node_deps_ok()
    if not ok:
        return False, {"error": msg}
    try:
        r = subprocess.run(
            ["npx", "tsx", "src/preflight.ts"],
            cwd=METEORA_DIR,
            capture_output=True,
            text=True,
            timeout=45,
        )
        for line in (r.stdout or "").splitlines():
            if line.startswith("JSON_RESULT:"):
                data = json.loads(line[len("JSON_RESULT:"):])
                return True, data
        err = (r.stderr or r.stdout or "Неизвестная ошибка preflight").strip()
        return False, {"error": err[-400:]}
    except Exception as e:
        return False, {"error": str(e)}


def run_close_all() -> Tuple[bool, str]:
    ok, msg = node_deps_ok()
    if not ok:
        return False, msg
    stop_meteora(keep_autorun=False)
    try:
        r = subprocess.run(
            ["npx", "tsx", "src/close-all.ts"],
            cwd=METEORA_DIR,
            capture_output=True,
            text=True,
            timeout=120,
        )
        out = (r.stdout or "").strip()
        err = (r.stderr or "").strip()
        if r.returncode != 0:
            return False, (err or out or "Ошибка при закрытии позиций")[-500:]
        return True, out or "Все позиции закрыты."
    except Exception as e:
        return False, str(e)


def resume_if_needed() -> None:
    """Вызывается из `moneyclub --resume` (cron): поднимает Meteora LP, если он должен работать."""
    ar = read_autorun()
    if not ar or is_running():
        return
    if ar.get("mode") == "live":
        start_live()
    elif ar.get("mode") == "paper":
        start_paper(float(ar.get("deposit") or 100.0), reset=False)
