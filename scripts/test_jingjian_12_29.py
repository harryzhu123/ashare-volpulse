"""精简12.29 的合成分钟行情回归。运行 python scripts/test_jingjian_12_29.py。"""
import sys
import unittest
from pathlib import Path

import numpy as np

if __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import fusion_12_28 as fusion
import jingjian_12_29 as strategy
from etf_dual_t_mutex import _inject_fwd_raw, _inject_rev_raw
from test_fusion_12_28 import DAY, START, fixture, instrument, set_price


class EntryTests(unittest.TestCase):
    def test_sessions_and_thresholds(self):
        for side, inject, lo, hi, move, jump in (
            (1, _inject_fwd_raw, 24, 209, .005, 10),
            (-1, _inject_rev_raw, 24, 179, .0015, 10),
        ):
            for bar in (lo - 1, lo, hi, hi + 1):
                with self.subTest(side=side, bar=bar):
                    raw = fixture()
                    inject(raw, DAY, bar)
                    raw["amt"][DAY, :bar - 15] = 1.e7
                    m = fusion.Market(fusion.MarketFeatureCache(**raw), np.ones_like(raw["amt"]), "cyb_etf")
                    t = START + bar
                    expected = side if lo <= bar <= hi else 0
                    self.assertEqual(strategy.prepare_market(m).signals[t], expected)
                    if not expected:
                        continue
                    for momentum, market, result in ((move, jump, side), (move - .0001, jump, 0),
                                                     (move, jump - .1, 0)):
                        m.fc.p_ret5[DAY, bar] = side * momentum
                        m.fc.proj_jump_yi5[DAY, bar] = side * market
                        self.assertEqual(strategy.prepare_market(m).signals[t], result)
                    self.assertEqual(m.signals[t], side)

    def test_reverse_before_ten_does_not_require_candidate_b(self):
        raw = fixture()
        _inject_rev_raw(raw, DAY, 24)
        # 中证1000强于上证50。只要通过 L100 原有条件，反 T 仍能在十点前开仓。
        raw["csi1000_price"][DAY, 24] = 100.6
        m = fusion.Market(fusion.MarketFeatureCache(**raw), np.ones_like(raw["amt"]), "cyb_etf")
        self.assertGreater(m.fc.spread[DAY, 24], 0)
        self.assertEqual(strategy.prepare_market(m).signals[START + 24], -1)
        result = strategy.backtest(m)
        row = (result["trades"] + result["active"])[0]
        self.assertEqual((row["side"], row["entry_signal"][-5:], row["entry_time"][-5:]),
                         ("REV", "09:55", "09:56"))

    def test_vwap_distance_and_mutex(self):
        raw = fixture()
        # 在原始买卖候选上单独控制均价偏离和市场动量。
        bars = [30, 45, 60, 75, 90, 105]
        for k, price in zip(bars, [1.0009, 1.0076, 1.006, .9986, .998, .994]):
            set_price(raw, k, price)
        set_price(raw, 95, .984, 97)
        m = instrument(raw, list(zip(bars, [1, 1, 1, -1, -1, -1])))
        for k in bars:
            m.ratio[START + k - 5] = .8
            m.ratio[START + k] = 1.6
            m.fc.proj_jump_yi5[DAY, k] = m.signals[START + k] * 30
            # 固定动量，避免 0.14% 乖离的反例被动量门槛提前排除。
            m.fc.p_ret5[DAY, k] = m.signals[START + k] * .006
        out = strategy.prepare_market(m)
        np.testing.assert_array_equal(out.signals[START + np.array(bars)], [0, 0, 1, 0, -1, -1])
        result = strategy.backtest(m)
        # 90 时正 T 仍持有，105 时当日买入份额冻结，两次反 T 都不能开。
        self.assertEqual(result["summary"]["mode"], "mutex")
        self.assertEqual(result["summary"]["strategy"], "精简12.29")
        self.assertEqual(result["summary"]["parameter_id"], "L100-0955")
        self.assertFalse(result["active"])
        row, = result["trades"]
        self.assertEqual((row["side"], row["exit_index"]), ("FWD", START + 96))
        self.assertAlmostEqual(result["summary"]["sum_net_pct"], -1.64)

    def test_auction_does_not_change_original_market(self):
        raw = fixture(days=2)
        raw["dates"][-2:] = ["2026-07-03", "2026-07-06"]
        m = instrument(raw, [])
        out = strategy.prepare_market(m)
        for side in (-1, 1):
            self.assertTrue(m.valid[side][-4:].all())
            self.assertTrue(out.valid[side][START + 236:START + 240].all())
            np.testing.assert_array_equal(out.valid[side][-4:], [True, False, False, True])


class ExitTests(unittest.TestCase):
    def check_exit(self, raw, expected, side=1, signal=30, reason="VWAP", volume=None):
        m = instrument(raw, [(signal, side)], volume)
        row, = fusion.backtest(m, mode="mutex", rules=strategy.EXIT_RULES)["trades"]
        self.assertEqual((row["exit_reason"], row["exit_index"]), (reason, START + expected))

    def test_d_is_decided_at_first_eligible_bar_and_counts_prior_minutes(self):
        for side in (1, -1):
            raw = fixture()
            set_price(raw, 32, 1 - side * .004, 120)
            self.check_exit(raw, 62, side)  # 31 成交，保护 30 分钟，均价持平。
            raw["adj_vwap"][DAY, 61] = 1 + side * .001
            self.check_exit(raw, 72, side)  # 第 40 根是 71，门槛不因均价回平而改变。
            set_price(raw, 63, 1 - side * .0025)
            self.check_exit(raw, 104, side)  # 回到缓冲带，64 起重计 40 根。
            set_price(raw, 64, 1 - side * .016)
            self.check_exit(raw, 65, side, reason="STOP")

    def test_d_persists_overnight_but_counter_restarts(self):
        raw = fixture(days=2)
        set_price(raw, 201, .996, 300)
        raw["adj_vwap"][DAY, 230] = 1.001
        self.check_exit(raw, 280, signal=199)
        raw = fixture(days=2)
        set_price(raw, 240, .996, 300)
        raw["adj_vwap"][DAY + 1] = 1.001
        self.check_exit(raw, 251, signal=209)  # 次日首次达标不能新获 D。

    def test_disable_forward_stall_only_and_keep_other_exits(self):
        raw = fixture()
        set_price(raw, 121, .98, 124)
        m = instrument(raw, [(115, 1)])
        m.slope[START + 120] = -.01
        prior, = fusion.backtest(m, mode="mutex")["trades"]
        self.assertEqual(prior["exit_reason"], "STALL")
        updated, = fusion.backtest(m, mode="mutex", rules=strategy.EXIT_RULES)["trades"]
        self.assertEqual((updated["exit_reason"], updated["exit_index"]), ("STOP", START + 122))

        m = instrument(fixture(), [(115, -1)])
        m.slope[START + 120] = .01
        m.fc.spread[DAY, 120] = .6
        rev, = fusion.backtest(m, mode="mutex", rules=strategy.EXIT_RULES)["trades"]
        self.assertEqual((rev["exit_reason"], rev["exit_index"]), ("RECOVERY", START + 121))

    def test_volume_peak_still_activates_at_half_percent(self):
        raw = fixture()
        set_price(raw, 50, 1.005)
        volume = np.ones_like(raw["amt"])
        volume[DAY, 36:51] = .5
        self.check_exit(raw, 54, reason="VOLUME_PEAK", volume=volume)

    def test_trailing_and_rebound(self):
        raw = fixture()
        set_price(raw, 32, 1.03)
        set_price(raw, 33, 1.010, 62)
        set_price(raw, 62, 1.004)
        self.check_exit(raw, 63, reason="TRAIL")
        raw = fixture()
        set_price(raw, 32, .964)
        set_price(raw, 33, .968)  # 已反弹超过 0.40%，仍须等到 0.80%。
        set_price(raw, 34, .964 * 1.008)
        self.check_exit(raw, 35, side=-1, reason="REBOUND")


if __name__ == "__main__":
    unittest.main()
