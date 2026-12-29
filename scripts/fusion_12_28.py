"""fusion-12.28 分钟回放。ETF 正 T #4249 与反 T #258665，个股仅正 T #4249。

示例（Python 3.10+、NumPy）：
    python scripts/fusion_12_28.py --npz 588000.npz --force-final --export-csv trades.csv
    python scripts/fusion_12_28.py --npz stock.npz --asset-key stock --asset-type sh_main
标准 NPZ 在旧脚本字段之外还需要 <asset-key>_vol（每分钟实际成交份额）。
不传 --force-final 时保留样本结束时的未平仓。回测收益不含底仓市值变化。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

# 旧版两个策略脚本采用同目录导入，同时支持直接执行和 python -m。
if __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from etf_dual_t_mutex import (
    EtfDualTMutexConfig, ReverseFeatureExtension, compute_reverse_sell_matrix,
    load_dual_cache_from_npz,
)
from fusion_high_avg_ref import (
    MarketFeatureCache, compute_entry_matrix, export_trades_csv, get_cost_for_date,
)

BARS = 240
WEIGHT = 0.30
EPS = 1e-10
ASSET_TYPES = ("cyb_etf", "sh_main", "cyb_stock")


def timestamp(dates: list[str], t: int | None) -> str | None:
    if t is None:
        return None
    d, k = divmod(t, BARS)
    hour, minute = divmod(571 + k + (90 if k >= 120 else 0), 60)
    return f"{dates[d]} {hour:02d}:{minute:02d}"


@dataclass
class Retest:
    """分别跟踪一次二冲或二探，启动和到期两根都计入均值。"""
    side: int
    wait: int
    reference: float
    other: float
    armed: bool = False
    start: int | None = None
    extreme: float = 0.0
    total: float = 0.0
    count: int = 0

    def update(self, t: int, price: float, vwap: float, ratio: float) -> bool:
        s = self.side
        if self.start is None:
            if s * (price - self.reference) >= 0:
                self.reference = self.other = price
                self.armed = False
                return False
            if s * (price - self.other) < 0:
                self.other = price
            # 反 T 的反弹幅度看当前价，不能借用上轮探底结束时遗留的峰值。
            point = self.other if s > 0 else price
            if s * (self.reference - point) / self.reference >= 0.005:
                self.armed = True
            near = s * (price - self.reference * (1 - s * 0.002)) >= 0
            turn = s * (price - self.other) / self.other >= 0.003 and s * (price - vwap) >= 0
            if self.armed and (near or turn):
                self.start, self.extreme = t, price
                self.total = ratio if math.isfinite(ratio) else 1.0
                self.count = 1
            return False

        if s * (price - self.extreme) > 0:
            self.extreme = price
        if math.isfinite(ratio):
            self.total += ratio
            self.count += 1
        if t - self.start < self.wait:
            return False
        held = s * (self.extreme - self.reference * (1 + s * 0.001)) <= 0
        if held and self.total / self.count <= 1:
            return True
        if s * (self.extreme - self.reference) > 0:
            self.reference = self.extreme
        self.start, self.armed, self.other = None, False, price
        return False


class Market:
    def __init__(self, fc: MarketFeatureCache, volume: np.ndarray, asset_type: str):
        if asset_type not in ASSET_TYPES:
            raise ValueError(f"不支持的标的类型 {asset_type}")
        if volume.shape != fc.adj_price.shape or not 0 <= fc.eval_start_idx < fc.n_days:
            raise ValueError("成交份额应与价格矩阵同形，评估起点应落在样本内")
        self.fc = fc
        self.stock = asset_type != "cyb_etf"
        settings = EtfDualTMutexConfig(
            use_prox3=self.stock, cost_mode="stock_real_hist" if self.stock else "fixed",
        )
        self.cfg = settings.to_fwd_config()
        self.p, self.vw = fc.adj_price.ravel(), fc.adj_vwap.ravel()
        self.vol = volume.ravel()
        self.am_high = fc.am_high_119.ravel()
        self.ratio, self.slope = fc.etf_roll5.ravel(), fc.mkt_cum_slope_5d.ravel()
        self.signals = compute_entry_matrix(fc, self.cfg).astype(np.int8)
        if not self.stock:
            ext = ReverseFeatureExtension(fc)
            self.am_low = ext.am_low_119.ravel()
            reverse = compute_reverse_sell_matrix(fc, ext, settings)
            assert not np.any(reverse & (self.signals > 0))
            self.signals[reverse] = -1
        self.signals = self.signals.ravel()
        # 判涨跌停用未复权价，信号和跨日价差沿用旧引擎的同口径复权价。
        raw = fc.raw_price
        live = (fc.tradable[:, None] & np.isfinite(volume) & (volume > 0)
                & np.isfinite(raw) & (raw > 0) & np.isfinite(fc.adj_price) & (fc.adj_price > 0))
        self.valid = {
            1: (live & (raw < fc.limit_up[:, None] - 1e-6)).ravel(),
            -1: (live & (raw > fc.limit_dn[:, None] + 1e-6)).ravel(),
        }


@dataclass(frozen=True)
class ExitRules:
    """单笔退出参数，默认保持 fusion-12.28。价格幅度用小数，时长用交易分钟。"""
    vwap_buffer: float = 0.002
    grace: int = 15
    confirmations: int = 5
    trend_confirmations: int | None = None
    stop: float = 0.02
    trail_activation: float = 0.005
    trail_wait: int = 15
    trail_drawdown: float = 0.015
    reverse_drop: float = 0.035
    reverse_bounce: float = 0.004
    enable_forward_stall: bool = True


@dataclass
class Position:
    side: int
    entry: int
    allocation: float
    peak: float
    recent_peak: int
    strict_peak: int
    shrinking: bool = False
    retrace_count: int = 0
    seen: bool = False
    confirmations: int = 0
    probes: list[Retest] = field(default_factory=list)
    # 缩量委托当日 14:56 失效，其他退出信号必须能独立顺延。
    pending: tuple[int, str] | None = None
    volume_signal: int | None = None
    rules: ExitRules = ExitRules()
    # 只有连续越界计数逐日清零，首次选定的确认门槛保持到这笔交易结束。
    vwap_threshold: int | None = None

    def reset_day(self, m: Market, day: int) -> None:
        s, a = self.side, self.entry
        first = day == a // BARS
        start = day * BARS
        prices = m.p[start:a + 1] if first else m.p[a - 1:start]
        prices = prices[np.isfinite(prices) & (prices > 0)]
        ref = max(prices) if s > 0 else min(prices)
        seed = m.p[a] if first else (math.inf if s > 0 else 0.0)
        self.probes = [Retest(s, w, ref, seed) for w in ((60, 45) if s > 0 else (60,))]
        self.seen = first and s * (m.p[a - 1] - m.vw[a - 1]) >= 0
        self.confirmations = 0

    def signal(self, m: Market, t: int, force_final: bool) -> str | None:
        s, a = self.side, self.entry
        day, bar = divmod(t, BARS)
        first = day == a // BARS
        p, vw, entry = m.p[t], m.vw[t], m.p[a]
        force = bar >= 234 and (not first or force_final and day == m.fc.n_days - 1)
        if not math.isfinite(p) or p <= 0:
            self.confirmations = self.retrace_count = 0
            return "FORCE" if force else None
        self.seen = self.seen or s * (p - vw) >= 0
        rules = self.rules
        beyond = s * (p - vw * (1 - s * rules.vwap_buffer)) < 0
        self.confirmations = self.confirmations + 1 if beyond else 0
        if s * (p / entry - 1) <= -rules.stop:
            return "STOP"
        grace = self.seen and t - a >= rules.grace if first else bar >= 10
        if self.confirmations >= rules.confirmations and grace:
            if self.vwap_threshold is None:
                self.vwap_threshold = rules.confirmations
                if first and rules.trend_confirmations is not None:
                    start_vw = m.vw[a]
                    if start_vw > 0 and s * (vw - start_vw) / start_vw > EPS:
                        self.vwap_threshold = rules.trend_confirmations
            if self.confirmations >= self.vwap_threshold:
                return "VWAP"
        for probe in self.probes:
            if probe.update(t, p, vw, m.ratio[t]):
                return f"RETEST_{probe.wait}"
        if bar >= 120:
            if s > 0 and rules.enable_forward_stall and p >= m.am_high[t] * 0.999 and m.slope[t] <= -0.01:
                return "STALL"
            if s < 0 and p <= m.am_low[t] * 1.001 and m.slope[t] >= 0.01:
                return "RECOVERY"
        if force:
            return "FORCE"
        if s < 0:
            self.peak = min(self.peak, p)
            if (self.peak <= entry * (1 - rules.reverse_drop) + EPS
                    and p >= self.peak * (1 + rules.reverse_bounce) - EPS):
                return "REBOUND"
            return None

        # 平高重置移动止盈等待时间，但只有严格新高刷新缩量条件。
        if p > self.peak + EPS:
            self.strict_peak, self.retrace_count = t, 0
            self.shrinking = False
            if first and bar >= 29 and p >= entry * 1.005 - EPS:
                prior = m.vol[t - 29:t - 14].sum()
                self.shrinking = prior > 0 and m.vol[t - 14:t + 1].sum() <= prior * 0.75 + EPS
        if p >= self.peak:
            self.peak, self.recent_peak = p, t
        if (self.peak >= entry * (1 + rules.trail_activation) - EPS
                and t - self.recent_peak >= rules.trail_wait
                and p <= self.peak * (1 - rules.trail_drawdown) + EPS):
            return "TRAIL"
        if first and self.shrinking and t - self.strict_peak <= 30 and bar < 235:
            self.retrace_count = self.retrace_count + 1 if p <= self.peak * 0.999 + EPS else 0
            if self.retrace_count >= 3 and self.volume_signal is None:
                self.volume_signal = t
        return None

    def due(self, t: int) -> tuple[int, str] | None:
        if self.volume_signal is not None and t <= self.entry // BARS * BARS + 235:
            return self.volume_signal, "VOLUME_PEAK"
        return self.pending


@dataclass
class Book:
    available: int = 1
    frozen: int = 0
    opened: set[int] = field(default_factory=set)
    order: tuple[int, float] | None = None
    position: Position | None = None

    def fill(self, side: int) -> None:
        if side > 0:
            self.frozen += 1
        else:
            assert self.available >= 1
            self.available -= 1


def trade_row(m: Market, pos: Position, signal: tuple[int, str] | None, fill: int | None) -> dict[str, Any]:
    a = pos.entry
    dates = m.fc.dates
    cost = get_cost_for_date(m.cfg, dates[fill // BARS]) if fill is not None else None
    net = None if fill is None else float(pos.side * (m.p[fill] / m.p[a] - 1) - cost)
    return {
        "side": "FWD" if pos.side > 0 else "REV",
        "entry_index": a, "entry_signal": timestamp(dates, a - 1),
        "entry_time": timestamp(dates, a), "entry_price": float(m.p[a]),
        "exit_index": fill, "exit_signal": timestamp(dates, signal[0]) if signal else None,
        "exit_time": timestamp(dates, fill),
        "exit_price": float(m.p[fill]) if fill is not None else None,
        "exit_reason": signal[1] if signal else None,
        "cost": cost, "net_ret": net, "allocation": pos.allocation,
        "pnl": pos.allocation * net if net is not None else None,
    }


def backtest(m: Market, *, mode: str = "independent", force_final: bool = False,
             rules: ExitRules = ExitRules(),
             rules_by_signal: dict[int, ExitRules] | None = None) -> dict[str, Any]:
    """按分钟先交收、再成交、最后判断信号。两个方向共用已实现净值，不共用冻结份额。"""
    if mode not in ("independent", "mutex"):
        raise ValueError(f"不支持的回放方式 {mode}")
    fc = m.fc
    books = [Book(), Book()] if mode == "independent" and not m.stock else [Book()]
    trades = []
    nav = high = 1.0
    drawdown = 0.0
    for day in range(fc.eval_start_idx, fc.n_days):
        for book in books:
            book.available += book.frozen
            book.frozen = 0
            book.opened.clear()
            if book.position and fc.tradable[day]:
                book.position.reset_day(m, day)
        if not fc.tradable[day]:
            continue

        for t in range(day * BARS, (day + 1) * BARS):
            for book in books:
                if book.order:
                    side, amount = book.order
                    book.order = None  # 开仓只尝试下一分钟，失败不消耗名额。
                    if m.valid[side][t]:
                        book.fill(side)
                        book.opened.add(side)
                        # 开仓只尝试下一分钟。按信号分钟绑定本笔规则，跨日不变。
                        selected = rules_by_signal.get(t - 1, rules) if rules_by_signal else rules
                        book.position = Position(side, t, amount, m.p[t], t, t, rules=selected)
                        book.position.reset_day(m, day)
                        assert book.available + book.frozen == 1 + side
                    continue
                pos = book.position
                if pos is None:
                    continue
                due = pos.due(t)
                if due and m.valid[-pos.side][t]:
                    book.fill(-pos.side)
                    assert book.available + book.frozen == 1
                    trade = trade_row(m, pos, due, t)
                    nav += trade["pnl"]
                    trades.append(trade)
                    book.position = None
                elif pos.pending is None:
                    reason = pos.signal(m, t, force_final)
                    if reason is not None:
                        pos.pending = (t, reason)
            # 同分钟若两笔均平仓，回撤与新开仓按合并后的净值计算。
            high = max(nav, high)
            drawdown = min(drawdown, nav / high - 1)
            side = int(m.signals[t])
            if side:
                book = books[0] if side > 0 else books[-1]
                if book.position is None and book.available and side not in book.opened:
                    book.order = (side, nav * WEIGHT)

    end = fc.n_days * BARS - 1
    active = [trade_row(m, b.position, b.position.due(end), None) for b in books if b.position]
    returns = [row["net_ret"] for row in trades]
    n = len(trades)
    fwd = sum(row["side"] == "FWD" for row in trades)
    summary = {
        "mode": "stock_forward" if m.stock else mode, "force_final": force_final,
        "asset_start": fc.dates[fc.eval_start_idx], "asset_end": fc.dates[-1],
        "n_trades": n, "n_fwd": fwd, "n_rev": n - fwd, "unclosed": len(active),
        "weight": WEIGHT, "mean_net_pct": sum(returns) * 100 / n if n else None,
        "win_pct": sum(x > 0 for x in returns) * 100 / n if n else None,
        "realized_return_pct": (nav - 1) * 100, "realized_drawdown_pct": drawdown * 100,
    }
    return {"summary": summary, "trades": trades, "active": active}


def load_market(path: Path, asset_key: str = "etf", asset_type: str = "cyb_etf") -> Market:
    with np.load(path, allow_pickle=False) as data:
        key = f"{asset_key}_vol"
        if key not in data:
            raise ValueError(f"NPZ 缺少 {key}，缩量新高和成交验证需要真实分钟成交份额")
        volume = np.asarray(data[key], dtype=float)
    fc = load_dual_cache_from_npz(path, asset_key, asset_type)
    return Market(fc, volume, asset_type)


def main() -> None:
    parser = argparse.ArgumentParser(description="fusion-12.28 离线分钟回放")
    parser.add_argument("--npz", type=Path, required=True, help="带分钟成交份额的标准 NPZ 行情")
    parser.add_argument("--asset-key", default="etf", help="标的字段前缀，默认 etf")
    parser.add_argument("--asset-type", choices=ASSET_TYPES, default="cyb_etf",
                        help="ETF 默认双向，沪市主板与创业板个股只做正 T")
    parser.add_argument("--mode", choices=("independent", "mutex"), default="independent",
                        help="ETF 分方向独立或共用一份底仓，均使用 #4249 和 #258665")
    parser.add_argument("--force-final", action="store_true", help="样本末日 14:55 额外发出平仓信号")
    parser.add_argument("--export-csv", type=Path, help="输出成交明细，未平仓记录的退出字段留空")
    parser.add_argument("--json", action="store_true", help="JSON 输出摘要与未平仓记录")
    args = parser.parse_args()
    try:
        market = load_market(args.npz, args.asset_key, args.asset_type)
    except (OSError, KeyError, ValueError) as err:
        parser.error(str(err))
    result = backtest(market, mode=args.mode, force_final=args.force_final)
    if args.export_csv:
        export_trades_csv(result["trades"] + result["active"], args.export_csv)
    summary = result["summary"]
    if args.json:
        print(json.dumps({"summary": summary, "active": result["active"]}, ensure_ascii=False, allow_nan=False))
    else:
        print(f"{summary['mode']}  {summary['asset_start']} 至 {summary['asset_end']}")
        print(f"已完成 {summary['n_trades']} 笔，正 T {summary['n_fwd']}，反 T {summary['n_rev']}，"
              f"未平仓 {summary['unclosed']} 笔")
        print(f"每笔 {WEIGHT:.0%} 做 T 已实现收益 {summary['realized_return_pct']:+.4f}%，"
              f"最大回撤 {summary['realized_drawdown_pct']:.4f}%（不含底仓涨跌）")


if __name__ == "__main__":
    main()
