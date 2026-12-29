"""三策略互斥组合的合成分钟回归。运行 python scripts/test_abc_mutex.py。"""
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

if __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import abc_mutex as abc
import fusion_12_28 as fusion
import jingjian_12_29 as standalone
from test_fusion_12_28 import DAY, START, fixture, instrument, set_price


class RepairSignalTests(unittest.TestCase):
    def test_missing_minute_cannot_confirm_repair(self):
        p = np.array([1., 1., 1., .99, .99, np.nan, 1.])
        v = np.array([1., 1., 1., 2., 2., 2., 1.])
        self.assertIsNone(abc.repair_signal(1., 1., p, v))
        p[3:6] = [.98, np.nan, .981]
        self.assertIsNone(abc.repair_signal(.99, 1., p, v))

    def test_open_price_alignment_and_missing_input(self):
        with TemporaryDirectory() as directory:
            file = Path(directory) / "bars.npz"
            daily = Path(directory) / "open.csv"
            dates = ["2026-01-05", "2026-01-06"]
            np.savez(file, stock_open=[1., 2.])
            np.testing.assert_array_equal(abc.load_opens(dates, file, "stock", None), [1., 2.])
            with self.assertRaisesRegex(ValueError, "etf_open"):
                abc.load_opens(dates, file, "etf", None)
            daily.write_text("datetime,open\n2026-01-06 09:25,2\n2026-01-05,1\n", encoding="utf-8")
            np.testing.assert_array_equal(abc.load_opens(dates, file, "stock", daily), [1., 2.])
            daily.write_text("date,open\n2026-01-05,1\n2026-01-05,2\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "重复"):
                abc.load_opens(dates, file, "stock", daily)
        with self.assertRaisesRegex(ValueError, "开盘价"):
            abc.prepare_market(instrument(fixture(), []), np.full(DAY + 1, np.nan))

    def test_gap_range_and_reset_at_new_low(self):
        p, v = np.ones(240), np.ones(240)
        p[120:125] = [.97, .97, .969, .970, .970]
        for opening, expected in ((.99, (124, "B")), (.976, (124, "B")),
                                  (.975, None), (.9901, None)):
            with self.subTest(opening=opening):
                self.assertEqual(abc.repair_signal(opening, 1., p, v), expected)
        v[124] = 0
        self.assertIsNone(abc.repair_signal(.99, 1., p, v))

    def test_gap_last_signal_must_leave_one_fill_minute(self):
        p, v = np.ones(240), np.ones(240)
        p[237:] = .98
        self.assertIsNone(abc.repair_signal(.99, 1., p, v))
        p[236] = .98
        self.assertEqual(abc.repair_signal(.99, 1., p, v), (238, "B"))

    def test_dip_window_bounce_and_strict_volume_increase(self):
        p, v = np.ones(240), np.ones(240)
        p[17:22] = .99375  # 第 18 分钟首次达到 0.625% 跌幅
        p[22] = .99375 * 1.002
        self.assertIsNone(abc.repair_signal(1., 1., p, v))  # 相邻 3 分钟等量
        v[22] = 2.
        self.assertEqual(abc.repair_signal(1., 1., p, v), (22, "C"))
        self.assertIsNone(abc.repair_signal(1., 1.001, p, v))  # 小幅低开不属 C
        p[17] = 1.
        self.assertIsNone(abc.repair_signal(1., 1., p, v))  # 第 19 分钟才急跌
        p[17], p[22] = .99375, .99375 * 1.0019
        self.assertIsNone(abc.repair_signal(1., 1., p, v))

    def test_dip_does_not_restart_the_five_minute_clock(self):
        p, v = np.ones(240), np.ones(240)
        p[5:11] = .993
        p[9], p[11], v[11] = .990, .995, 2.
        self.assertIsNone(abc.repair_signal(1., 1., p, v))


class CombinationTests(unittest.TestCase):
    def test_stock_reverse_keeps_cost_and_auction_without_mutating_input(self):
        raw = fixture(side=-1)
        raw["asset_type"] = "sh_main"
        set_price(raw, 32, 1.02, 34)
        m = fusion.Market(fusion.MarketFeatureCache(**raw), np.ones_like(raw["amt"]), "sh_main")
        opens = np.ones(DAY + 1)
        prepared, _ = abc.prepare_market(m, opens)
        np.testing.assert_array_equal(prepared.valid[1][-3:], [False, False, True])
        row, = abc.backtest(m, opens)["trades"]
        self.assertEqual((row["source"], row["side"], row["exit_reason"]), ("A", "REV", "STOP"))
        self.assertAlmostEqual(row["net_ret"], 1 - 1.02 / .99 - .001)
        self.assertTrue(m.stock)
        self.assertTrue(m.valid[1][-3:].all())
        self.assertFalse(m.signals.any())

    def test_l100_reverse_open_and_standalone_are_separate(self):
        raw = fixture()
        set_price(raw, 24, .996, 30)
        m = instrument(raw, [(24, -1), (29, -1)])
        m.fc.p_ret5[DAY, [24, 29]] = -.004
        m.fc.proj_jump_yi5[DAY, [24, 29]] = -20
        opens = np.ones(DAY + 1)
        combined, repairs = abc.prepare_market(m, opens)
        self.assertFalse(repairs)
        self.assertEqual(combined.signals[START + 24], 0)
        self.assertEqual(standalone.prepare_market(m).signals[START + 24], -1)
        result = abc.backtest(m, opens)
        row, = result["trades"] + result["active"]
        self.assertEqual((row["source"], row["side"], row["entry_time"][-5:]),
                         ("A", "REV", "10:01"))
        self.assertEqual(abc.EXIT_RULES.trend_confirmations, 40)
        self.assertFalse(standalone.EXIT_RULES.enable_forward_stall)

    def test_gap_overrides_reverse_and_locks_shared_inventory(self):
        raw = fixture()
        set_price(raw, 27, .988, 31)
        set_price(raw, 31, .960, 33)
        set_price(raw, 50, .988)
        raw["adj_vwap"][DAY] = .99
        m = instrument(raw, [(29, -1), (50, -1)])
        m.fc.p_ret5[DAY, [29, 50]] = -.004
        m.fc.proj_jump_yi5[DAY, [29, 50]] = -20
        opens = np.ones(DAY + 1)
        opens[DAY] = .99
        combined, repairs = abc.prepare_market(m, opens)
        self.assertEqual(repairs, {START + 29: "B"})
        self.assertEqual((m.signals[START + 29], combined.signals[START + 29]), (-1, 1))
        self.assertEqual(combined.signals[START + 50], -1)
        result = abc.backtest(m, opens)
        row, = result["trades"]
        self.assertEqual((row["source"], row["side"], row["entry_index"], row["exit_index"]),
                         ("B", "FWD", START + 30, START + 32))
        self.assertEqual(row["exit_reason"], "STOP")
        self.assertFalse(result["active"])  # 同日卖出底仓后不能再开反 T

    def test_dip_is_filled_next_minute_and_left_open_at_sample_end(self):
        raw = fixture()
        set_price(raw, 5, .99)
        set_price(raw, 6, .993, 240)
        volume = np.ones_like(raw["amt"])
        volume[DAY, 6] = 2.
        out = abc.backtest(instrument(raw, [], volume), np.ones(DAY + 1))
        row, = out["active"]
        self.assertEqual((row["source"], row["entry_index"], row["exit_index"]),
                         ("C", START + 7, None))
        volume[DAY, 7] = 0.
        blocked = abc.backtest(instrument(raw, [], volume), np.ones(DAY + 1))
        self.assertFalse(blocked["active"] + blocked["trades"])

    def test_repair_d_locks_fifteen_confirmations(self):
        raw = fixture()
        set_price(raw, 0, .98, 18)
        set_price(raw, 18, .976, 40)
        raw["adj_vwap"][DAY, :18] = .98
        raw["adj_vwap"][DAY, 18:] = .981
        opens = np.ones(DAY + 1)
        opens[DAY] = .99
        row, = abc.backtest(instrument(raw, []), opens)["trades"]
        self.assertEqual((row["source"], row["exit_reason"], row["exit_index"]),
                         ("B", "VWAP", START + 33))

    def test_only_ordinary_forward_keeps_afternoon_stall(self):
        for gap, expected in ((False, ("A", "STALL", 121)), (True, ("B", "STOP", 122))):
            with self.subTest(gap=gap):
                raw = fixture()
                opens = np.ones(DAY + 1)
                if gap:
                    opens[DAY] = .99
                    set_price(raw, 113, .98, 120)
                else:
                    set_price(raw, 115, 1.006)
                set_price(raw, 120, 1.006)
                set_price(raw, 121, .95, 123)
                m = instrument(raw, [] if gap else [(115, 1)])
                m.fc.proj_jump_yi5[DAY, 115] = 20
                m.slope[START + 120] = -.01
                row, = abc.backtest(m, opens)["trades"]
                self.assertEqual((row["source"], row["exit_reason"], row["exit_index"] - START),
                                 expected)


if __name__ == "__main__":
    unittest.main()
