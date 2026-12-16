"""Контроллер управления Meteora DLMM LP v2.3.1 (Solana: Консервативный + RWA) для club.py и tgcontrol.py.

Запускает каждый профиль Meteora LP в отдельной фоновой tmux-сессии
(<TMUX_SOCKET>-meteora и <TMUX_SOCKET>-meteora-rwa), чтобы арбитражный бот
Entropy и оба Solana-кошелька Meteora LP могли работать одновременно без конфликтов.
"""
from __future__ import annotations

import csv
import html
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
METEORA_DIR = os.path.join(ROOT_DIR, "meteora_lp")
LOG_DIR = os.path.join(ROOT_DIR, "logs")
METEORA_DATA_ROOT = os.path.join(LOG_DIR, "meteora")

# Legacy / default paths for paper_runner.py & meteora_report.py compatibility
LIVE_STATE_PATH = os.path.join(METEORA_DATA_ROOT, "conservative", "state.json")
PAPER_STATE_PATH = os.path.join(LOG_DIR, "meteora_paper_state.json")
METEORA_LOG = os.path.join(LOG_DIR, "meteora.log")
AUTORUN_PATH = os.path.join(LOG_DIR, ".meteora_autorun.json")
SETTINGS_PATH = os.path.join(METEORA_DATA_ROOT, "conservative", "settings.json")
EVENTS_CSV = os.path.join(LOG_DIR, "meteora_events.csv")
SNAPSHOTS_CSV = os.path.join(LOG_DIR, "meteora_snapshots.csv")

PROFILES = ("conservative", "rwa")

PROFILE_CATALOG: Dict[str, List[Tuple[str, str]]] = {
    "conservative": [
        ("SOL-USDC", "SOL-USDC (bs=4/10/20) — базовый пул Solana к USDC"),
        ("cbBTC-USDC", "cbBTC-USDC (bs=4, 0.04% fee) — биткоин к USDC"),
        ("WBTC-SOL", "WBTC-SOL (bs=5, 0.03% fee) — биткоин к SOL"),
        ("cbBTC-SOL", "cbBTC-SOL (bs=2, 0.03% fee) — cbBTC к SOL"),
    ],
    "rwa": [
        ("ANT-USDC", "ANT-USDC (bs=2) — акции Anthropic к USDC"),
        ("ANT-SOL", "ANT-SOL (bs=15) — акции Anthropic к SOL"),
        ("OPENAI-USDC", "OPENAI-USDC (bs=50) — OpenAI Pre-IPO к USDC"),
        ("OPENAI-SOL", "OPENAI-SOL (bs=20) — OpenAI Pre-IPO к SOL"),
        ("MU-USDC", "MU-USDC (bs=20) — акции Micron к USDC"),
        ("SPCX-SOL", "SPCX-SOL (bs=10) — SpaceX Pre-IPO к SOL"),
        ("NVDA-USDC", "NVDA-USDC (bs=75) — акции Nvidia к USDC"),
        ("GLDx-SOL", "GLDx-SOL (bs=50) — токенизированное золото к SOL"),
    ],
}

PROFILE_POOL_ADDRS: Dict[str, List[Tuple[str, str]]] = {
    "conservative": [
        ("SOL-USDC bs4", "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"),
        ("SOL-USDC bs10", "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y"),
        ("cbBTC-USDC", "7ubS3GccjhQY99AYNKXjNJqnXjaokEdfdV915xnCb96r"),
        ("WBTC-SOL", "4kdxjt8pKEW4qV4ji4HANixwswDJw3Egn8L4x2BEWQqT"),
        ("cbBTC-SOL", "HDhWhQCBrSh9xNWmNtsTi86eWj3yCoEiaRodjgNydo1b"),
    ],
    "rwa": [
        ("ANT-USDC", "FJs4LN9SpSUW5gdePMbBitncsLfh7ZvE7r4XaVUQ7LXt"),
        ("ANT-SOL", "XcATqTyxC2JCT8mUqC1buEEiBWEpaBUPXg81ErnBvWD"),
        ("OPENAI-USDC", "4HTy7aTjPm5PTSEws2yWRDPX6gjWM6sC2dV5mv9u8JsH"),
        ("OPENAI-SOL", "GukiWrNgWFWiHSy3gqtc3TihKAw2FQczwjoHXruqGMpC"),
        ("MU-USDC", "13MEx6gjRadJNUdmToaGSzgeWHLH7FzScUQS9Mc5nYF5"),
        ("SPCX-SOL", "3h9GhSUzozu2eRQ9MCLCeHWYshywm4mqbzPtz2h1zGMF"),
        ("NVDA-USDC", "AT2TVoJHLrT2N8c7bvEPp1km8tpjNdtSmeXZPPLBVSGQ"),
        ("GLDx-SOL", "CHcTjbnaBMHQFwyA6KpAqgte9GqvnEvWP5jGzDE7e3At"),
    ],
}

CONSERVATIVE_POOL_CATALOG = PROFILE_CATALOG["conservative"]
ALL_CONSERVATIVE_PAIRS = [p[0] for p in CONSERVATIVE_POOL_CATALOG]

DEFAULT_PROFILE_SETTINGS: Dict[str, Dict[str, Any]] = {
    "conservative": {
        "enabled_pools": [p[0] for p in PROFILE_CATALOG["conservative"]],
        "allocation_mode": "parallel",
        "min_fee_tvl_24h_pct": 0.15,
        "min_tvl_usd": 80_000,
        "daily_stop_loss_pct": 8,
        "rotation_ratio": 2.0,
        "rotation_cooldown_hours": 24,
        "pause_entries": False,
        "max_pool_share_pct": 50,
        "max_total_deployed_pct": 90,
    },
    "rwa": {
        "enabled_pools": [p[0] for p in PROFILE_CATALOG["rwa"]],
        "allocation_mode": "parallel",
        "min_fee_tvl_24h_pct": 0.25,
        "min_tvl_usd": 40_000,
        "daily_stop_loss_pct": 10,
        "rotation_ratio": 2.0,
        "rotation_cooldown_hours": 24,
        "pause_entries": False,
        "max_pool_share_pct": 50,
        "max_total_deployed_pct": 90,
    },
}
DEFAULT_SETTINGS = DEFAULT_PROFILE_SETTINGS["conservative"]

BASE58_RE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]+$")


def profile_title(profile: str) -> str:
    return "🛡 Консервативный" if profile == "conservative" else "🚀 RWA (Акции/Золото)"


def all_pairs(profile: str = "conservative") -> List[str]:
    return [p[0] for p in PROFILE_CATALOG.get(profile, PROFILE_CATALOG["conservative"])]


def profile_dir(profile: str = "conservative") -> str:
    return os.path.join(METEORA_DATA_ROOT, profile)


def settings_path_for(profile: str = "conservative") -> str:
    if profile == "conservative":
        return SETTINGS_PATH
    return os.path.join(profile_dir(profile), "settings.json")


def live_state_path_for(profile: str = "conservative") -> str:
    if profile == "conservative":
        return LIVE_STATE_PATH
    return os.path.join(profile_dir(profile), "state.json")


def events_path_for(profile: str = "conservative") -> str:
    p = os.path.join(profile_dir(profile), "events.csv")
    if os.path.exists(p) or profile != "conservative":
        return p
    return EVENTS_CSV


def snapshots_path_for(profile: str = "conservative") -> str:
    p = os.path.join(profile_dir(profile), "snapshots.csv")
    if os.path.exists(p) or profile != "conservative":
        return p
    return SNAPSHOTS_CSV


def log_path_for(profile: str = "conservative") -> str:
    return METEORA_LOG if profile == "conservative" else os.path.join(LOG_DIR, f"meteora_{profile}.log")


def autorun_path_for(profile: str = "conservative") -> str:
    return AUTORUN_PATH if profile == "conservative" else os.path.join(LOG_DIR, f".meteora_{profile}_autorun.json")


def _tmux_socket() -> str:
    base = os.path.basename(ROOT_DIR.rstrip("/")) or "moneyclubhub"
    if base in ("moneyclub-hub", "MoneyClub_Hub", "money-club-hub"):
        return "moneyclubhub"
    return "moneyclubhub-" + re.sub(r"[^A-Za-z0-9_-]", "", base).lower()


TMUX_SOCKET = _tmux_socket()
TMUX_SESSION_METEORA = TMUX_SOCKET + "-meteora"
TMUX_CONF = os.path.join(ROOT_DIR, ".moneyclub-tmux.conf")


def session_for(profile: str = "conservative") -> str:
    return TMUX_SESSION_METEORA if profile == "conservative" else f"{TMUX_SESSION_METEORA}-{profile}"


def _tmux(*args, **kwargs):
    return subprocess.run(["tmux", "-L", TMUX_SOCKET, *args], **kwargs)


def _py() -> str:
    vpy = os.path.join(ROOT_DIR, "venv", "bin", "python")
    return vpy if os.path.exists(vpy) else sys.executable


def _read_env_dict() -> Dict[str, str]:
    out: Dict[str, str] = {}
    env_file = os.path.join(ROOT_DIR, ".env")
    if not os.path.exists(env_file):
        return out
    try:
        with open(env_file, encoding="utf-8") as fh:
            for line in fh:
                s = line.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                out[k.strip()] = v.strip().strip("\"'")
    except Exception:
        pass
    return out


def has_profile_key(profile: str) -> bool:
    env = _read_env_dict()
    if os.path.exists(os.path.join(ROOT_DIR, f".env.{profile}")):
        return True
    if profile == "rwa":
        return bool(env.get("METEORA_RWA_PRIVATE_KEY"))
    return bool(env.get("METEORA_CONSERVATIVE_PRIVATE_KEY") or env.get("METEORA_PRIVATE_KEY"))


def configured_profiles() -> List[str]:
    out = [p for p in PROFILES if has_profile_key(p) or os.path.exists(live_state_path_for(p))]
    return out or ["conservative"]


def load_settings(profile: str = "conservative") -> Dict[str, Any]:
    """Читает пользовательские настройки пулов, фильтров и паузы входов."""
    defaults = DEFAULT_PROFILE_SETTINGS.get(profile, DEFAULT_PROFILE_SETTINGS["conservative"])
    allowed = all_pairs(profile)
    sp = settings_path_for(profile)
    if not os.path.exists(sp):
        return dict(defaults, enabled_pools=list(defaults["enabled_pools"]))
    try:
        with open(sp, encoding="utf-8") as fh:
            raw = json.load(fh)
    except Exception:
        return dict(defaults, enabled_pools=[], pause_entries=True)

    picked = [p for p in (raw.get("enabled_pools") or []) if p in allowed]
    mode = "smart_rotation" if raw.get("allocation_mode") == "smart_rotation" else "parallel"
    return {
        "enabled_pools": picked,
        "allocation_mode": mode,
        "min_fee_tvl_24h_pct": max(0.03, float(raw.get("min_fee_tvl_24h_pct", defaults["min_fee_tvl_24h_pct"]))),
        "min_tvl_usd": max(15_000, int(raw.get("min_tvl_usd", defaults["min_tvl_usd"]))),
        "daily_stop_loss_pct": max(3, float(raw.get("daily_stop_loss_pct", defaults["daily_stop_loss_pct"]))),
        "rotation_ratio": max(1.3, float(raw.get("rotation_ratio", 2.0))),
        "rotation_cooldown_hours": max(6, int(raw.get("rotation_cooldown_hours", 24))),
        "pause_entries": bool(raw.get("pause_entries", False)),
        "max_pool_share_pct": max(20, min(90, int(raw.get("max_pool_share_pct", defaults["max_pool_share_pct"])))),
        "max_total_deployed_pct": max(30, min(98, int(raw.get("max_total_deployed_pct", defaults["max_total_deployed_pct"])))),
    }


def save_settings(cfg: Dict[str, Any], profile: str = "conservative") -> None:
    sp = settings_path_for(profile)
    os.makedirs(os.path.dirname(sp), exist_ok=True)
    tmp = sp + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, sp)


def toggle_pool(pair: str, profile: str = "conservative") -> Tuple[bool, str]:
    allowed = all_pairs(profile)
    if pair not in allowed:
        return False, f"Пул {pair} не входит в белый список профиля {profile}."
    cfg = load_settings(profile)
    enabled = list(cfg["enabled_pools"])
    if pair in enabled:
        if len(enabled) <= 1:
            return False, "Нельзя выключить последний пул — должен остаться хотя бы один."
        enabled.remove(pair)
        msg = f"Пул {pair} выключен."
    else:
        enabled.append(pair)
        enabled = [p for p in allowed if p in enabled]
        msg = f"Пул {pair} включён."
    cfg["enabled_pools"] = enabled
    save_settings(cfg, profile)
    return True, msg


def set_allocation_mode(mode: str, profile: str = "conservative") -> Tuple[bool, str]:
    if mode not in ("smart_rotation", "parallel"):
        return False, "Неизвестный режим распределения."
    cfg = load_settings(profile)
    cfg["allocation_mode"] = mode
    save_settings(cfg, profile)
    lbl = "Умный перелив в лучший" if mode == "smart_rotation" else "Держать параллельно"
    return True, f"Режим Meteora LP ({profile}): {lbl}."


def set_min_fee_tvl(pct: float, profile: str = "conservative") -> Tuple[bool, str]:
    pct = max(0.03, min(5.0, float(pct)))
    cfg = load_settings(profile)
    cfg["min_fee_tvl_24h_pct"] = round(pct, 2)
    save_settings(cfg, profile)
    return True, f"Порог Fee/TVL ({profile}): ≥{pct:.2f}%/день."


def set_min_tvl(tvl_usd: int, profile: str = "conservative") -> Tuple[bool, str]:
    tvl = max(15_000, min(500_000, int(tvl_usd)))
    cfg = load_settings(profile)
    cfg["min_tvl_usd"] = tvl
    save_settings(cfg, profile)
    return True, f"Порог TVL ({profile}): ≥${tvl:,}."


def set_pause_entries(paused: bool, profile: str = "conservative") -> Tuple[bool, str]:
    cfg = load_settings(profile)
    cfg["pause_entries"] = bool(paused)
    save_settings(cfg, profile)
    if paused:
        return True, f"⏸ Новые входы ({profile}) на паузе. Мониторинг, сбор комиссий и стоп-лосс работают."
    return True, f"▶ Новые входы ({profile}) разрешены."


def reset_stoploss(profile: str = "conservative") -> Tuple[bool, str]:
    sp = live_state_path_for(profile)
    st = _read_json(sp) or {"profile": profile}
    st["stopLossTriggered"] = False
    st["dayStartEquityUsd"] = 0
    os.makedirs(os.path.dirname(sp), exist_ok=True)
    tmp = sp + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(st, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, sp)
    return True, f"Стоп-лосс ({profile}) сброшен."


def settings_short_summary(profile: str = "conservative") -> str:
    cfg = load_settings(profile)
    pools = ", ".join(cfg["enabled_pools"]) or "нет"
    mode_lbl = "Умный перелив" if cfg["allocation_mode"] == "smart_rotation" else "Параллельно"
    return f"{mode_lbl} · пулы ({len(cfg['enabled_pools'])}): {pools}"


def deposit_tier_info(amount_usd: float) -> Tuple[int, str]:
    if amount_usd < 15:
        return 0, "Меньше $15 — слишком мало для входа (комиссии и залог съедят доход)."
    if amount_usd < 50:
        return 1, "1 пул из выбранных. Минимальный тест."
    if amount_usd < 90:
        return 1, "1 пул из выбранных. Хорошо для старта и проверки."
    if amount_usd < 300:
        return 2, "До 2 пулов из выбранных (лимит 50% на пул)."
    return 3, "До 3 пулов из выбранных — лучшая диверсификация (лимит 50% на пул)."


def short_deposit_hint() -> str:
    return (
        "Ориентиры по сумме (верхнего предела нет):\n"
        "  • Минимум: от $15 (разумный тест — от $50 на 1 пул, комфортно — от $200+).\n"
        "  • Пулы, режим и фильтры настраиваются в Настройки → Meteora LP.\n"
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
    r = subprocess.run(["npm", "install", "--ignore-scripts"], cwd=METEORA_DIR)
    return r.returncode == 0


def is_running(profile: str = "conservative") -> bool:
    try:
        return _tmux("has-session", "-t", "=" + session_for(profile),
                     capture_output=True).returncode == 0
    except FileNotFoundError:
        return False


def read_autorun(profile: str = "conservative") -> Optional[dict]:
    return _read_json(autorun_path_for(profile))


def save_autorun(mode: str, deposit: float = 0.0, profile: str = "conservative") -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    with open(autorun_path_for(profile), "w", encoding="utf-8") as fh:
        json.dump({"mode": mode, "deposit": deposit, "profile": profile, "ts": time.time()}, fh)


def clear_autorun(profile: str = "conservative") -> None:
    try:
        os.remove(autorun_path_for(profile))
    except OSError:
        pass


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def load_state(profile: str = "conservative") -> Tuple[str, Optional[dict]]:
    ar = read_autorun(profile)
    live = _read_json(live_state_path_for(profile))
    paper = _read_json(PAPER_STATE_PATH) if profile == "conservative" else None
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


def status_summary(profile: str = "conservative") -> Dict[str, Any]:
    running = is_running(profile)
    ar = read_autorun(profile)
    mode, st = load_state(profile)
    if running and ar:
        mode = ar.get("mode", mode)
    return {
        "profile": profile,
        "running": running,
        "mode": mode,
        "autorun": ar,
        "state": st,
    }


def start_paper(deposit_usd: float, reset: bool = True) -> Tuple[bool, str]:
    if is_running("conservative"):
        stop_meteora(keep_autorun=False, profile="conservative")
    os.makedirs(LOG_DIR, exist_ok=True)
    py = _py()
    q = shlex.quote
    reset_flag = " --reset" if reset else ""
    cmd = (
        f"cd {q(ROOT_DIR)} && exec {q(py)} {q(os.path.join(METEORA_DIR, 'paper_runner.py'))} "
        f"--deposit {deposit_usd:.2f}{reset_flag} >>{q(METEORA_LOG)} 2>&1"
    )
    r = _tmux("new-session", "-d", "-s", session_for("conservative"), "-x", "120", "-y", "35",
              cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return False, (r.stderr or "Не удалось запустить tmux-сессию").strip()
    save_autorun("paper", deposit_usd, "conservative")
    time.sleep(1.5)
    if not is_running("conservative"):
        return False, "Процесс бумажной торговли остановился сразу после старта. Проверьте logs/meteora.log."
    return True, f"Бумажный тест Meteora LP запущен на ${deposit_usd:.2f}."


def start_live(profile: str = "conservative") -> Tuple[bool, str]:
    ok, msg = node_deps_ok()
    if not ok:
        return False, msg
    if is_running(profile):
        stop_meteora(keep_autorun=False, profile=profile)
    os.makedirs(profile_dir(profile), exist_ok=True)
    if not os.path.exists(settings_path_for(profile)):
        save_settings(load_settings(profile), profile)
    q = shlex.quote
    delay_env = "BOT_START_DELAY_SEC=15 " if profile == "rwa" else ""
    cmd = (
        f"cd {q(METEORA_DIR)} && "
        f"exec env METEORA_DRY_RUN=false {delay_env}npx tsx src/bot.ts --profile {q(profile)} "
        f">>{q(log_path_for(profile))} 2>&1"
    )
    r = _tmux("new-session", "-d", "-s", session_for(profile), "-x", "120", "-y", "35",
              cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return False, (r.stderr or "Не удалось запустить tmux-сессию").strip()
    save_autorun("live", 0.0, profile)
    time.sleep(2.0)
    if not is_running(profile):
        return False, f"Боевой Meteora LP ({profile}) остановился сразу после старта. Проверьте логи."
    return True, f"Боевой Meteora LP ({profile_title(profile)}) запущен."


def stop_meteora(keep_autorun: bool = False, profile: str = "conservative") -> Tuple[bool, str]:
    if not keep_autorun:
        clear_autorun(profile)
    if not is_running(profile):
        return True, f"Meteora LP ({profile}) не был запущен."
    _tmux("send-keys", "-t", "=" + session_for(profile), "C-c", capture_output=True)
    for _ in range(15):
        if not is_running(profile):
            return True, f"Meteora LP ({profile}) остановлен."
        time.sleep(0.3)
    _tmux("kill-session", "-t", "=" + session_for(profile), capture_output=True)
    return True, f"Meteora LP ({profile}) остановлен."


def run_preflight(profile: str = "conservative") -> Tuple[bool, dict]:
    ok, msg = node_deps_ok()
    if not ok:
        return False, {"error": msg}
    try:
        r = subprocess.run(
            ["npx", "tsx", "src/preflight.ts", "--profile", profile],
            cwd=METEORA_DIR,
            capture_output=True,
            text=True,
            timeout=45,
        )
        for line in (r.stdout or "").splitlines():
            if line.startswith("JSON_RESULT:"):
                return True, json.loads(line[len("JSON_RESULT:"):])
        err = (r.stderr or r.stdout or "Неизвестная ошибка preflight").strip()
        return False, {"error": err[-400:]}
    except Exception as e:
        return False, {"error": str(e)}


def run_close_all(profile: str = "conservative") -> Tuple[bool, str]:
    ok, msg = node_deps_ok()
    if not ok:
        return False, msg
    stop_meteora(keep_autorun=False, profile=profile)
    try:
        env = dict(os.environ, METEORA_DRY_RUN="false")
        r = subprocess.run(
            ["npx", "tsx", "src/close-all.ts", "--profile", profile],
            cwd=METEORA_DIR,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        out = (r.stdout or "").strip()
        err = (r.stderr or "").strip()
        if r.returncode != 0:
            return False, (err or out or "Ошибка при закрытии позиций")[-500:]
        return True, out or f"Все позиции ({profile}) закрыты."
    except Exception as e:
        return False, str(e)


def resume_if_needed() -> None:
    """Вызывается из `moneyclub --resume` (cron): поднимает Meteora LP (Консервативный и RWA)."""
    for profile in PROFILES:
        ar = read_autorun(profile)
        if not ar or is_running(profile):
            continue
        if ar.get("mode") == "live":
            start_live(profile)
        elif ar.get("mode") == "paper" and profile == "conservative":
            start_paper(float(ar.get("deposit") or 100.0), reset=False)


def build_hodl_report(profile: str = "conservative") -> str:
    """Честное сравнение бота vs HODL (исходная корзина, 100% BTC, 100% USDC) + Personal Fee APR."""
    _m, st = load_state(profile)
    title = profile_title(profile)
    if not st or not st.get("updatedAt"):
        return f"🏆 <b>HODL и доходность · {title}</b>\n\nДанных пока нет — ожидаем первый тик бота."

    tot = float(st.get("totalUsd") or 0.0)
    hodl_basket = float(st.get("hodlUsd") or tot)
    hodl_usdc = float(st.get("hodlUsdcUsd") or tot)
    btc_px = float(st.get("btcPriceUsd") or 0.0)
    hodl_btc_units = float(st.get("hodlBtcUnits") or 0.0)
    hodl_btc = hodl_btc_units * btc_px if (hodl_btc_units > 0 and btc_px > 0) else 0.0
    net_dep = float(st.get("netDepositsUsd") or 0.0)
    claimed = float(st.get("totalFeesClaimedUsd") or 0.0)
    unclaimed = float(st.get("unclaimedUsd") or 0.0)
    total_fees = claimed + unclaimed
    gas_sol = float(st.get("totalGasSol") or 0.0)
    sol_px = float(st.get("solPriceUsd") or 0.0)
    gas_usd = gas_sol * sol_px

    vs_basket = tot - hodl_basket
    vs_usdc = tot - hodl_usdc
    vs_btc = (tot - hodl_btc) if hodl_btc > 0 else None
    vs_btc_sats = int(round((vs_btc / btc_px) * 1e8)) if (vs_btc is not None and btc_px > 0) else None
    drag = total_fees - vs_basket
    coverage = (total_fees / drag * 100.0) if drag > 0.01 else None

    fees_24h = 0.0
    avg_cap_24h = tot
    avg_lp_24h = float(st.get("lpUsd") or 0.0)
    cutoff_24h = time.time() - 86400.0
    ep = events_path_for(profile)
    if os.path.exists(ep):
        with open(ep, encoding="utf-8") as fh:
            for row in csv.DictReader(fh):
                if float(row.get("ts") or 0) >= cutoff_24h:
                    fees_24h += float(row.get("fees_usd") or 0)
    sp = snapshots_path_for(profile)
    if os.path.exists(sp):
        snaps_24h = []
        with open(sp, encoding="utf-8") as fh:
            for row in csv.DictReader(fh):
                if float(row.get("ts") or 0) >= cutoff_24h:
                    snaps_24h.append(row)
        if snaps_24h:
            avg_cap_24h = sum(float(r.get("total_usd") or 0) for r in snaps_24h) / len(snaps_24h)
            avg_lp_24h = sum(float(r.get("lp_usd") or 0) for r in snaps_24h) / len(snaps_24h)
            first_uncl = float(snaps_24h[0].get("unclaimed_usd") or 0)
            fees_24h = max(0.0, fees_24h + unclaimed - first_uncl)

    apr_cap = (fees_24h / avg_cap_24h * 365.0 * 100.0) if avg_cap_24h > 1 else 0.0
    apr_lp = (fees_24h / avg_lp_24h * 365.0 * 100.0) if avg_lp_24h > 1 else 0.0

    lines = [
        f"🏆 <b>HODL и доходность · {title}</b>",
        "",
        f"💼 Текущий капитал: <b>${tot:,.2f}</b>",
        f"📥 Внешние потоки: {net_dep:+,.2f}$",
        f"💸 Комиссии всего: <b>${total_fees:.2f}</b> (собрано ${claimed:.2f} + к сбору ${unclaimed:.2f})",
        f"⛽ Газ: {gas_sol:.4f} SOL (~${gas_usd:.2f})",
        "",
        "<b>Сравнение с HODL:</b>",
        f"• Исходные активы: ${hodl_basket:,.2f} (разница <b>{vs_basket:+,.2f}$</b>)",
        f"• 100% USDC: ${hodl_usdc:,.2f} (Net PnL <b>{vs_usdc:+,.2f}$</b>)",
    ]
    if vs_btc is not None and vs_btc_sats is not None:
        lines.append(
            f"• 100% BTC: ${hodl_btc:,.2f} (разница <b>{vs_btc:+,.2f}$</b> / {vs_btc_sats:+,} sats)"
        )
    if coverage is not None:
        lines.append(f"• Покрытие просадки комиссиями: <b>{coverage:.0f}%</b>")
    elif vs_basket >= 0:
        lines.append("• Статус: 🟢 <b>бот обгоняет HODL</b>")

    lines.extend([
        "",
        "<b>Личный APR комиссий (24ч):</b>",
        f"• Комиссии за 24ч: <b>${fees_24h:.2f}</b>",
        f"• На весь капитал: <b>{apr_cap:.1f}%/год</b>",
        f"• На ликвидность в пулах: <b>{apr_lp:.1f}%/год</b>",
    ])
    return "\n".join(lines)


def _fetch_pool_apr(addr: str) -> Optional[Tuple[float, float, float, bool]]:
    req = urllib.request.Request(
        f"https://dlmm.datapi.meteora.ag/pools/{addr}",
        headers={"User-Agent": "MoneyClubHub/2.3"},
    )
    try:
        with urllib.request.urlopen(req, timeout=6.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        ftr = data.get("fee_tvl_ratio") or {}
        ftr_1h_daily = float(ftr.get("1h") or 0.0) * 24.0
        ftr_4h_daily = float(ftr.get("4h") or 0.0) * 6.0
        ftr_24h = float(ftr.get("24h") or 0.0)
        fresh = max(ftr_1h_daily, ftr_4h_daily)
        decayed = ftr_24h > 0.05 and fresh < ftr_24h * 0.25
        tvl_usd = float(data.get("tvl") or 0.0)
        return fresh, ftr_24h, tvl_usd, decayed
    except Exception:
        return None


def build_whitelist_apr_report() -> str:
    now_utc = datetime.now(timezone.utc).strftime("%H:%M UTC")
    lines = [
        f"📈 <b>Рынок пулов белого списка ({now_utc})</b>",
        "<i>APR = (Fee/TVL за 24ч) × 365</i>",
    ]
    for profile in PROFILES:
        cfg = load_settings(profile)
        enabled = set(cfg["enabled_pools"])
        min_tvl = int(cfg["min_tvl_usd"])
        rows = []
        for pair, addr in PROFILE_POOL_ADDRS[profile]:
            res = _fetch_pool_apr(addr)
            if res is None:
                rows.append((-1.0, pair, enabled, 0.0, 0.0, 0.0, False, False))
            else:
                fresh, ftr_24h, tvl_usd, decayed = res
                rows.append((ftr_24h * 365.0, pair, enabled, fresh, ftr_24h, tvl_usd, decayed, True))
        rows.sort(key=lambda x: x[0], reverse=True)
        lines.extend(["", f"<b>{profile_title(profile)}</b>"])
        for apr, pair, en_set, fresh, ftr, tvl, decayed, ok in rows:
            mark = "✅" if pair.split()[0] in en_set else "⬜"
            pair_esc = html.escape(pair)
            if not ok:
                lines.append(f"{mark} <b>{pair_esc}</b>: нет данных API")
            else:
                tvl_str = f"${tvl / 1e6:.2f}M" if tvl >= 1_000_000 else f"${tvl / 1e3:.0f}k"
                warns = []
                if tvl < min_tvl:
                    warns.append(f"⚠️TVL&lt;${min_tvl // 1000}k")
                if decayed:
                    warns.append("⚠️поток упал")
                warn_s = (" " + " ".join(warns)) if warns else ""
                lines.append(
                    f"{mark} <b>{pair_esc}</b>: <b>~{apr:.0f}%/год</b> "
                    f"(24ч: {ftr:.2f}%/д · сейчас: {fresh:.2f}%/д · TVL {tvl_str}){warn_s}"
                )
    return "\n".join(lines)
