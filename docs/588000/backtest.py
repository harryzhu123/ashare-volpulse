"""复盘 V3 系列及 V4（冻结的 P15）。不指定版本时兼容原三版输出。"""
from __future__ import annotations

import argparse
import copy
import json
import math
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "scripts"))
import abc_mutex as abc

engine = abc.fusion
BARS = engine.BARS
STRATEGIES = json.loads((HERE / "strategies.json").read_text(encoding="utf-8"))
DEFAULTS = ("V3", "V3-BULL", "V3-Bear")
STUDY = ("2021-12-27", "2026-12-25")
BULL = ("2024-09-24", "2026-06-30")
LAST = "2025-12-29"


def v4_signals(m, params):
    """直接使用分钟特征。旧信号矩阵会提前剔除小偏离和部分大盘环境。"""
    fc, v = m.fc, params["volume"]
    ext = engine.ReverseFeatureExtension(fc)
    ratio, p, vw = fc.etf_roll5, fc.adj_price, fc.adj_vwap
    valid = (fc.tradable[:, None] & np.isfinite(ratio) & np.isfinite(ext.r_prev_w)
             & (ext.min_prior_r <= v["prior_max"]) & (ratio <= v["cap"])
             & (ratio - ext.r_prev_w >= v["min_increase"])
             & np.isfinite(fc.p_ret5) & np.isfinite(fc.proj_jump_yi5))
    result = np.zeros_like(p, dtype=np.int8)
    bar = np.arange(BARS)[None, :]
    for side, key, start, end in ((1, "forward", 24, 209), (-1, "reverse", 29, 179)):
        r = params[key]
        keep = (valid & (bar >= start) & (bar <= end) & (side * (p - vw) > 0)
                & (side * (p / vw - 1) * 10000 <= r["max_distance_bp"])
                & (side * fc.p_ret5 * 10000 >= r["min_momentum_bp"])
                & (side * fc.proj_jump_yi5 >= r["min_projection_yi"]))
        if side < 0:
            keep &= ratio >= v["reverse_min"]
        result[keep] = side
    return result.ravel()


def etf10_limits(raw):
    """输入是普通 10% 限幅、三位小数 ETF 时，在集合竞价过滤之前替换限价。"""
    fc = raw.fc
    units = np.rint(fc.tdx_prev_close * 1000).astype(np.int64)
    fc.limit_up = ((units * 11 + 5) // 10) / 1000
    fc.limit_dn = ((units * 9 + 5) // 10) / 1000
    px = fc.raw_price
    live = (fc.tradable[:, None] & (raw.vol.reshape(px.shape) > 0) & np.isfinite(px)
            & (px > 0) & np.isfinite(fc.adj_price) & (fc.adj_price > 0))
    raw.valid = {1: (live & (px < fc.limit_up[:, None] - 1e-6)).ravel(),
                 -1: (live & (px > fc.limit_dn[:, None] + 1e-6)).ravel()}


def ordinary_signals(m, params):
    """原组合的交易时段、市场过滤与量比定义不变，套用各版本的普通 T 阈值。"""
    if params["id"] == "P15":
        return v4_signals(m, params)
    v = params["volume"]
    cfg = engine.EtfDualTMutexConfig(
        cost_mode=m.cfg.cost_mode, use_prox3=False,
        etf_expand_th=0.0, rev_expand_th=v["reverse_min"],
        etf_shrink_th=v["prior_max"], rev_shrink_th=v["prior_max"],
        etf_turn_delta=v["min_increase"], rev_turn_delta=v["min_increase"],
        etf_spike_cap=v["cap"], rev_spike_cap=v["cap"],
    )
    fc = m.fc
    fwd = engine.compute_entry_matrix(fc, cfg.to_fwd_config())
    rev = engine.compute_reverse_sell_matrix(fc, engine.ReverseFeatureExtension(fc), cfg)
    signals = np.zeros(m.p.size, dtype=np.int8)
    for side, mask, rules in (
        (1, fwd, replace(abc.ordinary.FWD, **params["forward"])),
        (-1, rev, replace(abc.ordinary.REV, first=29, **params["reverse"])),
    ):
        i = np.flatnonzero(mask)
        bar = i % BARS
        distance = side * (m.p[i] / m.vw[i] - 1) * 10000
        momentum = side * fc.p_ret5.ravel()[i] * 10000
        projection = side * fc.proj_jump_yi5.ravel()[i]
        keep = (
            (bar >= rules.first) & (bar <= rules.last)
            & (distance >= rules.min_distance_bp) & (distance <= rules.max_distance_bp)
            & (momentum >= rules.min_momentum_bp) & (projection >= rules.min_projection_yi)
        )
        signals[i[keep]] = side
    return signals


def exit_rules(params):
    # JSON 中幅度单位统一为基点，成交引擎用小数。
    values = {k.removesuffix("_bp"): v / 10000 if k.endswith("_bp") else v
              for k, v in params["exit"].items()}
    if params["id"] == "P15":
        # 仅普通正 T 关闭移动止盈，普通反 T 关闭深跌反弹回补。B 原样保留。
        return {"A": replace(abc.EXIT_RULES, **values, trail_activation=math.inf,
                             reverse_drop=math.inf),
                "B": replace(abc.REPAIR_RULES, confirmations=5, trend_confirmations=5)}
    return {
        "A": replace(abc.EXIT_RULES, **values),
        "B": replace(abc.REPAIR_RULES, confirmations=5, trend_confirmations=5),
        "C": abc.REPAIR_RULES,
    }


def reset_position(pos, market, day, source):
    """开仓和换日均按原始信号来源选择探测器，不改动仓库通用策略。"""
    pos.reset_day(market, day)
    wait = 60 if source == "A" else 45
    pos.probes = [probe for probe in pos.probes if pos.side > 0 and probe.wait == wait]


def replay(m, sources, params, end):
    """共用一个 Book。end 为不含的日下标，窗口末不强平。"""
    signals = ordinary_signals(m, params)
    ordinary = m
    if params["id"] == "P15":
        sources = {i: tag for i, tag in sources.items() if tag == "B"}
        # 退出引擎只在新高缩量分支读取 vol，且要求前段量 > 0。
        # 为普通 T 单独关闭该分支，保留低开修复、入场和撮合的真实成交量。
        ordinary = copy.copy(m)
        ordinary.vol = np.zeros_like(m.vol)
    for signal in sources:
        signals[signal] = 1  # 同分钟修复优先，只允许做正 T。
    rules = exit_rules(params)
    book = engine.Book()
    nav = 1.0
    trades = []
    source = "A"
    for day in range(m.fc.eval_start_idx, end):
        book.available += book.frozen
        book.frozen = 0
        book.opened.clear()
        if not m.fc.tradable[day]:
            continue
        if book.position:
            reset_position(book.position, m, day, source)
        for t in range(day * BARS, (day + 1) * BARS):
            if book.order:
                side, amount = book.order
                book.order = None
                if m.valid[side][t]:
                    source = sources.get(t - 1, "A")
                    book.fill(side)
                    book.opened.add(side)
                    book.position = engine.Position(side, t, amount, m.p[t], t, t, rules=rules[source])
                    reset_position(book.position, m, day, source)
            elif book.position:
                pos = book.position
                due = pos.due(t)
                if due and m.valid[-pos.side][t]:
                    book.fill(-pos.side)
                    row = engine.trade_row(m, pos, due, t)
                    nav += row["pnl"]
                    trades.append(dict(row, source=source))
                    book.position = None
                elif pos.pending is None:
                    reason = pos.signal(ordinary if source == "A" else m, t, force_final=False)
                    if reason is not None:
                        pos.pending = (t, reason)
            # 平仓后本分钟仍可发出下一笔信号。底仓冻结及同向次数由账簿约束。
            side = int(signals[t])
            if side and book.position is None and book.available and side not in book.opened:
                book.order = (side, nav * engine.WEIGHT)

    active = []
    if book.position:
        pos = book.position
        row = engine.trade_row(m, pos, pos.due(end * BARS - 1), None)
        active.append(dict(row, source=source))
    return trades, active


def minute_drawdown(m, trades, active, end):
    """用分钟收盘价估算未平仓盈亏，计入按当日费率预估的往返成本。"""
    first = m.fc.eval_start_idx * BARS
    fees = np.repeat([engine.get_cost_for_date(m.cfg, d) for d in m.fc.dates[:end]], BARS)
    closed = np.zeros(end * BARS)
    floating = np.zeros_like(closed)
    for row in trades + active:
        start, finish = row["entry_index"], row["exit_index"]
        if finish is None:
            finish = end * BARS
        else:
            closed[finish] = row["net_ret"]
        side = 1 if row["side"] == "FWD" else -1
        floating[start:finish] = (side * (m.p[start:finish] / m.p[start] - 1)
                                  - fees[start:finish])
    nav = np.r_[1.0, 1 + np.cumsum(closed[first:]) + floating[first:]]
    return float(100 * np.min(nav / np.maximum.accumulate(nav) - 1))


def summarize(trades, active, study):
    """固定单笔本金。按平仓日归组，最近一年与牛熊区间有意重叠。"""
    returns = np.asarray([t["net_ret"] for t in trades], dtype=float)
    nav = np.r_[1.0, 1.0 + np.cumsum(returns)]
    total = math.fsum(returns) * 100
    n = len(trades)
    result = dict(n=n, open=len(active), sum=total, mean=total / n if n else None,
                  win=float(100 * np.mean(returns > 0)) if n else None,
                  dd=float(100 * np.min(nav / np.maximum.accumulate(nav) - 1)))
    if study:
        days = [t["exit_time"][:10] for t in trades]

        def subtotal(include):
            return 100 * math.fsum(r for d, r in zip(days, returns) if include(d))

        bear1 = subtotal(lambda d: d < BULL[0])
        bull = subtotal(lambda d: BULL[0] <= d <= BULL[1])
        bear2 = subtotal(lambda d: d > BULL[1])
        bear = bear1 + bear2
        last = subtotal(lambda d: d >= LAST)
        result.update(bear1=bear1, bull=bull, bear2=bear2, bear=bear, last=last,
                      score_bull=.3 * bull + .2 * last + .5 * total,
                      score_bear=.3 * bear + .2 * last + .5 * total)
    return result


def study_bounds(dates):
    """五年复盘模式要求完整交易日历。前置日期仅供计算特征。"""
    if not all(d in dates for d in (*STUDY, *BULL, LAST)):
        raise ValueError("缺少五年研究窗口的边界日。按文件自身区间回测请省略 --study")
    if any(a >= b for a, b in zip(dates, dates[1:])):
        raise ValueError("交易日必须严格递增")
    first, after = dates.index(STUDY[0]), dates.index(STUDY[1]) + 1
    sample = dates[first:after]
    if (first < 10 or len(sample) != 1212 or sample.index(BULL[0]) != 665
            or sample.index(BULL[1]) != 1089 or sample.index(LAST) != 971):
        raise ValueError("复盘需要至少 10 个预热日和完整的 1,212 个交易日")
    return first, after


def main():
    parser = argparse.ArgumentParser(description="ABC 三策略共用一个 T 仓，逐分钟离线回测")
    parser.add_argument("--npz", type=Path, required=True)
    parser.add_argument("--daily", type=Path, help="未在 NPZ 中提供正式开盘价时传入日线 CSV")
    parser.add_argument("--asset-key", default="etf")
    parser.add_argument("--asset-type", choices=(*engine.ASSET_TYPES, "etf10"), default="cyb_etf")
    parser.add_argument("--version", choices=STRATEGIES, help="省略时仅计算原 V3 三版。V4 请显式指定")
    parser.add_argument("--study", action="store_true", help="按固定五年窗口回放，输出牛熊和最近一年评分")
    parser.add_argument("--export-csv", type=Path, help="导出指定版本的已平与未平明细")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    if args.export_csv and not args.version:
        parser.error("--export-csv 需指定 --version")
    try:
        if args.export_csv and args.export_csv.resolve() in {
            path.resolve() for path in (args.npz, args.daily) if path
        }:
            raise ValueError("明细文件不能覆盖输入文件")
        asset = "cyb_etf" if args.asset_type == "etf10" else args.asset_type
        raw = engine.load_market(args.npz, args.asset_key, asset)
        if args.asset_type == "etf10":
            etf10_limits(raw)
        fc = raw.fc
        end = fc.n_days
        if args.study:
            fc.eval_start_idx, end = study_bounds(fc.dates)
            # 保持各矩阵形状一致，窗口以后的日期不生成候选信号。
            fc.tradable[end:] = False
        opens = abc.load_opens(fc.dates, args.npz, args.asset_key, args.daily)
        m, sources = abc.prepare_market(raw, opens)
        results = []
        for version in ([args.version] if args.version else DEFAULTS):
            params = STRATEGIES[version]
            trades, active = replay(m, sources, params, end)
            if args.export_csv:
                engine.export_trades_csv(trades + active, args.export_csv)
            summary = summarize(trades, active, args.study)
            summary["mtm_dd"] = minute_drawdown(m, trades, active, end)
            results.append(dict(version=version, id=params["id"], start=fc.dates[fc.eval_start_idx],
                                end=fc.dates[end - 1], summary=summary, active=active))
    except (OSError, KeyError, ValueError) as err:
        parser.error(str(err))
    if args.json:
        print(json.dumps(results[0] if args.version else results, ensure_ascii=False, allow_nan=False))
        return
    for result in results:
        s = result["summary"]
        print(f'{result["version"]} #{result["id"]}  {result["start"]} 至 {result["end"]}')
        avg = f'{s["mean"]:.4f}%' if s["mean"] is not None else "无"
        print(f'平仓 {s["n"]} 笔，未平 {s["open"]} 笔，累计 {s["sum"]:.2f}%，'
              f'笔均 {avg}，最大回撤 {s["dd"]:.2f}%')
        if args.study:
            print(f'牛市 {s["bull"]:.2f}%，合并熊市 {s["bear"]:.2f}%，近一年 {s["last"]:.2f}%，'
                  f'偏牛分 {s["score_bull"]:.2f}，偏熊分 {s["score_bear"]:.2f}')


if __name__ == "__main__":
    main()
