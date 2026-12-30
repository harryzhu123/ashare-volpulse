"""用仓库内的合成行情检验策略，不需要本地历史行情。"""
import unittest

import numpy as np

import backtest as bt
from test_fusion_12_28 import DAY, START, fixture, instrument, set_price


class VersionTests(unittest.TestCase):
    def test_v4_inherits_p15_exits_only_for_ordinary(self):
        rules = bt.exit_rules(bt.STRATEGIES["V4"])
        self.assertEqual(set(rules), {"A", "B"})
        a, b = rules["A"], rules["B"]
        self.assertEqual((a.stop, a.vwap_buffer, a.grace, a.confirmations, a.trend_confirmations),
                         (.0175, .003, 30, 5, 40))
        self.assertTrue(np.isinf(a.trail_activation) and np.isinf(a.reverse_drop))
        self.assertEqual((b.stop, b.trail_activation, b.trend_confirmations), (.02, .005, 5))

    def test_v4_weak_expansion_and_small_positive_distance(self):
        m = instrument(fixture(side=1), [])
        fc = m.fc
        fc.adj_vwap[DAY, 30] = 1.0059
        fc.etf_roll5[DAY, 25] = .65
        fc.etf_roll5[DAY, 30] = .95
        def candidate():
            return bt.ordinary_signals(m, bt.STRATEGIES["V4"])[START + 30]
        self.assertEqual(candidate(), 1)
        fc.etf_roll5[DAY, 30] = .89
        self.assertEqual(candidate(), 0)
        fc.etf_roll5[DAY, 30] = .95
        fc.adj_vwap[DAY, 30] = fc.adj_price[DAY, 30]
        self.assertEqual(candidate(), 0)

    def test_v4_drops_c_and_retains_b(self):
        m = instrument(fixture(), [])
        params = bt.STRATEGIES["V4"]
        trades, active = bt.replay(m, {START + 5: "C", START + 10: "B"}, params, DAY + 1)
        row, = trades + active
        self.assertEqual((row["source"], row["entry_index"]), ("B", START + 11))

    def test_v4_etf10_limit(self):
        m = instrument(fixture(), [])
        m.fc.tdx_prev_close[DAY] = 1.005
        m.fc.raw_price[DAY, :3] = [1.106, .905, 1.]
        bt.etf10_limits(m)
        self.assertEqual(m.valid[1][START:START + 3].tolist(), [False, True, True])
        self.assertEqual(m.valid[-1][START:START + 3].tolist(), [True, False, True])

    def test_frozen_versions_and_repair_rules(self):
        for name, candidate, stop, confirmations in [
            ("V3", 24074, .0175, 5),
            ("V3-BULL", 2981, .015, 4),
            ("V3-Bear", 28791, .015, 6),
        ]:
            with self.subTest(version=name):
                params = bt.STRATEGIES[name]
                self.assertEqual(params["id"], candidate)
                rules = bt.exit_rules(params)
                self.assertEqual(rules["A"].stop, stop)
                self.assertEqual(rules["A"].confirmations, confirmations)
                self.assertEqual(rules["B"].trend_confirmations, 5)
                self.assertEqual(rules["C"].trend_confirmations, 15)
                self.assertFalse(rules["B"].enable_forward_stall)
                self.assertFalse(rules["C"].enable_forward_stall)

    def test_retests_persist_overnight(self):
        m = instrument(fixture(days=2), [])
        for side, source, expected in [(1, "A", [60]), (-1, "A", []),
                                       (1, "B", [45]), (1, "C", [45])]:
            i = START + 31
            pos = bt.engine.Position(side, i, .3, m.p[i], i, i)
            for day in [DAY, DAY + 1]:
                bt.reset_position(pos, m, day, source)
                self.assertEqual([x.wait for x in pos.probes], expected)

    def test_reverse_stop_and_next_minute(self):
        raw = fixture(side=-1)
        set_price(raw, 32, 1.02, 34)
        m, sources = bt.abc.prepare_market(instrument(raw, []), np.ones(DAY + 1))
        for params in bt.STRATEGIES.values():
            trades, active = bt.replay(m, sources, params, DAY + 1)
            row, = trades
            self.assertFalse(active)
            self.assertEqual((row["source"], row["side"], row["exit_reason"]), ("A", "REV", "STOP"))
            self.assertEqual((row["entry_index"], row["exit_index"]), (START + 31, START + 33))
            self.assertAlmostEqual(row["net_ret"], 1 - 1.02 / .99 - .0004)

    def test_repair_has_priority_and_consumes_available_shares(self):
        raw = fixture(side=-1)
        set_price(raw, 32, .95, 34)
        m = instrument(raw, [])
        params = bt.STRATEGIES["V3"]
        self.assertEqual(bt.ordinary_signals(m, params)[START + 30], -1)
        trades, active = bt.replay(m, {START + 30: "B", START + 75: "B"}, params, DAY + 1)
        row, = trades
        self.assertEqual((row["source"], row["side"]), ("B", "FWD"))
        self.assertFalse(active)

    def test_active_excluded_from_realized_stats(self):
        raw = fixture()
        set_price(raw, 5, .99)
        set_price(raw, 6, .993, 240)
        volume = np.ones_like(raw["amt"])
        volume[DAY, 6] = 2.
        m, sources = bt.abc.prepare_market(instrument(raw, [], volume), np.ones(DAY + 1))
        trades, active = bt.replay(m, sources, bt.STRATEGIES["V3-Bear"], DAY + 1)
        row, = active
        self.assertEqual((row["source"], row["entry_index"]), ("C", START + 7))
        stats = bt.summarize(trades, active, False)
        self.assertEqual((stats["n"], stats["open"], stats["sum"]), (0, 1, 0))
        self.assertIsNone(stats["mean"])
        self.assertNotIn("score_bull", stats)
        self.assertAlmostEqual(bt.minute_drawdown(m, trades, active, DAY + 1), -.04)

    def test_phase_boundaries_and_overlapping_last_year(self):
        rows = [dict(exit_time=d + " 10:00", net_ret=r / 100) for d, r in [
            ("2024-09-23", 1), ("2024-09-24", 2), ("2025-12-26", -3),
            ("2025-12-29", 4), ("2026-06-30", 5), ("2026-07-01", 6),
        ]]
        s = bt.summarize(rows, [], True)
        self.assertAlmostEqual(s["sum"], 15)
        self.assertAlmostEqual(s["last"], 15)
        self.assertAlmostEqual(s["score_bull"], .3 * 8 + .2 * 15 + .5 * 15)
        self.assertAlmostEqual(s["score_bear"], .3 * 7 + .2 * 15 + .5 * 15)
        self.assertAlmostEqual(s["dd"], -3 / 1.03)
        with self.assertRaises(ValueError):
            bt.study_bounds(["2024-09-23", "2024-09-24"])


if __name__ == "__main__":
    unittest.main()
