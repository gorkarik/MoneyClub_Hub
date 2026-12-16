"""Тесты встроенного консервативного модуля Meteora DLMM LP (Solana) для MoneyClub v3."""
from __future__ import annotations

import csv
import os
import tempfile
import unittest
from unittest import mock

from meteora_lp import controller as mc
from meteora_lp import paper_runner as pr
from tools import meteora_report as mr


class TestMeteoraController(unittest.TestCase):
    def test_deposit_tiers(self):
        self.assertEqual(mc.deposit_tier_info(10)[0], 0)
        self.assertEqual(mc.deposit_tier_info(50)[0], 1)
        self.assertEqual(mc.deposit_tier_info(150)[0], 2)
        self.assertEqual(mc.deposit_tier_info(1000)[0], 3)
        # Верхнего предела нет
        self.assertEqual(mc.deposit_tier_info(250000)[0], 3)

    def test_validate_solana_key(self):
        # Валидный Base58 ключ (88 символов)
        fake_b58 = "5" * 88
        v, err, _ = mc.validate_solana_key(fake_b58)
        self.assertIsNone(err)
        self.assertEqual(v, fake_b58)

        # Короткий / мусорный ключ отклоняется
        _, err2, _ = mc.validate_solana_key("short_key")
        self.assertIsNotNone(err2)

        # Валидный JSON-массив из 64 байт
        fake_json = "[" + ",".join(["1"] * 64) + "]"
        _, err3, _ = mc.validate_solana_key(fake_json)
        self.assertIsNone(err3)

    def test_validate_rpc_url(self):
        _, err, warn = mc.validate_rpc_url("https://mainnet.helius-rpc.com/?api-key=abc")
        self.assertIsNone(err)
        self.assertIsNone(warn)

        _, err_pub, warn_pub = mc.validate_rpc_url("https://api.mainnet-beta.solana.com")
        self.assertIsNone(err_pub)
        self.assertIsNotNone(warn_pub)

        _, err_bad, _ = mc.validate_rpc_url("wss://mainnet.helius-rpc.com/?api-key=abc")
        self.assertIsNotNone(err_bad)

    def test_pool_checkboxes_and_smart_rotation_settings(self):
        with tempfile.TemporaryDirectory() as tmp:
            sp = os.path.join(tmp, "meteora_settings.json")
            with mock.patch.object(mc, "LOG_DIR", tmp), \
                 mock.patch.object(mc, "METEORA_DATA_ROOT", tmp), \
                 mock.patch.object(mc, "SETTINGS_PATH", sp):
                cfg = mc.load_settings("conservative")
                self.assertEqual(len(cfg["enabled_pools"]), 4)
                self.assertEqual(cfg["allocation_mode"], "parallel")
                self.assertFalse(cfg["pause_entries"])

                # Выключаем 3 пула — должен остаться 1
                for p in ["cbBTC-USDC", "WBTC-SOL", "cbBTC-SOL"]:
                    ok, _ = mc.toggle_pool(p, "conservative")
                    self.assertTrue(ok)
                self.assertEqual(mc.load_settings("conservative")["enabled_pools"], ["SOL-USDC"])

                # Последний пул выключить нельзя
                ok_last, _ = mc.toggle_pool("SOL-USDC", "conservative")
                self.assertFalse(ok_last)
                self.assertEqual(mc.load_settings("conservative")["enabled_pools"], ["SOL-USDC"])

                # Включаем cbBTC-USDC обратно, переключаем режим, фильтры и паузу входов
                ok_on, _ = mc.toggle_pool("cbBTC-USDC", "conservative")
                self.assertTrue(ok_on)
                self.assertEqual(
                    mc.load_settings("conservative")["enabled_pools"], ["SOL-USDC", "cbBTC-USDC"]
                )
                ok_mode, _ = mc.set_allocation_mode("smart_rotation", "conservative")
                self.assertTrue(ok_mode)
                self.assertEqual(mc.load_settings("conservative")["allocation_mode"], "smart_rotation")
                ok_min, _ = mc.set_min_fee_tvl(0.40, "conservative")
                self.assertTrue(ok_min)
                self.assertAlmostEqual(mc.load_settings("conservative")["min_fee_tvl_24h_pct"], 0.40)
                ok_tvl, _ = mc.set_min_tvl(40_000, "conservative")
                self.assertTrue(ok_tvl)
                self.assertEqual(mc.load_settings("conservative")["min_tvl_usd"], 40_000)
                ok_pause, _ = mc.set_pause_entries(True, "conservative")
                self.assertTrue(ok_pause)
                self.assertTrue(mc.load_settings("conservative")["pause_entries"])

                # Проверяем профиль RWA (8 пулов)
                rwa_cfg = mc.load_settings("rwa")
                self.assertEqual(len(rwa_cfg["enabled_pools"]), 8)
                self.assertIn("ANT-USDC", rwa_cfg["enabled_pools"])
                self.assertIn("OPENAI-SOL", rwa_cfg["enabled_pools"])


class TestMeteoraPaperAndReport(unittest.TestCase):
    def test_paper_cycle_and_csv_export(self):
        fake_market = {
            pr.CONSERVATIVE_POOLS[0]["address"]: {
                "current_price": 100.0,
                "tvl": 5_000_000.0,
                "fees": {"24h": 50_000.0},
                "fee_tvl_ratio": {"24h": 1.0},
            },
            pr.CONSERVATIVE_POOLS[1]["address"]: {
                "current_price": 80000.0,
                "tvl": 1_200_000.0,
                "fees": {"24h": 2_000.0},
                "fee_tvl_ratio": {"24h": 0.17},
            },
            pr.CONSERVATIVE_POOLS[2]["address"]: {
                "current_price": 800.0,
                "tvl": 2_000_000.0,
                "fees": {"24h": 12_000.0},
                "fee_tvl_ratio": {"24h": 0.6},
            },
            pr.CONSERVATIVE_POOLS[3]["address"]: {
                "current_price": 800.0,
                "tvl": 1_500_000.0,
                "fees": {"24h": 12_000.0},
                "fee_tvl_ratio": {"24h": 0.6},
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            ev_csv = os.path.join(tmp, "meteora_events.csv")
            sn_csv = os.path.join(tmp, "meteora_snapshots.csv")
            st_json = os.path.join(tmp, "meteora_paper_state.json")
            out_csv = os.path.join(tmp, "export.csv")
            sp_json = os.path.join(tmp, "meteora_settings.json")

            with mock.patch.object(pr, "LOG_DIR", tmp), \
                 mock.patch.object(pr, "EVENTS_CSV", ev_csv), \
                 mock.patch.object(pr, "SNAPSHOTS_CSV", sn_csv), \
                 mock.patch.object(pr, "PAPER_STATE_PATH", st_json), \
                 mock.patch.object(mc, "SETTINGS_PATH", sp_json), \
                 mock.patch.object(mr, "EVENTS_CSV", ev_csv), \
                 mock.patch.object(mr, "SNAPSHOTS_CSV", sn_csv):
                state = pr.init_paper_state(500.0, fake_market)
                # При $500 в режиме parallel открывает до 3 лучших пулов
                self.assertGreaterEqual(len(state["positions"]), 2)
                self.assertAlmostEqual(state["totalUsd"], 500.0, places=2)

                # Имитируем 1 час работы при стабильной цене
                state2 = pr.step_paper(state, 3600.0, fake_market)
                self.assertGreater(state2["unclaimedUsd"], 0.0)
                self.assertTrue(os.path.exists(ev_csv))
                self.assertTrue(os.path.exists(sn_csv))

                report = mr.build_report(hours=24.0)
                self.assertIn("Отчёт Meteora DLMM LP", report)
                self.assertIn("Время в диапазоне", report)

                ok, path = mr.export_combined_csv(out_csv)
                self.assertTrue(ok)
                with open(path, newline="", encoding="utf-8") as fh:
                    rows = list(csv.DictReader(fh))
                self.assertGreaterEqual(len(rows), 4)


class TestSecurityInvariants(unittest.TestCase):
    def test_no_transfers_swaps_or_memes_in_meteora_code(self):
        root = mc.ROOT_DIR
        targets = []
        for dirpath, _dirs, files in os.walk(os.path.join(root, "meteora_lp")):
            if "node_modules" in dirpath:
                continue
            for fn in files:
                if fn.endswith((".ts", ".py", ".json")):
                    targets.append(os.path.join(dirpath, fn))
        targets.append(os.path.join(root, "tools", "meteora_report.py"))

        forbidden = [
            "SystemProgram.transfer",
            "createTransferInstruction",
            "transferChecked",
            "dlmm.swap",
            "jup.ag",
            "quote-api.jup",
            "api.jup.ag",
            "STONK",
            "CLAUDIA",
            "ETCHY",
            "BONK",
            "PUMP",
            "HYPE",
            "allowMemePools",
            "meme",
            "мем",
        ]
        for path in targets:
            with open(path, encoding="utf-8") as fh:
                content = fh.read()
            low = content.lower()
            for word in forbidden:
                self.assertNotIn(
                    word.lower(), low,
                    f"Нарушение инварианта безопасности: '{word}' найдено в {path}",
                )


if __name__ == "__main__":
    unittest.main()
