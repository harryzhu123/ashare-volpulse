"""用仓库原引擎，比较做 T 资金、买入持有和现金三种用途。Python 3.10+，NumPy。"""
from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "scripts"))
from fusion_12_28 import backtest, load_market  # noqa: E402

FEE = 0.0004
CAPITAL = 100_000.0


def write_csv(path, rows):
    with path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def side(row):
    return 1 if row["side"] == "FWD" else -1


def events(trades):
    # 同分钟先完成旧单，再锁定新交易的定额。两方向不会互相占用底仓。
    return sorted((t, kind, i) for i, x in enumerate(trades)
                  for kind, t in enumerate((x["exit_index"], x["entry_index"] - 1)))


def dynamic(trades, sched, slip):
    nav = 1.0
    amounts = {}
    for _, kind, i in sched:
        if kind == 1:
            amounts[i] = 0.30 * nav
        else:
            x = trades[i]
            nav += amounts[i] * (x["net_ret"] - 2 * slip / x["entry_price"])
    return nav - 1


def account(m, trades, sched, fixed=False):
    """原引擎成交序列的可行性核对。买入当日冻结，分方向记账，任一缺口即报错。"""
    cash = 40_000.0 if fixed else CAPITAL
    initial = cash
    p0 = m.p[m.fc.eval_start_idx * 240 - 1]
    pool = 3_000 if fixed else int(initial / 2 / p0 / 100) * 100
    available = {1: pool, -1: pool}
    frozen = {1: 0, -1: 0}
    qty, profits = {}, {}
    realized, min_cash, min_free = 0.0, cash, pool
    last = -1
    traded = defaultdict(int)
    # 买卖均在信号后成交，股数只用信号时可见的价格计算。
    orders = sorted(sched + [(x["entry_index"], -1, i) for i, x in enumerate(trades)])
    for t, kind, i in orders:
        if t // 240 != last:
            for d in (1, -1):
                available[d] += frozen[d]
                frozen[d] = 0
            last = t // 240
        x = trades[i]
        s = side(x)
        if kind == 1:
            q = 3_000 if fixed else int((initial + realized) * 0.3 / m.p[t] / 100) * 100
            assert 0 < q <= available[s], (x["entry_signal"], q, available[s])
            qty[i] = q
            continue
        q = qty[i]
        change = q * (s if kind == -1 else -s)
        traded[t] += q
        if change > 0:
            frozen[s] += change
        else:
            available[s] += change
        # 提前预扣整轮费用，基数按开仓成交额。
        cash -= change * m.p[t]
        if kind == -1:
            cash -= FEE * q * x["entry_price"]
        else:
            profits[i] = q * x["entry_price"] * x["net_ret"]
            realized += profits[i]
            assert available[s] + frozen[s] == pool
        assert cash >= 0 and available[s] >= 0
        min_cash, min_free = min(min_cash, cash), min(min_free, available[s])
    assert abs(cash - initial - realized) < 1e-5 and len(profits) == len(trades)
    buy = int(initial / (1 + FEE) / p0 / 100) * 100
    passive = buy * (m.p[-1] - p0 * (1 + FEE))
    participation = max(q / m.vol[t] for t, q in traded.items())
    return dict(cash_start=initial, base_shares_per_side=pool, min_cash=min_cash,
                max_minute_participation_pct=100 * participation,
                min_sellable=min_free, t_profit=realized, t_pct=100 * realized / initial,
                hold_shares=buy, hold_profit=passive, hold_pct=100 * passive / initial,
                excess_pp=100 * (realized - passive) / initial), qty, profits


def daily_nav(m, trades, exact):
    # 仅计新增资金。分离原有 ETF 后，反 T 未回补的部分是对共同底仓的负敞口。
    fc = m.fc
    start = fc.eval_start_idx
    p0 = m.p[start * 240 - 1]
    changes = defaultdict(float)
    opened = defaultdict(list)
    realized = defaultdict(float)
    for x in trades:
        a, b = x["entry_index"] // 240, x["exit_index"] // 240
        changes[b] += x["pnl"]
        for d in range(a, b):
            opened[d].append(x)
        realized[b] += 1
    nav = 1.0
    rows = []
    for d in range(start, fc.n_days):
        p = m.p[(d + 1) * 240 - 1]
        nav += changes[d]
        floating = sum(x["allocation"] * (side(x) * (p / x["entry_price"] - 1) - FEE)
                       for x in opened[d])
        marked = nav + floating
        hold = p / p0 - FEE
        rows.append(dict(date=fc.dates[d], source="bar" if exact[d] else "proxy",
                         trades=int(realized[d]), open_end=len(opened[d]),
                         t_realized=round(nav, 10), t_marked=round(marked, 10),
                         hold_net=round(hold, 10), cash=1.0,
                         excess_pp=round(100 * (marked - hold), 8)))
    return rows


def mdd(values):
    nav = np.r_[1.0, values]
    return float(np.min(nav / np.maximum.accumulate(nav) - 1) * 100)


def run(code, inputs, out):
    path = inputs / (code + ".npz")
    m = load_market(path)
    fc = m.fc
    with np.load(path, allow_pickle=False) as z:
        exact = z["direct"]
    assert fc.dates[fc.eval_start_idx - 1] == "2023-12-28" and fc.dates[-1] == "2026-12-28"
    assert fc.n_days - fc.eval_start_idx == 725 and fc.eval_start_idx >= 10
    result = backtest(m, mode="independent", force_final=True)
    t = result["trades"]
    assert not result["active"] and all(abs(x["cost"] - FEE) < 1e-10 for x in t)
    sched = events(t)
    gross = m.p[-1] / m.p[fc.eval_start_idx * 240 - 1] - 1
    hold = gross - FEE
    r = dynamic(t, sched, 0)
    assert math.isclose(r * 100, result["summary"]["realized_return_pct"], abs_tol=1e-8)
    lot, qty, profits = account(m, t, sched)
    fixed, _, _ = account(m, t, sched, fixed=True)
    rows = daily_nav(m, t, exact)
    assert abs(rows[-1]["t_marked"] - 1 - r) < 1e-8
    write_csv(out / f"{code}-daily.csv", rows)
    detail = []
    for i, x in enumerate(t):
        detail.append(dict(side=x["side"], entry_signal=x["entry_signal"], entry=x["entry_time"],
                           exit_signal=x["exit_signal"], exit=x["exit_time"], reason=x["exit_reason"],
                           overnight=int(x["exit_index"] // 240 != x["entry_index"] // 240),
                           entry_px=f"{x['entry_price']:.3f}", exit_px=f"{x['exit_price']:.3f}",
                           net_pct=round(100 * x["net_ret"], 8),
                           target_cny=round(CAPITAL * x["allocation"], 6),
                           pnl_cny=round(CAPITAL * x["pnl"], 6),
                           lot_shares=qty[i], lot_pnl_cny=round(profits[i], 6)))
    write_csv(out / f"{code}-trades.csv", detail)
    sensitivity = []
    p0 = float(m.p[fc.eval_start_idx * 240 - 1])
    for slip in (0, 0.00025, 0.00050, 0.00100):
        rt = dynamic(t, sched, slip)
        rh = hold - 2 * slip / p0
        sensitivity.append(dict(code=code, slip=slip, t_pct=100 * rt,
                                hold_pct=100 * rh, excess_pp=100 * (rt - rh)))
    lo, hi = 0.0, 0.003
    for _ in range(40):
        mid = (lo + hi) / 2
        if dynamic(t, sched, mid) > hold - 2 * mid / p0:
            lo = mid
        else:
            hi = mid
    groups = {}
    for k in ("FWD", "REV", "intraday", "overnight"):
        items = [x for x in t if k in (x["side"], "intraday" if x["entry_index"] // 240 ==
                                        x["exit_index"] // 240 else "overnight")]
        groups[k] = dict(n=len(items), contribution_pp=sum(x["pnl"] for x in items) * 100)
    spans = []
    last = rows[0]["date"]
    base_t, base_h = 1., 1.
    for i, row in enumerate(rows):
        if i + 1 < len(rows) and rows[i + 1]["date"][:4] == row["date"][:4]:
            continue
        at, ah = row["t_marked"] / base_t - 1, row["hold_net"] / base_h - 1
        spans.append(dict(code=code, start=last, end=row["date"], t_pct=at * 100,
                          hold_pct=ah * 100, excess_pp=(at - ah) * 100))
        base_t, base_h = row["t_marked"], row["hold_net"]
        if i + 1 < len(rows):
            last = rows[i + 1]["date"]
    check = inputs / (code + "_proxy.npz")
    proxy = backtest(load_market(check), force_final=True)["summary"] if check.exists() else None
    return dict(code=code, start_close=p0, end_close=float(m.p[-1]), days=len(rows),
                direct_days=int(exact[fc.eval_start_idx:].sum()), hold_gross_pct=100 * gross,
                hold_net_pct=100 * hold, excess_pp=100 * (r - hold), cash_pct=0.0,
                t_daily_dd_pct=mdd([a["t_marked"] for a in rows]),
                hold_daily_dd_pct=mdd([a["hold_net"] for a in rows]),
                t_cagr_pct=((1 + r) ** (1 / 3) - 1) * 100,
                hold_cagr_pct=((1 + hold) ** (1 / 3) - 1) * 100,
                slip_breakeven=lo, engine=result["summary"], groups=groups,
                lots=lot, fixed=fixed, sensitivity=sensitivity, yearly=spans, proxy_engine=proxy)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("inputs", type=Path, help="两个 ETF 的 NPZ 所在目录")
    parser.add_argument("--out", type=Path, default=HERE)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    results = [run(code, args.inputs, args.out) for code in ("588000", "159915")]
    for field in ("sensitivity", "yearly"):
        write_csv(args.out / f"{field}.csv", [row for item in results for row in item[field]])
    output = json.dumps(results, ensure_ascii=False, indent=2, allow_nan=False)
    (args.out / "summary.json").write_text(output + "\n", encoding="utf-8")
    print(output)
