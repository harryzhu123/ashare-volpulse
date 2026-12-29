"""精简 12.29 L100 + 低开 #15470 + 急跌 F37236，共用一份可卖底仓。

python scripts/abc_mutex.py --npz market.npz --daily daily.csv --export-csv trades.csv
"""
from __future__ import annotations

import argparse
import copy
import csv
import json
import math
from bisect import bisect_left
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np

if __package__:
    from . import jingjian_12_29 as ordinary
else:
    import jingjian_12_29 as ordinary

fusion = ordinary.fusion
PARAMETER_ID = "L100+15470+F37236"
# 组合固定原始 L100。单策略脚本保留 L100-0955。
EXIT_RULES = replace(ordinary.EXIT_RULES, enable_forward_stall=True)
REPAIR_RULES = fusion.ExitRules(trend_confirmations=15, enable_forward_stall=False)


def repair_signal(open_price: float, prev_close: float, prices: np.ndarray,
                  volumes: np.ndarray) -> tuple[int, str] | None:
    """按当日正式开盘价分流，返回首个修复信号的分钟下标及来源。"""
    if not (math.isfinite(open_price) and math.isfinite(prev_close)
            and open_price > 0 and prev_close > 0):
        raise ValueError("开盘价和参考前收须为正的有限数")
    if len(prices) != len(volumes):
        raise ValueError("分钟价格与成交量必须对齐")
    low = open_price
    gap = 1 - open_price / prev_close
    if .01 - 1e-12 <= gap < .025 - 1e-12:
        age = 0
        # 14:59 仍可发信号，15:00 留给成交。平低不重置计数。
        for t, p in enumerate(prices[:fusion.BARS - 1]):
            if not math.isfinite(p) or p <= 0:
                # 缺价不能证明连续两分钟企稳。
                age = 0
                continue
            if p < low:
                low, age = p, 0
            else:
                age += 1
            if age >= 2 and p < open_price and 0 < volumes[t] < math.inf:
                return t, "B"
    elif open_price >= prev_close:
        # 前 18 分钟首次命中，含当根及之后 5 根，不因再次触及而延长。
        hit = None
        for t, p in enumerate(prices[:23]):
            if not math.isfinite(p) or p <= 0:
                continue
            low = min(low, p)
            if hit is None and t < 18 and 0 < volumes[t] < math.inf and p <= open_price * .99375 + 1e-12:
                hit = t
            if hit is None or t > hit + 5 or t < 5 or volumes[t] <= 0:
                continue
            if p >= open_price or p < low * 1.002 - 1e-12:
                continue
            window = volumes[t-5:t+1]
            if np.isfinite(window).all() and (window >= 0).all() and sum(window[3:]) > sum(window[:3]) > 0:
                return t, "C"
    return None


def _dual_market(m: fusion.Market) -> fusion.Market:
    """个股也按组合生成双向信号，保留其原始价格限制和分段费用。"""
    if not m.stock:
        return m
    dual = copy.copy(m)
    config = fusion.EtfDualTMutexConfig(use_prox3=False, cost_mode="stock_real_hist")
    dual.cfg = config.to_fwd_config()
    ext = fusion.ReverseFeatureExtension(m.fc)
    dual.am_low = ext.am_low_119.ravel()
    fwd = fusion.compute_entry_matrix(m.fc, dual.cfg)
    rev = fusion.compute_reverse_sell_matrix(m.fc, ext, config)
    assert not np.any(fwd & rev)
    dual.signals = (fwd.astype(np.int8) - rev.astype(np.int8)).ravel()
    dual.stock = False  # 关闭原引擎的个股单向模式，不改变行情或费率。
    blocked = np.isin(np.arange(m.p.size) % fusion.BARS, [237, 238])
    dual.valid = {s: valid & ~blocked for s, valid in m.valid.items()}
    return dual


def prepare_market(m: fusion.Market, opens: np.ndarray) -> tuple[fusion.Market, dict[int, str]]:
    """返回独立的候选信号及修复来源。冲突时修复优先，实际开仓由互斥引擎判断。"""
    fc = m.fc
    opens = np.asarray(opens, dtype=float)
    if opens.shape != (fc.n_days,):
        raise ValueError("每日开盘价须与 dates 等长，含预热日")
    out = ordinary.prepare_market(_dual_market(m))
    # 原始 L100 的反 T 从 10:00（下标 29）才允许卖开。
    early = out.signals.reshape(-1, fusion.BARS)[:, :29]
    early[early < 0] = 0
    sources = {}
    for d in range(fc.eval_start_idx, fc.n_days):
        if not fc.tradable[d]:
            continue
        start = d * fusion.BARS
        try:
            signal = repair_signal(opens[d], fc.tdx_prev_close[d], fc.raw_price[d],
                                   m.vol[start:start + fusion.BARS])
        except ValueError as exc:
            raise ValueError(f"{fc.dates[d]} {exc}") from exc
        if signal is not None:
            bar, source = signal
            sources[start + bar] = source
            out.signals[start + bar] = 1
    return out, sources


def backtest(m: fusion.Market, opens: np.ndarray) -> dict[str, Any]:
    market, sources = prepare_market(m, opens)
    result = fusion.backtest(market, mode="mutex", force_final=False, rules=EXIT_RULES,
                             rules_by_signal={k: REPAIR_RULES for k in sources})
    trades = result["trades"]
    for row in trades + result["active"]:
        row["source"] = sources.get(row["entry_index"] - 1, "A")
    daily = [r for r in trades if r["entry_index"] // fusion.BARS == r["exit_index"] // fusion.BARS]
    net = 100 * sum(r["net_ret"] for r in trades)
    day_net = 100 * sum(r["net_ret"] for r in daily)
    result["summary"].update(
        strategy="三策略互斥", parameter_id=PARAMETER_ID, sum_net_pct=net,
        intraday_count=len(daily), intraday_sum_net_pct=day_net,
        overnight_count=len(trades) - len(daily), overnight_sum_net_pct=net - day_net,
        by_source={key: {"count": sum(r["source"] == key for r in trades),
                         "sum_net_pct": 100 * sum(r["net_ret"] for r in trades if r["source"] == key)}
                   for key in "ABC"},
    )
    return result


def load_opens(dates: list[str], npz: Path, asset_key: str, daily: Path | None) -> np.ndarray:
    """只使用正式开盘价。缺失的回测交易日由 prepare_market 按日期报错。"""
    if daily is None:
        key = f"{asset_key}_open"
        with np.load(npz, allow_pickle=False) as data:
            if key not in data:
                raise ValueError(f"缺少 {key}，请通过 --daily 提供日线 CSV")
            return np.asarray(data[key], dtype=float)
    values = {}
    with daily.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            day = (row.get("date") or row.get("datetime") or "").strip()[:10]
            if not day or not row.get("open"):
                raise ValueError("日线 CSV 须包含 date 或 datetime 以及 open")
            if day in values:
                raise ValueError(f"日线 CSV 日期重复 {day}")
            values[day] = float(row["open"])
    return np.array([values.get(day, np.nan) for day in dates])


def main() -> None:
    parser = argparse.ArgumentParser(description="三策略互斥组合的分钟回测")
    parser.add_argument("--npz", type=Path, required=True)
    parser.add_argument("--daily", type=Path, help="含 date 或 datetime 及 open 的未复权日线 CSV")
    parser.add_argument("--asset-key", default="etf", help="NPZ 标的字段前缀")
    parser.add_argument("--asset-type", choices=fusion.ASSET_TYPES, default="cyb_etf")
    parser.add_argument("--start", type=date.fromisoformat, help="选填，YYYY-MM-DD 起空仓回放")
    parser.add_argument("--export-csv", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        m = fusion.load_market(args.npz, args.asset_key, args.asset_type)
        if args.start:
            d = bisect_left(m.fc.dates, args.start.isoformat())
            if not m.fc.eval_start_idx <= d < m.fc.n_days:
                raise ValueError("起始日期须在可回测范围内")
            m.fc.eval_start_idx = d
        opens = load_opens(m.fc.dates, args.npz, args.asset_key, args.daily)
        result = backtest(m, opens)
        if args.export_csv:
            fusion.export_trades_csv(result["trades"] + result["active"], args.export_csv)
    except (OSError, KeyError, ValueError) as exc:
        parser.error(str(exc))
    s = result["summary"]
    if args.json:
        print(json.dumps({"summary": s, "active": result["active"]}, ensure_ascii=False, allow_nan=False))
        return
    print(f"{PARAMETER_ID}  {s['asset_start']} 至 {s['asset_end']}")
    print(f"正 T {s['n_fwd']} 笔，反 T {s['n_rev']} 笔，未平 {s['unclosed']} 笔")
    if s["n_trades"]:
        print(f"笔均净收益 {s['mean_net_pct']:.6f}%，逐笔净和 {s['sum_net_pct']:.6f}%")
        print(f"日内 {s['intraday_sum_net_pct']:.6f}%，跨日 {s['overnight_sum_net_pct']:.6f}%")


if __name__ == "__main__":
    main()
