"""精简12.29（L100 修订版）。仅取消反 T 的 10:00 限制和正 T 午后滞涨退出。

python scripts/jingjian_12_29.py --npz 588000.npz --export-csv trades.csv --json
"""
from __future__ import annotations

import argparse
import copy
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

if __package__:
    from . import fusion_12_28 as fusion
else:
    import fusion_12_28 as fusion

NAME = "精简12.29"
PARAMETER_ID = "L100-0955"


@dataclass(frozen=True)
class EntryRules:
    """时间按收盘分钟编号，09:31 为 0。顺向距离及动量用基点，沪深预测额用亿元。"""
    first: int
    last: int
    min_distance_bp: int
    max_distance_bp: int
    min_momentum_bp: int
    min_projection_yi: int


FWD = EntryRules(24, 209, 10, 75, 50, 10)
# 两方向均从缩转放指标最早可用的第 25 根开始，不再单独限制反 T 到 10:00。
REV = EntryRules(24, 179, 15, 150, 15, 10)
EXIT_RULES = fusion.ExitRules(
    vwap_buffer=0.003, grace=30, confirmations=5, trend_confirmations=40,
    stop=0.015, trail_activation=0.015, trail_wait=30, trail_drawdown=0.025,
    reverse_drop=0.035, reverse_bounce=0.008, enable_forward_stall=False,
)


def prepare_market(m: fusion.Market) -> fusion.Market:
    """在原版的缩转放和市场过滤基础上筛选，保持传入市场可用于对照回放。"""
    if m.stock:
        raise ValueError(f"{NAME} 仅适用于 ETF")
    out = copy.copy(m)
    out.signals = np.zeros_like(m.signals)
    for side, rules in ((1, FWD), (-1, REV)):
        i = np.flatnonzero(m.signals == side)
        bar = i % fusion.BARS
        distance = side * (m.p[i] / m.vw[i] - 1) * 10000
        momentum = side * m.fc.p_ret5.ravel()[i] * 10000
        projection = side * m.fc.proj_jump_yi5.ravel()[i]
        keep = (
            (bar >= rules.first) & (bar <= rules.last)
            & (distance >= rules.min_distance_bp) & (distance <= rules.max_distance_bp)
            & (momentum >= rules.min_momentum_bp) & (projection >= rules.min_projection_yi)
        )
        out.signals[i[keep]] = side

    # 与五年研究的成交口径一致，14:58、14:59 不撮合，保留 15:00 收盘撮合。
    auction = np.asarray(m.fc.dates) >= "2026-07-06"
    blocked = (auction[:, None] & np.isin(np.arange(fusion.BARS), [237, 238])).ravel()
    out.valid = {side: valid & ~blocked for side, valid in m.valid.items()}
    return out


def backtest(m: fusion.Market) -> dict[str, Any]:
    result = fusion.backtest(prepare_market(m), mode="mutex", force_final=False, rules=EXIT_RULES)
    trades = result["trades"]
    intraday = [t for t in trades if t["entry_index"] // fusion.BARS == t["exit_index"] // fusion.BARS]
    net_sum = sum(t["net_ret"] for t in trades) * 100
    day_sum = sum(t["net_ret"] for t in intraday) * 100
    result["summary"].update(
        strategy=NAME, parameter_id=PARAMETER_ID, sum_net_pct=net_sum,
        intraday_count=len(intraday), intraday_sum_net_pct=day_sum,
        overnight_count=len(trades) - len(intraday), overnight_sum_net_pct=net_sum - day_sum,
    )
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=f"{NAME}（{PARAMETER_ID}）ETF 互斥回测")
    parser.add_argument("--npz", type=Path, required=True, help="带分钟成交份额的标准 ETF NPZ")
    parser.add_argument("--asset-key", default="etf", help="标的字段前缀")
    parser.add_argument("--export-csv", type=Path, help="导出逐笔成交，末期未平仓的退出字段留空")
    parser.add_argument("--json", action="store_true", help="输出 JSON 摘要及未平仓记录")
    args = parser.parse_args()
    try:
        result = backtest(fusion.load_market(args.npz, args.asset_key, "cyb_etf"))
        if args.export_csv:
            fusion.export_trades_csv(result["trades"] + result["active"], args.export_csv)
    except (OSError, KeyError, ValueError) as err:
        parser.error(str(err))
    s = result["summary"]
    if args.json:
        print(json.dumps({"summary": s, "active": result["active"]}, ensure_ascii=False, allow_nan=False))
        return
    print(f"{NAME}（{PARAMETER_ID}）  {s['asset_start']} 至 {s['asset_end']}")
    print(f"完成 {s['n_trades']} 笔，正 T {s['n_fwd']}，反 T {s['n_rev']}，未平 {s['unclosed']} 笔")
    if s["n_trades"]:
        print(f"笔均净收益 {s['mean_net_pct']:.6f}%，胜率 {s['win_pct']:.2f}%")
        print(f"逐笔净收益率之和 {s['sum_net_pct']:.6f}%（未复利，未乘仓位，不含底仓）")


if __name__ == "__main__":
    main()
