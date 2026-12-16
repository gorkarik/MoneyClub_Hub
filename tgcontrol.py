"""Управление ботом из Telegram: постоянный слушатель чата.

Запускается сам (cron через `moneyclub --resume`, после перезагрузки сервера
и при установке) в своей фоновой tmux-сессии: `moneyclub --telegram`.
Работает и когда торговый бот остановлен — поэтому из чата можно его
запустить.

Всё управление — кнопками одного «живого» сообщения: нажатие меняет это же
сообщение, чат не засоряется. Сверху каждого сообщения — шапка MoneyClub Hub.
Из команд нужна только /menu (остальные старые команды тоже работают).

Отвечает только чату из .env (TELEGRAM_CHAT_ID), всё остальное
игнорирует. Ключи бирж через Telegram не вводятся и не показываются.
Торговля, Стоп, смена пары и перезапуск — только после кнопки «Да».

Торговый бот сам Telegram не опрашивает (так запросы не конфликтуют):
состояние и результат он раз в 10 с пишет в logs/tg_snapshot.json, а паузу
берёт из logs/tg_control.json.
"""
from __future__ import annotations

import html
import json
import os
import subprocess
import time
import traceback
from typing import List, Optional, Tuple

import club
from meteora_lp import controller as meteora_ctl
from tools.meteora_report import (
    build_report as meteora_build_report,
    export_combined_csv as meteora_export_csv,
)

VENUE = "lighter-rh"            # из Telegram — только Entropy ↔ Lighter RH
SNAPSHOT = os.path.join(club.LOG_DIR, "tg_snapshot.json")
CONTROL = os.path.join(club.LOG_DIR, "tg_control.json")
GOLIVE = os.path.join(club.LOG_DIR, ".tg_golive.json")
LOCK = os.path.join(club.LOG_DIR, ".tglisten.lock")
SNAPSHOT_FRESH_SEC = 60.0
STOPLOSS_CHOICES = (1.0, 2.0, 3.0, 5.0)
LIMIT_CHOICES = ((50, 20), (100, 25), (150, 25), (200, 50))
# столько минут записи цен — и центр коридора ставится сам. Дальше центр
# плавает за рынком (медиана часа), а пороги ведёт автокоридор
CALIB_MIN_MINUTES = 15
GOLIVE_MAX_SEC = 12 * 3600      # «запись, потом торговля» — не дольше
REPORT_PERIODS = {"24": (24, "24 часа"), "168": (168, "неделю"),
                  "0": (0, "всё время")}
MAX_TEXT = 3800                 # предел сообщения Telegram — 4096

HEADER = "❄️🎄 <b>MoneyClub Hub</b> · Winter Edition\n━━━━━━━━━━━━━━━━━━\n"
MENU_BTN = ("« Меню", "menu")

HELP = (
    "Как пользоваться MoneyClub Hub\n\n"
    "💰 Торговля (реальные деньги) — бот торгует на ваших счетах. Если по "
    "паре ещё нет данных, он сначала "
    f"{CALIB_MIN_MINUTES} минут записывает цены без денег, потом сам "
    "включает торговлю и пишет сюда.\n"
    "🧪 Тест без денег — только запись цен обеих бирж, сделок нет.\n"
    "⏹ Стоп — бот закрывает позиции на обеих биржах и останавливается.\n"
    "⏸ Пауза — новые позиции не открываются, закрытие идёт как обычно.\n\n"
    "🔁 Сменить пару — тикер для Entropy ↔ Lighter RH. Все кнопки меню "
    "работают с парой, которая указана в шапке.\n"
    "🛠 Настроить пару — проверит пару на биржах, поставит центр коридора по "
    "записи цен, вернёт пороги и включит автокоридор.\n"
    "⚙️ Режим и стратегия — выбор из 5 стратегий (1..5) и автокоридор.\n"
    "📏 Лимиты — размер позиции и сделки.  🛑 Стоп-лосс — стоп по "
    "убытку за сессию.\n"
    "🌊 Meteora LP — отдельный бот пулов на Solana (/meteora).\n"
    "📊 Статус · 💰 Результат · 📄 Отчёт — что происходит и сколько "
    "заработано.\n\n"
    "Меню всегда можно открыть командой /menu.\n"
    "Ключи бирж меняются только на сервере (команда moneyclub).")

Buttons = Optional[List[List[Tuple[str, str]]]]


# ------------------------------------------------------------- Telegram API

class Api:
    """Одно «живое» сообщение: send() меняет сообщение, на котором нажали
    кнопку (или последнее отправленное в этом ответе), а если это нельзя —
    присылает новое."""

    def __init__(self, token: str, chat_id: str):
        self.token = token
        self.chat_id = str(chat_id)
        self.offset: Optional[int] = None
        self.msg_id: Optional[int] = None

    def call(self, method: str, payload: dict, timeout: float = 15.0) -> dict:
        import urllib.error
        url = club.TG_API.format(token=self.token, method=method)
        try:
            return club._http_json(url, payload, timeout=timeout)
        except urllib.error.HTTPError as e:
            try:
                return json.loads(e.read().decode("utf-8"))
            except Exception:
                return {"ok": False, "description": f"HTTP {e.code}"}

    def send(self, text: str, buttons: Buttons = None, html_text: bool = False,
             new: bool = False) -> None:
        body = text if html_text else html.escape(text[:MAX_TEXT], quote=False)
        payload = {"chat_id": self.chat_id, "text": HEADER + body,
                   "parse_mode": "HTML", "disable_web_page_preview": True,
                   "reply_markup": {"inline_keyboard": [
                       [{"text": t, "callback_data": d} for t, d in row]
                       for row in (buttons or [])]}}
        if self.msg_id is not None and not new:
            d = self.call("editMessageText",
                          dict(payload, message_id=self.msg_id))
            if d.get("ok") or "not modified" in str(d.get("description")):
                return
            log(f"edit refused: {d.get('description')}")
        d = self.call("sendMessage", payload)
        if d.get("ok"):
            self.msg_id = (d.get("result") or {}).get("message_id")
        else:
            log(f"send refused: {d.get('description')}")

    def answer(self, callback_id: str) -> None:
        self.call("answerCallbackQuery", {"callback_query_id": callback_id})

    def send_document(self, file_path: str, caption: str = "") -> bool:
        """Отправляет файл (например CSV-отчёт) в чат Telegram через multipart/form-data."""
        import urllib.request
        import uuid
        if not os.path.exists(file_path):
            return False
        boundary = "----MoneyClubBoundary" + uuid.uuid4().hex
        filename = os.path.basename(file_path)
        with open(file_path, "rb") as fh:
            file_bytes = fh.read()
        parts = []
        for k, v in (("chat_id", self.chat_id), ("caption", caption)):
            if v:
                parts.append(
                    f"--{boundary}\r\n"
                    f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
                    f"{v}\r\n".encode("utf-8")
                )
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="document"; filename="{filename}"\r\n'
            f"Content-Type: text/csv\r\n\r\n".encode("utf-8")
            + file_bytes
            + f"\r\n--{boundary}--\r\n".encode("utf-8")
        )
        body = b"".join(parts)
        url = club.TG_API.format(token=self.token, method="sendDocument")
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "User-Agent": "moneyclub-hub",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=25) as r:
                res = json.loads(r.read().decode("utf-8"))
                return bool(res.get("ok"))
        except Exception as e:
            log(f"sendDocument error: {e!r}")
            return False

    def set_commands(self) -> None:
        """Список команд Telegram + постоянная кнопка Меню."""
        self.call("setMyCommands", {"commands": [
            {"command": "menu", "description": "Меню MoneyClub Hub"},
            {"command": "meteora", "description": "Meteora LP (Консервативный + RWA)"},
            {"command": "help", "description": "Справка"},
        ]})

    def send_persistent_menu_button(self) -> None:
        self.call("sendMessage", {
            "chat_id": self.chat_id,
            "text": "⌨️ Кнопка «🌊 Меню» закреплена внизу экрана.",
            "reply_markup": {
                "keyboard": [[{"text": "🌊 Меню"}, {"text": "🔄 Статус"}]],
                "resize_keyboard": True,
                "is_persistent": True,
            },
        })

    def updates(self, timeout: int = 25) -> list:
        payload = {"timeout": timeout,
                   "allowed_updates": ["message", "callback_query"]}
        if self.offset is not None:
            payload["offset"] = self.offset
        d = self.call("getUpdates", payload, timeout=timeout + 10)
        if not d.get("ok"):
            raise RuntimeError(d.get("description") or "getUpdates failed")
        res = d.get("result") or []
        for u in res:
            self.offset = int(u["update_id"]) + 1
        return res

    def skip_backlog(self) -> None:
        """Команды, присланные, пока слушатель не работал, не выполняются
        задним числом (например, старый /stop)."""
        d = self.call("getUpdates", {"offset": -1, "timeout": 0})
        res = d.get("result") or []
        if res:
            self.offset = int(res[-1]["update_id"]) + 1


def parse(update: dict, chat_id: str):
    """(вид, текст, id_кнопки, id_сообщения) строго для личного чата владельца; None для чужих."""
    if "callback_query" in update:
        q = update["callback_query"]
        msg = q.get("message") or {}
        chat_obj = msg.get("chat") or {}
        sender = q.get("from") or {}
        if str(chat_obj.get("id", "")) != str(chat_id):
            return None
        if chat_obj.get("type") and chat_obj.get("type") != "private":
            return None
        if sender and (str(sender.get("id", "")) != str(chat_id) or sender.get("is_bot")):
            return None
        return "button", str(q.get("data") or ""), q.get("id"), \
            msg.get("message_id")
    msg = update.get("message") or {}
    chat_obj = msg.get("chat") or {}
    sender = msg.get("from") or {}
    if str(chat_obj.get("id", "")) != str(chat_id):
        return None
    if chat_obj.get("type") and chat_obj.get("type") != "private":
        return None
    if sender and (str(sender.get("id", "")) != str(chat_id) or sender.get("is_bot")):
        return None
    text = (msg.get("text") or "").strip()
    if not text:
        return None
    return "text", text, None, None


def log(msg: str) -> None:
    print(time.strftime("%Y-%m-%d %H:%M:%S ") + msg, flush=True)


# ------------------------------------------------------------- состояние

def running():
    """(бот этой папки или None, запущен ли чужой бот)."""
    bots = club.find_bots()
    ours = [b for b in bots if b.ours]
    return (ours[0] if ours else None), any(not b.ours for b in bots)


def snapshot() -> Optional[dict]:
    try:
        with open(SNAPSHOT, encoding="utf-8") as fh:
            d = json.load(fh)
    except Exception:
        return None
    if time.time() - float(d.get("ts") or 0) > SNAPSHOT_FRESH_SEC:
        return None
    return d


def settings_line(pair=None) -> str:
    try:
        v = club.cfg_values(pair)
        ab = club.autoband_values()
        lim = v["max_loss_pct"]
        return (f"{club.strategy_label(v['exec_mode'])} · "
                f"{club.autoband_short(ab)}\n"
                f"Лимит {club.usd(v['pos_entropy'])} / сделка "
                f"{club.usd(v['order'])} · стоп "
                + (f"{club.fmt(lim, True)}%" if lim > 0 else "выкл")
                + f" · плечо {int(v.get('leverage', 0) or 0)}x")
    except Exception as e:
        return f"Настройки не читаются: {e}"


def recorded_median(path: str, hours: float = 24.0, min_samples: int = 10):
    """(медиана премии за последние сутки или None, минут записи) прямо по
    минутному файлу записи цен. Анализ в меню сервера ждёт 6 часов данных —
    для старта торговли хватает CALIB_MIN_MINUTES: дальше центр плавает за
    рынком, а коридор ведёт автокоридор."""
    import csv
    import statistics
    cutoff = time.time() - hours * 3600
    prem = []
    try:
        with open(path, newline="") as fh:
            for r in csv.DictReader(fh):
                try:
                    if float(r["minute_ts"]) < cutoff:
                        continue
                    if int(r["samples"]) < min_samples:
                        continue
                    prem.append(float(r["premium_close_bps"]))
                except (KeyError, ValueError, TypeError):
                    continue
    except FileNotFoundError:
        return None, 0
    if len(prem) < CALIB_MIN_MINUTES:
        return None, len(prem)
    return round(statistics.median(prem), 1), len(prem)


def golive_load():
    """Пара, на которой после записи цен надо самому включить торговлю."""
    try:
        with open(GOLIVE, encoding="utf-8") as fh:
            d = json.load(fh)
        return tuple(d["pair"]), float(d["ts"])
    except Exception:
        return None


def golive_save(pair) -> None:
    os.makedirs(club.LOG_DIR, exist_ok=True)
    club._atomic_write(GOLIVE, json.dumps({"pair": list(pair),
                                           "ts": time.time()}))


def golive_clear() -> None:
    try:
        os.remove(GOLIVE)
    except OSError:
        pass


# ------------------------------------------------------------- действия

class Control:
    def __init__(self, api: Api):
        self.api = api

    @staticmethod
    def pair():
        """Пара, с которой работает меню: у запущенного бота — его пара,
        иначе выбранная."""
        return club.current_pair()

    def minutes_left(self, pair) -> int:
        _med, n = self.recorded_minutes(pair)
        return max(CALIB_MIN_MINUTES - n, 1)

    # -- меню
    def menu(self, note: str = "") -> None:
        bot, foreign = running()
        pair = self.pair()
        e = lambda s: html.escape(str(s), quote=False)  # noqa: E731
        lines = []
        if note:
            lines += [e(note), ""]
        lines.append(f"⚡ <b>Entropy Arb</b> · <b>{e(pair[1])}</b> "
                     f"({e(club.pair_label(pair).split(' · ', 1)[-1])})")
        gl = golive_load()
        if bot is not None and not bot.record:
            paused = (snapshot() or {}).get("paused")
            lines.append("⏸ <b>Торговля на паузе</b> (новые позиции не "
                         "открываются)" if paused else
                         "🟢 <b>Торгует на реальные деньги</b>")
        elif bot is not None:
            s = "🧪 <b>Тестовая запись</b> (без денег, без сделок)"
            if gl is not None and gl[0] == tuple(pair):
                s += (f"\n⏳ Торговля включится сама примерно через "
                      f"{self.minutes_left(pair)} мин")
            lines.append(s)
        elif foreign:
            lines.append("⚠ На сервере работает другой бот — этот не "
                         "запущен")
        else:
            s = "⏹ <b>Остановлен</b>"
            if club.autorun_load() is not None:
                s += " · автоперезапуск ждёт (раз в 5 минут)"
            lines.append(s)
        lines.append(e(settings_line(pair)))
        # Второй модуль хаба: Meteora LP (Solana)
        m_info = meteora_ctl.status_summary()
        m_st = m_info.get("state") or {}
        if m_info["running"]:
            m_eq = float(m_st.get("totalUsd") or 0)
            m_pos = len(m_st.get("positions") or [])
            m_lbl = ("🟢 LIVE" if m_info["mode"] == "live"
                     else f"🧪 Бумага (${float(m_st.get('initialDepositUsd') or 0):,.0f})")
            lines.append(f"\n🌊 <b>Solana Meteora LP</b>: <b>{m_lbl}</b> · "
                         f"${m_eq:,.2f} · пулов {m_pos}")
        else:
            lines.append("\n🌊 <b>Solana Meteora LP</b>: ⏹ остановлен")
        if bot is None:
            top = [[("💰 Торговля (реальные деньги)", "run")],
                   [("🧪 Тест без денег", "record"),
                    ("🛠 Настроить пару", "fix")]]
        elif bot.record:
            top = [[("💰 Включить торговлю (реальные деньги)", "run")],
                   [("⏹ Стоп", "stop"), ("🛠 Настроить пару", "fix")]]
        else:
            snap = snapshot() or {}
            top = [[("⏹ Стоп", "stop"),
                    ("▶️ Снять паузу", "resume") if snap.get("paused")
                    else ("⏸ Пауза", "pause")],
                   [("💰 Результат", "pnl"), ("🛠 Настроить пару", "fix")]]
        rows = top + [
            [("🔁 Сменить пару", "pair"), ("⚙️ Режим и стратегия", "mode")],
            [("📏 Лимиты", "limits"), ("🛑 Стоп-лосс", "stoploss")],
            [("📊 Статус", "status"), ("📄 Отчёт", "report")],
            [("🌊 Meteora LP · Solana", "met:menu"), ("❓ Помощь", "help")],
        ]
        self.api.send("\n".join(lines), rows, html_text=True)

    def status(self, kind: str) -> None:
        bot, _ = running()
        if bot is None:
            self.menu("Бот не запущен — состояния и результата сессии нет.")
            return
        snap = snapshot()
        if snap is None:
            text = ("Бот запущен, но ещё не прислал состояние (первые "
                    "секунды после старта). Нажмите «Обновить» через "
                    "полминуты.")
        else:
            text = snap.get(kind) or "—"
        self.api.send(text, [[("🔄 Обновить", kind), MENU_BTN]])

    def pause(self, cmd: str) -> None:
        bot, _ = running()
        if bot is None or bot.record:
            self.menu("Пауза нужна только во время торговли.")
            return
        club._atomic_write(CONTROL, json.dumps({"cmd": cmd,
                                                "ts": time.time()}))
        self.menu("⏸ Передал боту: пауза — ответ придёт отдельным "
                  "сообщением." if cmd == "/pause" else
                  "▶️ Передал боту: снять паузу — ответ придёт отдельным "
                  "сообщением.")

    # -- торговля / запись / стоп
    def ask_run(self) -> None:
        bot, foreign = running()
        if foreign:
            self.menu("На сервере работает другой бот — второй запускать "
                      "нельзя.")
            return
        if bot is not None and not bot.record:
            self.menu("Бот уже торгует.")
            return
        pair = self.pair()
        extra = ""
        if not self.ready_to_trade(pair):
            extra = (f"\n\nПо {pair[1]} ещё нет данных. Сначала "
                     f"~{self.minutes_left(pair)} мин записываю цены без "
                     f"денег, потом сам включаю торговлю и пишу сюда.")
        self.api.send(f"💰 Запустить ТОРГОВЛЮ НА РЕАЛЬНЫЕ ДЕНЬГИ?\n\n"
                      f"{club.pair_label(pair)}\n{settings_line(pair)}"
                      + extra,
                      [[("✅ Да, торговать", "run!"), ("Отмена", "menu")]])

    def run(self, record: bool = False) -> None:
        bot, foreign = running()
        pair = self.pair()
        if foreign or (bot is not None and (record or not bot.record)):
            self.menu("Бот уже работает — сначала Стоп.")
            return
        if not record:
            why = self.cannot_trade(pair)
            if why:
                self.api.send(why[0], why[1])
                return
            if not club.is_calibrated(club.cfg_values(pair)):
                # данных ещё нет: запись цен, потом торговля сама
                golive_save(pair)
                if bot is None:
                    self.launch(pair, record=True,
                                done=f"🧪 Записываю цены {pair[1]} без денег."
                                     f" Примерно через "
                                     f"{self.minutes_left(pair)} мин сам "
                                     f"включу торговлю и напишу сюда.")
                else:
                    self.menu(f"Запись уже идёт. Примерно через "
                              f"{self.minutes_left(pair)} мин сам включу "
                              f"торговлю и напишу сюда.")
                return
            if bot is not None:          # запись → торговля
                self.restart(pair, record=False)
                return
        golive_clear()
        self.launch(pair, record=record)

    def launch(self, pair, record: bool, done: str = "") -> None:
        self.api.send("Запускаю…")
        ok = club.launch_bot(record=record, pair=pair)
        if not ok:
            golive_clear()
            self.menu("✘ Бот не запустился. Подробности — на сервере "
                      "(команда moneyclub → Старт) или в logs/stderr.log.")
            return
        self.menu(done or ("✅ Запущена тестовая запись (без денег)." if record
                           else "✅ Запущена торговля на реальные деньги."))

    def cannot_trade(self, pair):
        """(текст, кнопки), если торговать по паре сейчас нельзя. Центр
        коридора ставит сам, если хватает записи цен."""
        from entropy_arb import journal
        _, keys_ok = club.keys_state(pair[0])
        if not keys_ok:
            return ("✘ Ключи для этой биржи не заполнены. Ключи вводятся "
                    "только на сервере: команда moneyclub → Настройки → "
                    "Ключи.", [[MENU_BTN]])
        if not club.live_deps_ok():
            return ("✘ Не установлены библиотеки боевого режима. Запустите "
                    "установку ещё раз той же командой.", [[MENU_BTN]])
        v = club.cfg_values(pair)
        if not club.is_calibrated(v):
            self.auto_calibrate(pair)
        path = v["trades_csv"]
        marker = journal.read_marker(path)
        last = journal.last_session(path)
        if marker is not None or (last is not None
                                  and last.get("positions_closed") == "0"):
            return ("⚠ Прошлый запуск мог оставить открытые позиции. "
                    "Проверьте позиции на обеих биржах и подтвердите.",
                    [[("Позиции проверил, запускать", "clearmark!"),
                      ("Отмена", "menu")]])
        return None

    def recorded_minutes(self, pair):
        """(медиана премии за сутки или None, минут записи)."""
        return recorded_median(club.cfg_values(pair)["csv"])

    def ready_to_trade(self, pair) -> bool:
        """Центр есть или его можно поставить по записи."""
        if club.is_calibrated(club.cfg_values(pair)):
            return True
        med, n = self.recorded_minutes(pair)
        return med is not None and n >= CALIB_MIN_MINUTES

    def auto_calibrate(self, pair) -> Optional[float]:
        """Центр коридора по медиане премии из записи цен; None — мало
        данных."""
        med, n = self.recorded_minutes(pair)
        if med is None or n < CALIB_MIN_MINUTES:
            return None
        club.save_config([("thresholds", "midline_bps", club.fmt(med))], pair)
        log(f"центр {pair[1]}: {med} по {n} мин записи")
        return med

    def ask_record(self) -> None:
        bot, foreign = running()
        if bot is not None or foreign:
            self.menu("Бот уже работает — сначала Стоп.")
            return
        pair = self.pair()
        _med, n = self.recorded_minutes(pair)
        self.api.send(f"🧪 Запустить тест без денег: {club.pair_label(pair)}?"
                      f"\n\nБот только записывает цены обеих бирж, сделок "
                      f"нет. Записано за сутки: {n} мин.",
                      [[("✅ Да, тест", "record!"), ("Отмена", "menu")]])

    def clear_marker(self) -> None:
        from entropy_arb import journal
        journal.clear_marker(club.cfg_values(self.pair())["trades_csv"])
        self.run()

    def ask_stop(self) -> None:
        bot, _ = running()
        golive = golive_load() is not None
        if bot is None:
            golive_clear()
            if club.autorun_load() is not None:
                club.autorun_clear()
                self.menu("Бот не запущен (похоже, остановился сам). "
                          "Автоперезапуск выключен.")
            else:
                self.menu("Бот и так остановлен.")
            return
        if bot.record:
            text = ("Остановить тестовую запись?" +
                    (" Торговля после неё тоже не включится." if golive
                     else ""))
        else:
            text = ("⏹ Остановить торговлю? Бот закроет позиции на обеих "
                    "биржах и пришлёт итог сессии.")
        self.api.send(text, [[("✅ Да, остановить", "stop!"),
                              ("Отмена", "menu")]])

    def stop(self, show: bool = True) -> Optional[bool]:
        """Останавливает; вернёт режим (True — запись), если бот работал."""
        golive_clear()
        bot, _ = running()
        if bot is None:
            if show:
                self.menu("Бот и так остановлен.")
            return None
        self.api.send("Останавливаю" + (
            "…" if bot.record else ", закрываю позиции на обеих биржах — "
            "это занимает до минуты…"))
        record = bot.record
        ok = club.stop_bots([b for b in club.find_bots() if b.ours])
        if not ok:
            self.menu("✘ Не удалось остановить бота — проверьте на сервере "
                      "(команда moneyclub → Стоп).")
            return None
        if show:
            self.menu("⏹ Бот остановлен.")
        return record

    def restart(self, pair=None, record=None) -> None:
        was = self.stop(show=False)
        if was is None:
            self.menu("Бот не работал — ничего не перезапускаю.")
            return
        if pair is not None:
            club.set_current_pair(pair)
        self.run(record=was if record is None else record)

    def tick(self) -> None:
        """Раз в цикл слушателя: запись цен набрала данных — включить
        торговлю, о которой просили."""
        gl = golive_load()
        if gl is None:
            return
        pair, ts = gl
        bot, _ = running()
        if (time.time() - ts > GOLIVE_MAX_SEC or bot is None
                or not bot.record or (bot.venue, bot.ticker) != pair):
            golive_clear()               # остановили или сменили пару
            return
        if not self.ready_to_trade(pair):
            return
        self.api.msg_id = None           # новое сообщение — с уведомлением
        self.auto_calibrate(pair)
        log(f"запись {pair[1]} готова — включаю торговлю")
        self.restart(pair, record=False)

    # -- настройки
    def change(self, changes, what: str) -> None:
        """Сохраняет для пары из шапки. Если бот работает — предлагает
        перезапуск (настройки бот подхватывает только при старте)."""
        try:
            club.save_config(changes, self.pair())
        except Exception as e:
            self.menu(f"✘ Не сохранено: {e}")
            return
        bot, _ = running()
        if bot is None:
            self.menu(f"✔ {what}. Применится при следующем запуске.")
            return
        self.api.send(f"✔ {what}.\n\nБот подхватит это после перезапуска"
                      + ("" if bot.record else
                         " (при остановке он закроет позиции)") + ".",
                      [[("🔄 Перезапустить сейчас", "restart!"),
                        ("Позже", "menu")]])

    def mode_screen(self) -> None:
        from entropy_arb.strategy import STRATEGIES
        pair = self.pair()
        v = club.cfg_values(pair)
        ab = club.autoband_values()
        cur = club.autoband_profile(ab) if ab["enabled"] else None
        rows = [[(("● " if name == cur else "") + name, f"ab:{name}")
                 for name, _sh, _c, _n in club.AUTOBAND_PROFILES]]
        smode = v["exec_mode"]
        st_btns = [
            (("● " if key == smode else "") + f"№{num} · {title}", f"st:{key}")
            for key, (num, title) in STRATEGIES.items()
        ]
        rows.append(st_btns[:2])
        rows.append(st_btns[2:4])
        rows.append(st_btns[4:])
        rows.append([MENU_BTN])
        notes = "\n".join(f"• {n}: {t}" for n, _s, _c, t
                          in club.AUTOBAND_PROFILES)
        self.api.send(
            "⚙️ <b>Режим и стратегия</b>\n\n"
            "Автокоридор — КОГДА входить (для №1 и №2):\n" + notes +
            "\n\nСтратегии (1–5):\n"
            "• №1: обе ноги сразу\n"
            "• №2: объём (не дороже $1 / $10k)\n"
            "• №3: сетка (шаг 10 bps)\n"
            "• №4: спокойный откат (после HFT-пика)\n"
            "• №5: адаптивная сетка (4–8 bps, ночью ×1.5)\n\n"
            f"Сейчас: <b>{html.escape(club.strategy_label(smode), quote=False)}</b> · "
            f"{html.escape(club.autoband_short(ab), quote=False)}", rows, html_text=True)

    def set_mode(self, name: str) -> None:
        prof = next((p for p in club.AUTOBAND_PROFILES if p[0] == name), None)
        if prof is None:
            return
        _n, share, cost, _t = prof
        self.change([("autoband", "share", club.fmt(share, True)),
                     ("autoband", "max_cost_usd", club.fmt(cost, True)),
                     ("autoband", "enabled", "true")],
                    f"Автокоридор: режим «{name}»")

    def set_strategy(self, mode: str) -> None:
        from entropy_arb.strategy import STRATEGIES
        if mode not in STRATEGIES:
            return
        self.change([("execution", "mode", mode)],
                    club.strategy_label(mode))

    def toggle_quiet(self) -> None:
        from entropy_arb.quiethours import DEFAULT_QUIET_HOURS
        v = club.cfg_values(self.pair())
        cur = (v.get("quiet_hours_msk", "") or "").strip()
        if cur:
            self.change([("execution", "quiet_hours_msk", '""')],
                        "Пауза по часам UTC выключена")
        else:
            self.change([("execution", "quiet_hours_msk",
                          f'"{DEFAULT_QUIET_HOURS}"')],
                        f"Пауза по часам UTC включена ({DEFAULT_QUIET_HOURS})")

    def set_quiet(self, args: List[str]) -> None:
        from entropy_arb.quiethours import DEFAULT_QUIET_HOURS, parse_windows
        if not args:
            self.toggle_quiet()
            return
        raw = " ".join(args).strip()
        low = raw.lower()
        if low in ("off", "выкл", "0", "none", "no"):
            self.change([("execution", "quiet_hours_msk", '""')],
                        "Пауза по часам UTC выключена")
            return
        if low in ("on", "вкл", "1", "default"):
            self.change([("execution", "quiet_hours_msk",
                          f'"{DEFAULT_QUIET_HOURS}"')],
                        f"Пауза по часам UTC включена ({DEFAULT_QUIET_HOURS})")
            return
        if not parse_windows(raw):
            self.menu("Неверный формат окон. Пример: /quiet 03:00-08:00,11:00-12:00 или /quiet off")
            return
        self.change([("execution", "quiet_hours_msk", f'"{raw}"')],
                    f"Пауза по часам UTC: {raw}")

    # -- пара
    def pair_screen(self) -> None:
        ent, hed, err = club.fetch_markets(VENUE)
        rows, row = [], []
        cur = self.pair()
        for t in club.pair_list(VENUE):
            if err is None:
                try:
                    ok, _why, _e, _h, _dex = club.market_status((VENUE, t),
                                                                ent, hed)
                except Exception:
                    ok = False
                if not ok:
                    continue
            mark = "● " if cur == (VENUE, t) else ""
            row.append((f"{mark}{t}", f"pair:{t}"))
            if len(row) == 3:
                rows.append(row)
                row = []
        if row:
            rows.append(row)
        rows.append([MENU_BTN])
        note = ("" if err is None else
                "\n(Биржи сейчас не ответили — показываю все тикеры.)")
        self.api.send(f"🔁 Сменить пару (Entropy ↔ Lighter RH)\n\nСейчас: "
                      f"{cur[1]}. Выберите тикер:{note}", rows)

    def pair_buttons(self, pair, prefix: str):
        t = pair[1]
        return [[("💰 Торговля (реальные деньги)", f"{prefix}T:{t}")],
                [("🧪 Тест без денег", f"{prefix}R:{t}"), ("Отмена", "menu")]]

    def check_market(self, pair) -> Optional[str]:
        """Почему пару сейчас выбрать нельзя (None — можно); запоминает,
        где торгуется первая нога."""
        ent, hed, err = club.fetch_markets(VENUE)
        if err is not None:
            return None
        ok, why, _e, _h, dex = club.market_status(pair, ent, hed)
        if not ok:
            return why
        club.remember_dex(pair, dex)
        return None

    def ask_pair(self, ticker: str) -> None:
        if ticker not in club.pair_list(VENUE):
            return
        pair = (VENUE, ticker)
        why = self.check_market(pair)
        if why:
            self.menu(f"✘ {ticker}: {why} — выбрать нельзя.")
            return
        note = ("" if self.ready_to_trade(pair) else
                f"\n\nПо {ticker} ещё нет данных: при Торговле бот сначала "
                f"~{self.minutes_left(pair)} мин запишет цены без денег, "
                f"потом сам включит торговлю.")
        bot, _ = running()
        if bot is None:
            club.set_current_pair(pair)
            self.api.send(f"✔ Пара: {club.pair_label(pair)}.\nЧто "
                          f"запустить?" + note, self.pair_buttons(pair, "go"))
            return
        if (bot.venue, bot.ticker) == pair:
            self.menu(f"Бот уже работает с {ticker}.")
            return
        self.api.send(f"Сейчас бот работает с {bot.ticker}. Остановить его"
                      + ("" if bot.record else " (с закрытием позиций)") +
                      f" и запустить {ticker}?" + note,
                      self.pair_buttons(pair, "sw"))

    def go_pair(self, mode: str, ticker: str, switch: bool) -> None:
        """mode: T — торговля, R — тест без денег."""
        if ticker not in club.pair_list(VENUE):
            return
        pair = (VENUE, ticker)
        record = mode == "R"
        if switch and running()[0] is not None:
            self.restart(pair, record=record)
            return
        club.set_current_pair(pair)
        self.run(record=record)

    # -- починка пары
    def ask_fix(self) -> None:
        pair = self.pair()
        self.api.send(f"🛠 Настроить пару {pair[1]}?\n\n"
                      "• проверю, что пара есть на обеих биржах;\n"
                      "• поставлю центр коридора по записи цен за сутки;\n"
                      "• верну запасные пороги к стандартным;\n"
                      "• включу автокоридор.\n\n"
                      "Лимиты, стоп-лосс и стратегия не меняются.",
                      [[("✅ Да, настроить", "fix!"), ("Отмена", "menu")]])

    def fix(self) -> None:
        pair = self.pair()
        why = self.check_market(pair)
        if why:
            self.menu(f"✘ {pair[1]}: {why}. Выберите другую пару.")
            return
        done = ["✔ пара есть на обеих биржах"]
        d = club.DEFAULT_THRESHOLDS
        changes = [("thresholds", "upper_bps", club.fmt(d["upper_bps"])),
                   ("thresholds", "lower_bps", club.fmt(d["lower_bps"]))]
        med, n = self.recorded_minutes(pair)
        cur = club.cfg_values(pair)["midline_bps"]
        if med is not None:
            changes.append(("thresholds", "midline_bps", club.fmt(med)))
            done.append(f"✔ центр коридора {club.fmt(med)} bps (по {n} мин "
                        f"записи)")
        elif club.is_calibrated(club.cfg_values(pair)):
            done.append(f"• центр оставил {club.fmt(cur)} bps — записи цен "
                        f"мало ({n} мин)")
        else:
            done.append(f"• центра пока нет: нажмите «Торговля» — бот сам "
                        f"запишет цены ~{self.minutes_left(pair)} мин и "
                        f"включит торговлю")
        done.append(f"✔ запасные пороги +{club.fmt(d['upper_bps'])} / "
                    f"−{club.fmt(d['lower_bps'])} bps")
        try:
            club.save_config(changes, pair)
            if not club.autoband_values()["enabled"]:
                club.save_config([("autoband", "enabled", "true")], pair)
            done.append("✔ автокоридор включён")
        except Exception as e:
            self.menu(f"✘ Не сохранено: {e}")
            return
        bot, _ = running()
        text = f"🛠 {pair[1]} настроена:\n" + "\n".join(done)
        if bot is None:
            self.menu(text)
            return
        self.api.send(text + "\n\nБот подхватит это после перезапуска.",
                      [[("🔄 Перезапустить сейчас", "restart!"),
                        ("Позже", "menu")]])

    # -- лимиты, стоп-лосс, отчёт
    def limits(self, args: List[str]) -> None:
        pair = self.pair()
        v = club.cfg_values(pair)
        if len(args) != 2:
            cur = (v["pos_entropy"], v["order"])
            btn = lambda p, o: ((("● " if cur == (p, o) else "")  # noqa: E731
                                 + f"${p} / ${o}"), f"lim:{p}:{o}")
            rows = [[btn(p, o) for p, o in LIMIT_CHOICES[:2]],
                    [btn(p, o) for p, o in LIMIT_CHOICES[2:]],
                    [MENU_BTN]]
            self.api.send(f"📏 Лимиты {pair[1]}: позиция / сделка\n\n"
                          f"Сейчас: {club.usd(v['pos_entropy'])} / "
                          f"{club.usd(v['order'])} (минимум сделки "
                          f"{club.usd(v['min_order'])}).\n\nВыберите кнопку "
                          f"или напишите свои числа: /limits 150 25", rows)
            return
        try:
            pos, order = (float(a.replace(",", ".").lstrip("$")) for a in args)
        except ValueError:
            self.menu("Нужны два числа, например /limits 150 25")
            return
        if not (0 < order <= pos <= 100000) or order < v["min_order"]:
            self.menu(f"Сделка должна быть не меньше "
                      f"{club.usd(v['min_order'])} и не больше лимита "
                      f"позиции.")
            return
        self.change([("entropy", "max_position_usd", club.fmt(pos, True)),
                     ("hedge", "max_position_usd", club.fmt(pos, True)),
                     ("sizing", "max_order_notional_usd",
                      club.fmt(order, True))],
                    f"Лимит позиции {club.usd(pos)}, сделка до "
                    f"{club.usd(order)}")

    def stoploss_screen(self) -> None:
        lim = club.cfg_values(self.pair())["max_loss_pct"]
        rows = [[((("● " if abs(lim - p) < 1e-9 else "") + f"{club.fmt(p)}%"),
                  f"sl:{club.fmt(p)}") for p in STOPLOSS_CHOICES],
                [(("● " if lim <= 0 else "") + "Выключить", "sl:0"),
                 MENU_BTN]]
        self.api.send("🛑 Стоп по убытку\n\nБот останавливается и закрывает "
                      "позиции, если за сессию потерял столько процентов "
                      "баланса.\nСейчас: "
                      + (f"{club.fmt(lim, True)}%" if lim > 0 else "выключен")
                      + "\nДругое число: /stoploss 4", rows)

    def set_stoploss(self, raw: str) -> None:
        try:
            pct = float(raw.replace(",", ".").rstrip("%"))
        except ValueError:
            self.menu("Нужно число процентов, например /stoploss 3")
            return
        if not 0 <= pct < 100:
            self.menu("От 0 до 99 процентов (0 — выключить).")
            return
        self.change([("risk", "max_loss_pct", club.fmt(pct))],
                    "Стоп по убытку: " + (f"{club.fmt(pct)}% за сессию"
                                          if pct > 0 else "выключен"))

    def report_screen(self) -> None:
        self.api.send(f"📄 Отчёт по сделкам {self.pair()[1]} за период:", [
            [(label.capitalize(), f"rep:{key}")
             for key, (_h, label) in REPORT_PERIODS.items()],
            [MENU_BTN]])

    def report(self, key: str) -> None:
        if key not in REPORT_PERIODS:
            return
        hours, label = REPORT_PERIODS[key]
        v = club.cfg_values(self.pair())
        self.api.send("Собираю отчёт…")
        try:
            r = subprocess.run(
                [club.PY, "tools/report.py", "--dir",
                 os.path.dirname(v["trades_csv"]) or club.LOG_DIR,
                 "--config", club.CONFIG, "--hours", str(hours), "--summary",
                 *club.report_args(v)],
                capture_output=True, text=True, timeout=120)
            out = r.stdout.strip() or r.stderr.strip()
        except Exception as e:
            out = f"Отчёт не собрался: {e}"
        self.api.send(f"📄 {club.pair_label(v['pair'])} · за {label}\n\n"
                      + (out or "Сделок за период нет."),
                      [[("Другой период", "report"), MENU_BTN]])

    # -- Meteora LP (Solana: Консервативный + RWA, v2.3.1)
    @staticmethod
    def _met_fmt_price(val: float) -> str:
        if val >= 1000:
            return f"{val:,.0f}"
        if val >= 10:
            return f"{val:,.2f}"
        if val >= 0.1:
            return f"{val:.4f}"
        return f"{val:.6g}"

    @classmethod
    def _met_price_bar(cls, low: float, cur: float, high: float, y_sym: str) -> str:
        if high <= low or low <= 0:
            return ""
        ratio = max(0.0, min(1.0, (cur - low) / (high - low)))
        pos = round(ratio * 10)
        return f"{cls._met_fmt_price(low)} {'─' * pos}●{'─' * (10 - pos)} {cls._met_fmt_price(high)} {y_sym}"

    def _met_profile_block(self, profile: str) -> list:
        info = meteora_ctl.status_summary(profile)
        st = info.get("state") or {}
        cfg = meteora_ctl.load_settings(profile)
        e = lambda s: html.escape(str(s), quote=False)  # noqa: E731
        if not info["running"]:
            badge = "⏹ Остановлен"
        elif st.get("stopLossTriggered"):
            badge = "🛑 СТОП-ЛОСС"
        elif cfg.get("pause_entries"):
            badge = "⏸ Входы на паузе"
        elif info["mode"] == "paper":
            badge = f"🧪 Бумажный (${float(st.get('initialDepositUsd') or 0):,.0f})"
        else:
            badge = "🟢 Работает (LIVE)"
        lines = [f"<b>{meteora_ctl.profile_title(profile)}</b> · {badge}"]
        if st and st.get("updatedAt"):
            eq = float(st.get("totalUsd") or 0)
            hodl = float(st.get("hodlUsd") or eq)
            lp = float(st.get("lpUsd") or 0)
            uncl = float(st.get("unclaimedUsd") or 0)
            cl = float(st.get("totalFeesClaimedUsd") or 0)
            lines.append(f"  Оценка: <b>${eq:,.2f}</b> (vs HODL {eq - hodl:+.2f}$) · LP ${lp:,.2f}")
            lines.append(f"  Комиссии: <b>${uncl:.2f}</b> (собрано ${cl:.2f})")
            for p in st.get("positions") or []:
                b = "🟢" if p.get("inRange") else "🟡"
                lines.append(
                    f"    {b} {e(p.get('pair') or '')}: ${float(p.get('lpUsd') or 0):,.2f} "
                    f"(fee ${float(p.get('unclaimedUsd') or 0):.3f})"
                )
                bar = self._met_price_bar(
                    float(p.get("priceLow") or 0),
                    float(p.get("currentPrice") or 0),
                    float(p.get("priceHigh") or 0),
                    str(p.get("ySymbol") or ""),
                )
                if bar:
                    lines.append(f"      <code>{e(bar)}</code>")
        elif not meteora_ctl.has_profile_key(profile):
            lines.append("  <i>Ключ не задан (настройте в moneyclub → Настройки → Ключи).</i>")
        else:
            lines.append("  <i>Ожидание первого тика…</i>")
        return lines

    def meteora_menu(self, note: str = "") -> None:
        e = lambda s: html.escape(str(s), quote=False)  # noqa: E731
        lines = []
        if note:
            lines += [e(note), ""]
        lines.append("🌊 <b>Meteora DLMM LP · Solana (v2.3.1)</b>")
        lines.append("")
        lines.extend(self._met_profile_block("conservative"))
        lines.append("")
        lines.extend(self._met_profile_block("rwa"))

        rows = [
            [("🔄 Обновить", "met:menu")],
            [("🛡 Консервативный", "met:w:conservative"), ("🚀 RWA (Акции)", "met:w:rwa")],
            [("🏆 HODL / Доходность", "met:hodl:conservative"), ("📈 Рынок (APR 24ч)", "met:apr")],
            [("❓ Памятка", "met:help"), MENU_BTN],
        ]
        self.api.send("\n".join(lines), rows, html_text=True)

    def meteora_wallet_screen(self, profile: str = "conservative", note: str = "") -> None:
        info = meteora_ctl.status_summary(profile)
        st = info.get("state") or {}
        cfg = meteora_ctl.load_settings(profile)
        e = lambda s: html.escape(str(s), quote=False)  # noqa: E731
        lines = []
        if note:
            lines += [e(note), ""]
        lines.extend(self._met_profile_block(profile))
        if st and st.get("updatedAt") and info["mode"] == "live":
            w_sol = float(st.get("walletSol") or 0)
            w_usdc = float(st.get("walletUsdc") or 0)
            res_icon = "✔" if w_sol >= 0.12 else "⚠ МАЛО"
            lines.append(f"Кошелёк: {w_sol:.4f} SOL + ${w_usdc:.2f} USDC (резерв {res_icon})")
            if st.get("stopLossTriggered"):
                lines.append("🛑 <b>Стоп-лосс активен до ручного сброса.</b>")
        mode_s = "Перелив" if cfg["allocation_mode"] == "smart_rotation" else "Параллельно"
        lines.append(
            f"\nФильтры: {mode_s} · Fee/TVL ≥ {cfg['min_fee_tvl_24h_pct']:.2f}% · "
            f"TVL ≥ ${cfg['min_tvl_usd']:,} · Лимит пула {cfg['max_pool_share_pct']}%"
        )

        if info["running"]:
            if info["mode"] == "live":
                pause_btn = (
                    ("▶ Разрешить входы", f"met:unpause:{profile}")
                    if cfg.get("pause_entries")
                    else ("⏸ Пауза входов", f"met:pause:{profile}")
                )
                top = [[("🔄 Обновить", f"met:w:{profile}"), pause_btn]]
                if st.get("stopLossTriggered"):
                    top.append([("🔄 Сброс стоп-лосса", f"met:rsl:{profile}")])
                top.append([("🛑 Закрыть все позиции", f"met:ask_close:{profile}")])
            else:
                top = [
                    [("🔄 Обновить", f"met:w:{profile}"), ("⏹ Остановить тест", "met:stop")],
                    [("💰 Перейти на LIVE", f"met:ask_live:{profile}"), ("🧪 Другая сумма", "met:paper")],
                ]
        else:
            if profile == "conservative":
                top = [[("🧪 Бумажный тест", "met:paper"), ("💰 Старт LIVE", f"met:ask_live:{profile}")]]
            else:
                top = [[("💰 Старт LIVE (RWA)", f"met:ask_live:{profile}")]]

        rows = top + [
            [("⚙️ Пулы и фильтры", f"met:cfg:{profile}"), ("🏆 HODL / Доходность", f"met:hodl:{profile}")],
            [("📄 Отчёт", "met:report"), ("📥 CSV", "met:csv")],
            [("« Meteora LP", "met:menu"), MENU_BTN],
        ]
        self.api.send("\n".join(lines), rows, html_text=True)

    def meteora_config_screen(self, note: str = "", profile: str = "conservative") -> None:
        cfg = meteora_ctl.load_settings(profile)
        enabled = set(cfg["enabled_pools"])
        mode = cfg["allocation_mode"]
        min_f = cfg["min_fee_tvl_24h_pct"]
        min_t = cfg["min_tvl_usd"]
        mode_lbl = (
            "🔄 Умный перелив" if mode == "smart_rotation"
            else "📊 Параллельно"
        )
        lines = []
        if note:
            lines += [note, ""]
        lines.extend([
            f"⚙️ Настройки · {meteora_ctl.profile_title(profile)}",
            f"Режим: {mode_lbl} · Fee/TVL ≥ {min_f:.2f}%/день · TVL ≥ ${min_t:,}",
            "",
            "📖 Простыми словами:",
            "• 📊 Параллельно — бот держит сразу несколько пулов, чтобы не класть всё в одну корзину.",
            "• 🔄 Перелив — если другой пул платит в 2× больше, бот сам переносит туда деньги (без свапов).",
            "• Fee/TVL (0.05%–0.40%) — мин. доход пула в день. 0.05% = заходит чаще; 0.40% = ждёт только самые жирные пулы.",
            "• TVL ($25k–$80k) — мин. размер пула. Выше = крупнее и спокойнее пул, меньше резких скачков.",
            "",
            "Нажимайте на пулы для включения/выключения:",
        ])
        pool_btns = []
        row = []
        for pair in meteora_ctl.all_pairs(profile):
            mark = "✅ " if pair in enabled else "⬜ "
            row.append((mark + pair, f"met:tog:{profile}:{pair}"))
            if len(row) == 2:
                pool_btns.append(row)
                row = []
        if row:
            pool_btns.append(row)

        mode_row = [
            (("● " if mode == "smart_rotation" else "") + "🔄 Перелив",
             f"met:mode:{profile}:smart_rotation"),
            (("● " if mode == "parallel" else "") + "📊 Параллельно",
             f"met:mode:{profile}:parallel"),
        ]
        minf_row = [
            (("● " if abs(min_f - v) < 0.01 else "") + f"≥{v:.2f}%", f"met:minf:{profile}:{v}")
            for v in (0.05, 0.15, 0.25, 0.40)
        ]
        tvl_row = [
            (("● " if min_t == v else "") + f"TVL≥${v // 1000}k", f"met:tvl:{profile}:{v}")
            for v in (25000, 40000, 80000)
        ]
        rows = pool_btns + [mode_row, minf_row, tvl_row, [(f"« {profile}", f"met:w:{profile}"), MENU_BTN]]
        self.api.send("\n".join(lines), rows)

    def meteora_paper_screen(self) -> None:
        text = (
            "🧪 Бумажный тест Meteora LP (без денег и ключей)\n\n"
            + meteora_ctl.short_deposit_hint()
            + "\n\nВыберите виртуальную сумму кнопкой ниже или напишите любую свою:\n"
            "например /mpaper 250"
        )
        rows = [
            [("$50", "met:p:50"), ("$100", "met:p:100"),
             ("$300", "met:p:300"), ("$1000", "met:p:1000")],
            [("« Meteora LP", "met:menu"), MENU_BTN],
        ]
        self.api.send(text, rows)

    def meteora_start_paper(self, raw_amount: str) -> None:
        try:
            amount = float(str(raw_amount).replace(",", ".").lstrip("$"))
        except ValueError:
            self.meteora_menu("Нужно число в долларах, например /mpaper 250")
            return
        n_pools, note = meteora_ctl.deposit_tier_info(amount)
        if n_pools == 0:
            self.meteora_menu(note)
            return
        ok, msg = meteora_ctl.start_paper(amount, reset=True)
        self.meteora_menu(f"{'✅' if ok else '✘'} {msg}\n{note}")

    def meteora_ask_live(self, profile: str = "conservative") -> None:
        _, keys_ok = club.meteora_keys_state(profile)
        key_name = "METEORA_RWA_PRIVATE_KEY" if profile == "rwa" else "METEORA_PRIVATE_KEY"
        if not keys_ok:
            self.api.send(
                f"✘ Ключи Solana ({key_name} и METEORA_RPC_URL) не заполнены.\n\n"
                "Ключи вводятся только на сервере: команда moneyclub → Настройки → Ключи → Solana / Meteora LP.",
                [[(f"« {profile}", f"met:w:{profile}"), MENU_BTN]],
            )
            return
        deps_ok, deps_msg = meteora_ctl.node_deps_ok()
        if not deps_ok:
            self.api.send(
                f"✘ {deps_msg}\nЗапустите на сервере: moneyclub → Старт → Meteora LP (LIVE).",
                [[(f"« {profile}", f"met:w:{profile}"), MENU_BTN]],
            )
            return
        self.api.send(f"Проверяю баланс кошелька ({meteora_ctl.profile_title(profile)}) и резерв SOL…")
        pf_ok, pf = meteora_ctl.run_preflight(profile)
        if not pf_ok:
            self.api.send(
                f"✘ Проверка не прошла: {pf.get('error', 'ошибка RPC')}",
                [[(f"« {profile}", f"met:w:{profile}"), MENU_BTN]],
            )
            return
        total_usd = float(pf.get("totalUsd") or 0)
        sol_bal = float(pf.get("solBalance") or 0)
        usdc_bal = float(pf.get("usdcBalance") or 0)
        reserve_ok = bool(pf.get("reserveOk"))
        target_pools = int(pf.get("targetPools") or 1)
        _, tier_note = meteora_ctl.deposit_tier_info(total_usd)
        text = (
            f"💰 Запустить РЕАЛЬНУЮ торговлю {meteora_ctl.profile_title(profile)}?\n\n"
            f"Кошелёк: {pf.get('wallet')}\n"
            f"Баланс: {sol_bal:.4f} SOL + ${usdc_bal:.2f} USDC (~${total_usd:,.2f})\n"
            f"Резерв SOL: {'✔ хватает' if reserve_ok else '✘ МАЛО (нужно >= 0.12 SOL)'}\n"
            f"Пулы: до {target_pools} · {tier_note}\n\n"
            f"Защита: безопасные бины (quoteCreatePosition), лимит 50% на пул, "
            f"несбрасываемый стоп-лосс, без свапов и без вывода средств."
        )
        if not reserve_ok or total_usd < 15:
            self.api.send(text + "\n\n⚠ Пополните кошелёк перед стартом.",
                          [[(f"« {profile}", f"met:w:{profile}"), MENU_BTN]])
            return
        self.api.send(text, [[("✅ Да, запустить LIVE", f"met:live!:{profile}"),
                              ("Отмена", f"met:w:{profile}")]])

    def meteora_start_live(self, profile: str = "conservative") -> None:
        ok, msg = meteora_ctl.start_live(profile)
        self.meteora_wallet_screen(profile, f"{'✅' if ok else '✘'} {msg}")

    def meteora_stop(self, profile: str = "conservative") -> None:
        ok, msg = meteora_ctl.stop_meteora(keep_autorun=False, profile=profile)
        self.meteora_wallet_screen(profile, f"{'⏸' if ok else '✘'} {msg}")

    def meteora_ask_close_all(self, profile: str = "conservative") -> None:
        import secrets
        if not hasattr(self, "_met_close_tokens"):
            self._met_close_tokens = {}
        tok = secrets.token_hex(6)
        self._met_close_tokens[tok] = (profile, time.time() + 60.0)
        self.api.send(
            f"🛑 Закрыть ВСЕ позиции ({meteora_ctl.profile_title(profile)}) и заблокировать входы?\n\n"
            "Бот выведет всю ликвидность, соберёт комиссии и вернёт возвратный залог "
            "(~0.058 SOL за позицию) обратно на кошелёк Solana.\n"
            "Подтверждение действует 60 секунд.",
            [[("✅ Да, закрыть всё", f"met:close!:{tok}"), ("Отмена", f"met:w:{profile}")]],
        )

    def meteora_close_all(self, token_or_profile: str = "conservative") -> None:
        tokens = getattr(self, "_met_close_tokens", {})
        if token_or_profile in tokens:
            profile, exp = tokens.pop(token_or_profile)
            if time.time() > exp:
                self.meteora_wallet_screen(profile, "⚠ Подтверждение устарело (>60 сек). Отменено.")
                return
        elif token_or_profile in meteora_ctl.PROFILES:
            profile = token_or_profile
        else:
            self.meteora_menu("⚠ Подтверждение устарело. Отменено.")
            return
        self.api.send(f"Закрываю позиции ({meteora_ctl.profile_title(profile)}) на Solana…")
        ok, msg = meteora_ctl.run_close_all(profile)
        self.meteora_wallet_screen(profile, f"{'✅' if ok else '✘'} {msg}")

    def meteora_report_screen(self) -> None:
        self.api.send("📄 Отчёт Meteora LP (Solana) за период:", [
            [(label.capitalize(), f"met:rep:{key}")
             for key, (_h, label) in REPORT_PERIODS.items()],
            [("📥 Скачать CSV", "met:csv")],
            [("« Meteora LP", "met:menu"), MENU_BTN],
        ])

    def meteora_report(self, key: str) -> None:
        if key not in REPORT_PERIODS:
            return
        hours, _label = REPORT_PERIODS[key]
        out = meteora_build_report(hours=float(hours))
        self.api.send(out, [
            [("Другой период", "met:report"), ("📥 Скачать CSV", "met:csv")],
            [("« Meteora LP", "met:menu"), MENU_BTN],
        ])

    def meteora_send_csv(self) -> None:
        out_path = os.path.join(club.LOG_DIR, "meteora_export.csv")
        ok, res = meteora_export_csv(out_path, hours=0.0)
        if not ok:
            self.meteora_menu(f"CSV пока не готов: {res}")
            return
        sent = self.api.send_document(out_path, caption="📊 Личная история Meteora LP (CSV)")
        if sent:
            self.meteora_menu("✅ CSV-файл отправлен в чат.")
        else:
            self.meteora_menu(f"⚠ Не удалось отправить файл в Telegram. Он сохранён на сервере: {out_path}")

    def meteora_help(self) -> None:
        text = (
            "❓ Памятка · Meteora DLMM LP (Solana)\n\n"
            "• Бот зарабатывает комиссии с обменов в 3 консервативных пулах: "
            "SOL-USDC, WBTC-SOL, JLP-SOL.\n"
            "• Бот НЕ умеет выводить/переводить деньги и НЕ делает обмены (свапы).\n"
            "• Для реальной торговли нужен отдельный кошелёк Phantom и запас ≥ 0.12 SOL "
            "на возвратный залог позиции (~0.058 SOL/пул) и газ.\n"
            "• Все живые позиции можно в любой момент видеть прямо в кошельке Phantom "
            "или на сайте app.meteora.ag (раздел Portfolio).\n"
            "• Любую сумму для бумажного теста можно задать командой /mpaper 250."
        )
        self.api.send(text, [[("« Meteora LP", "met:menu"), MENU_BTN]])

    # -- разбор
    def handle(self, kind: str, text: str) -> None:
        if kind == "text":
            parts = text.split()
            cmd = parts[0].split("@")[0].lower()
            args = parts[1:]
        else:
            cmd, args = text, []
        if cmd in ("/start", "/menu", "menu", "меню"):
            self.menu()
        elif cmd in ("/help", "help"):
            self.api.send(HELP, [[MENU_BTN]])
        elif cmd in ("/status", "status"):
            self.status("status")
        elif cmd in ("/pnl", "pnl"):
            self.status("pnl")
        elif cmd in ("/pause", "pause"):
            self.pause("/pause")
        elif cmd in ("/resume", "resume"):
            self.pause("/resume")
        elif cmd in ("/run", "run"):
            self.ask_run()
        elif cmd == "run!":
            self.run()
        elif cmd in ("/record", "record"):
            self.ask_record()
        elif cmd == "record!":
            self.run(record=True)
        elif cmd == "clearmark!":
            self.clear_marker()
        elif cmd in ("/stop", "stop"):
            self.ask_stop()
        elif cmd == "stop!":
            self.stop()
        elif cmd == "restart!":
            self.restart()
        elif cmd in ("/fix", "fix"):
            self.ask_fix()
        elif cmd == "fix!":
            self.fix()
        elif cmd in ("/mode", "mode"):
            self.mode_screen()
        elif cmd.startswith("ab:"):
            self.set_mode(cmd[3:])
        elif cmd.startswith("st:"):
            self.set_strategy(cmd[3:])
        elif cmd == "qh:toggle":
            self.toggle_quiet()
        elif cmd in ("/quiet", "quiet"):
            self.set_quiet(args)
        elif cmd in ("/pair", "pair"):
            if args:
                self.ask_pair(args[0].upper())
            else:
                self.pair_screen()
        elif cmd[:4] in ("goT:", "goR:"):
            self.go_pair(cmd[2], cmd[4:], switch=False)
        elif cmd[:4] in ("swT:", "swR:"):
            self.go_pair(cmd[2], cmd[4:], switch=True)
        elif cmd.startswith("pair:"):
            self.ask_pair(cmd[5:])
        elif cmd in ("/limits", "limits"):
            self.limits(args)
        elif cmd.startswith("lim:"):
            self.limits(cmd[4:].split(":"))
        elif cmd in ("/stoploss", "stoploss"):
            if args:
                self.set_stoploss(args[0])
            else:
                self.stoploss_screen()
        elif cmd.startswith("sl:"):
            self.set_stoploss(cmd[3:])
        elif cmd in ("/report", "report"):
            self.report_screen()
        elif cmd.startswith("rep:"):
            self.report(cmd[4:])
        elif cmd in ("/meteora", "met:menu"):
            self.meteora_menu()
        elif cmd.startswith("met:w:"):
            self.meteora_wallet_screen(cmd[6:])
        elif cmd.startswith("met:hodl:"):
            p = cmd[9:]
            self.api.send(
                meteora_ctl.build_hodl_report(p),
                [[("🔄 Обновить", f"met:hodl:{p}"), (f"« {p}", f"met:w:{p}")], [MENU_BTN]],
                html_text=True,
            )
        elif cmd == "met:apr":
            self.api.send(
                meteora_ctl.build_whitelist_apr_report(),
                [[("🔄 Обновить", "met:apr"), ("« Meteora LP", "met:menu")], [MENU_BTN]],
                html_text=True,
            )
        elif cmd.startswith("met:pause:"):
            p = cmd[10:]
            _ok, msg = meteora_ctl.set_pause_entries(True, profile=p)
            self.meteora_wallet_screen(p, msg)
        elif cmd.startswith("met:unpause:"):
            p = cmd[12:]
            _ok, msg = meteora_ctl.set_pause_entries(False, profile=p)
            self.meteora_wallet_screen(p, msg)
        elif cmd.startswith("met:rsl:"):
            p = cmd[8:]
            _ok, msg = meteora_ctl.reset_stoploss(p)
            self.meteora_wallet_screen(p, msg)
        elif cmd == "met:paper":
            self.meteora_paper_screen()
        elif cmd.startswith("met:p:"):
            self.meteora_start_paper(cmd[6:])
        elif cmd == "/mpaper":
            if args:
                self.meteora_start_paper(args[0])
            else:
                self.meteora_paper_screen()
        elif cmd == "met:ask_live" or cmd.startswith("met:ask_live:"):
            p = cmd.split(":", 2)[2] if cmd.count(":") >= 2 else "conservative"
            self.meteora_ask_live(p)
        elif cmd == "met:live!" or cmd.startswith("met:live!:"):
            p = cmd.split(":", 2)[2] if cmd.count(":") >= 2 else "conservative"
            self.meteora_start_live(p)
        elif cmd == "met:stop":
            self.meteora_stop("conservative")
        elif cmd == "met:ask_close" or cmd.startswith("met:ask_close:"):
            p = cmd.split(":", 2)[2] if cmd.count(":") >= 2 else "conservative"
            self.meteora_ask_close_all(p)
        elif cmd == "met:close!" or cmd.startswith("met:close!:"):
            tok = cmd.split(":", 2)[2] if cmd.count(":") >= 2 else "conservative"
            self.meteora_close_all(tok)
        elif cmd == "met:report":
            self.meteora_report_screen()
        elif cmd.startswith("met:rep:"):
            self.meteora_report(cmd[8:])
        elif cmd == "met:csv":
            self.meteora_send_csv()
        elif cmd == "met:help":
            self.meteora_help()
        elif cmd == "met:cfg" or cmd.startswith("met:cfg:"):
            p = cmd.split(":", 2)[2] if cmd.count(":") >= 2 else "conservative"
            self.meteora_config_screen(profile=p)
        elif cmd.startswith("met:tog:"):
            rest = cmd[8:]
            if ":" in rest:
                p, pair = rest.split(":", 1)
            else:
                p, pair = "conservative", rest
            _ok, msg = meteora_ctl.toggle_pool(pair, profile=p)
            self.meteora_config_screen(msg, profile=p)
        elif cmd.startswith("met:mode:"):
            rest = cmd[9:]
            if ":" in rest:
                p, m = rest.split(":", 1)
            else:
                p, m = "conservative", rest
            _ok, msg = meteora_ctl.set_allocation_mode(m, profile=p)
            self.meteora_config_screen(msg, profile=p)
        elif cmd.startswith("met:minf:"):
            rest = cmd[9:]
            if ":" in rest:
                p, val = rest.split(":", 1)
            else:
                p, val = "conservative", rest
            try:
                _ok, msg = meteora_ctl.set_min_fee_tvl(float(val), profile=p)
            except ValueError:
                msg = "Некорректное значение порога."
            self.meteora_config_screen(msg, profile=p)
        elif cmd.startswith("met:tvl:"):
            rest = cmd[8:]
            p, val = rest.split(":", 1)
            try:
                _ok, msg = meteora_ctl.set_min_tvl(int(val), profile=p)
            except ValueError:
                msg = "Некорректное значение TVL."
            self.meteora_config_screen(msg, profile=p)
        elif kind == "text":
            self.menu()                  # любое другое сообщение (в т.ч. «🌊 Меню») — меню


# ------------------------------------------------------------- запуск

def creds() -> Tuple[str, str]:
    env = club.read_env()
    return ((env.get("TELEGRAM_BOT_TOKEN") or "").strip(),
            (env.get("TELEGRAM_CHAT_ID") or "").strip())


def code_stamp():
    """Время изменения файлов слушателя: после обновления бота слушатель
    перезапускается сам."""
    out = []
    for f in ("tgcontrol.py", "club.py", os.path.join("meteora_lp", "controller.py")):
        try:
            out.append(os.path.getmtime(os.path.join(club.APP_DIR, f)))
        except OSError:
            out.append(0.0)
    return tuple(out)


def listen() -> int:
    """`moneyclub --telegram`: слушать чат, пока Telegram настроен."""
    import fcntl
    os.chdir(club.APP_DIR)
    os.makedirs(club.LOG_DIR, exist_ok=True)
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("уже работает другой слушатель")
        return 0
    token, chat = creds()
    if not token or not chat:
        log("Telegram не настроен — выхожу")
        return 0
    api = Api(token, chat)
    ctl = Control(api)
    try:
        api.set_commands()
        api.send_persistent_menu_button()
    except Exception as e:
        log(f"set commands: {e!r}")
    try:
        api.skip_backlog()
    except Exception as e:
        log(f"skip backlog: {e!r}")
    log("слушаю Telegram")
    code = code_stamp()
    while True:
        if creds() != (token, chat):
            log("ключи Telegram изменились — перезапуск")
            return 0
        if code_stamp() != code:
            # бота обновили: перезапускаю себя с новым кодом
            log("код обновлён — перезапуск слушателя")
            lock.close()
            os.execv(club.PY, [club.PY, "club.py", "--telegram"])
        try:
            ctl.tick()
        except Exception:
            log("tick: " + traceback.format_exc())
        try:
            updates = api.updates(25)
        except Exception as e:
            log(f"poll: {e!r}")
            time.sleep(5)
            continue
        for u in updates:
            p = parse(u, chat)
            if p is None:
                continue
            kind, text, cb, msg_id = p
            api.msg_id = msg_id          # кнопка — меняем её сообщение
            if cb:
                try:
                    api.answer(cb)
                except Exception:
                    pass
            log(f"команда: {text[:60]}")
            try:
                ctl.handle(kind, text)
            except Exception as e:
                log("ошибка: " + traceback.format_exc())
                try:
                    api.send(f"✘ Ошибка: {e}", [[MENU_BTN]])
                except Exception:
                    pass


TMUX_SESSION_TG = club.TMUX_SESSION + "-tg"
TG_LOG = os.path.join(club.LOG_DIR, "telegram.log")


def listener_running() -> bool:
    return club.tmux("has-session", "-t", "=" + TMUX_SESSION_TG,
                     capture_output=True).returncode == 0


def ensure_listener(restart: bool = False) -> bool:
    """Поднять слушатель в фоне, если Telegram настроен. True — работает."""
    token, chat = creds()
    if restart and listener_running():
        club.tmux("kill-session", "-t", "=" + TMUX_SESSION_TG, capture_output=True)
    if not token or not chat:
        return False
    if listener_running():
        return True
    os.makedirs(club.LOG_DIR, exist_ok=True)
    club.trim_log(TG_LOG)
    q = club.shlex.quote
    cmd = (f"cd {q(club.APP_DIR)} && exec {q(club.PY)} club.py --telegram "
           f">>{q(TG_LOG)} 2>&1")
    r = club.tmux("new-session", "-d", "-s", TMUX_SESSION_TG, "-x", "120",
                  "-y", "30", cmd, capture_output=True, text=True)
    return r.returncode == 0
