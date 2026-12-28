"""用同一批分钟数据核算旧版常开互斥、fusion-12.28 互斥及独立版。"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "fusion-3y-20261228"))
from replay import CAPITAL, FEE, daily_nav, dynamic, events, mdd, side, write_csv
from etf_dual_t_mutex import EtfDualTMutexConfig, run_dual_t_mutex_backtest, summarize_dual_t_performance
from fusion_12_28 import backtest, load_market, timestamp


def legacy(m):
    fc = m.fc
    cfg = EtfDualTMutexConfig(use_prox3=False, enable_ma60_switch=False, cost_rt=FEE)
    res = run_dual_t_mutex_backtest(fc, cfg, return_trades=True)
    stats = summarize_dual_t_performance(res, fc)
    tape = []
    idx = {d:i for i,d in enumerate(fc.dates)}
    raw_total = 0.
    nav = 1.
    for tr in res["trades"]:
        a = idx[tr["entry_date"]] * 240 + tr["entry_bar"]
        b = idx[tr["exit_date"]] * 240 + tr["exit_bar"]
        s = side(tr)
        assert not tr["susp_delayed"] and not tr["lim_delayed"]
        assert m.valid[s][a] and (not tape or tape[-1]["exit_index"] < a)
        assert m.p[a] == tr["entry_price"] and m.p[b] == tr["exit_price"]
        raw = s * (m.p[b] / m.p[a] - 1) - FEE
        raw_total += raw
        # 本批样本仅有两笔 14:59 无量回补，顺延到 15:00 后没有新开仓。
        c = b
        if not m.valid[-s][c]:
            assert m.vol[c] == 0 and c % 240 == 238 and s == -1
            c += 1
        assert m.valid[-s][c]
        net = s * (m.p[c] / m.p[a] - 1) - FEE
        amount = .30 * nav
        tape.append(dict(side=tr["side"], entry_index=a, exit_index=c, raw_exit_index=b,
                         entry_price=m.p[a], exit_price=m.p[c], raw_net=raw,
                         net_ret=net, allocation=amount, pnl=amount * net, reason=tr["exit_reason"]))
        nav += amount * net
    assert abs(raw_total - sum(res["daily_pnl"])) < 1e-10
    assert res["frictions"]["t1_violations"] == 0
    return tape, stats


def ledger(m, tape, fixed):
    """单一可卖底仓，信号时确定股数，固定开仓目标不随利润增加。"""
    p0 = m.p[m.fc.eval_start_idx*240 - 1]
    cash = low = CAPITAL
    inventory = free = int(CAPITAL / p0 / 100) * 100
    frozen = count = 0
    last = -1
    max_share = 0.
    stamp = "fixed" if fixed else "d30"
    for row in tape:
        s = side(row)
        a, b = row["entry_index"], row["exit_index"]
        assert last < a
        if last // 240 != a // 240:
            free, frozen = free + frozen, 0
        target = CAPITAL if fixed else .30 * cash
        desired = int(target / m.p[a-1] / 100) * 100
        qty = min(desired, free)
        assert qty > 0
        count += int(qty < desired)
        before = cash
        for t, change in [(a, s * qty), (b, -s * qty)]:
            if t == b and a // 240 != b // 240:
                free, frozen = free + frozen, 0
            if change < 0:
                free += change
            else:
                frozen += change
            cash -= change * m.p[t]
            if t == a:
                cash -= qty * m.p[t] * FEE
            max_share = max(max_share, qty / m.vol[t])
            low = min(low, cash)
            assert cash >= 0 and free >= 0 and qty <= m.vol[t]
        assert free + frozen == inventory
        assert abs(cash - before - row["net_ret"] * qty * m.p[a]) < 1e-6
        row[stamp+"_shares"] = qty
        row[stamp+"_profit"] = cash - before
        last = b
    buy = int(CAPITAL / (1 + FEE) / p0 / 100) * 100
    passive = buy * (m.p[-1] - p0 * (1 + FEE))
    return dict(base_shares=inventory, capped=count, minimum_cash=low, max_volume_pct=max_share*100,
                profit=cash-CAPITAL, return_pct=100*(cash/CAPITAL-1), hold_profit=passive,
                excess_pp=100*(cash-CAPITAL-passive)/CAPITAL)


def analyze(code, src, dst):
    path = src / (code+".npz")
    m = load_market(path)
    fc = m.fc
    assert fc.dates[fc.eval_start_idx-1] == "2023-12-28" and fc.dates[-1] == "2026-12-28"
    assert fc.n_days-fc.eval_start_idx == 725
    with np.load(path,allow_pickle=False) as z:
        direct = z["direct"]
    tape, stats = legacy(m)
    fixed, lots = ledger(m, tape, True), ledger(m, tape, False)
    arms = {"legacy":tape}
    for mode in ("mutex", "independent"):
        res = backtest(m, mode=mode, force_final=True)
        assert not res["active"]
        arms[mode] = res["trades"]
    p0 = m.p[fc.eval_start_idx*240-1]
    hold = m.p[-1]/p0 - 1 - FEE
    variants = {}
    daily = []
    sens = []
    annual = []
    for model, trades in arms.items():
        nav = daily_nav(m, trades, direct)
        seq = events(trades)
        rt = dynamic(trades, seq, 0)
        assert math.isclose(nav[-1]["t_marked"], rt+1, abs_tol=1e-9)
        if not daily:
            daily = [dict(date=x["date"],source=x["source"],cash=1,hold=x["hold_net"]) for x in nav]
        for row, x in zip(daily, nav):
            row[model+"_nav"] = x["t_marked"]
            row[model+"_excess_pp"] = x["excess_pp"]
        before_t = before_h = 1.
        for i, x in enumerate(nav):
            if i+1 == len(nav) or nav[i+1]["date"][:4] != x["date"][:4]:
                at = x["t_marked"]/before_t-1
                ah = x["hold_net"]/before_h-1
                annual.append(dict(code=code, year=x["date"][:4], model=model, t_pct=at*100,
                                   hold_pct=ah*100, excess_pp=(at-ah)*100))
                before_t, before_h = x["t_marked"], x["hold_net"]
        for slip in (0, .00025, .0005, .001):
            active = dynamic(trades,seq,slip)
            passive = hold-2*slip/p0
            sens.append(dict(code=code, model=model, slip=slip, t_pct=100*active,
                             hold_pct=100*passive, excess_pp=(active-passive)*100))
        intra = [x for x in trades if x["entry_index"]//240 == x["exit_index"]//240]
        profit = sum(x["pnl"] for x in intra)
        variants[model] = dict(trades=len(trades), win_pct=100*sum(x["net_ret"]>0 for x in trades)/len(trades),
                               t_pct=100*rt, excess_pp=100*(rt-hold), cagr_pct=100*((1+rt)**(1/3)-1),
                               max_dd_pct=mdd([x["t_marked"] for x in nav]),
                               intraday_n=len(intra),intraday_pp=profit*100, overnight_pp=(rt-profit)*100)
    rows = []
    for x in tape:
        a,b,c = x["entry_index"], x["raw_exit_index"], x["exit_index"]
        rows.append(dict(side=x["side"],entry_signal=timestamp(fc.dates,a-1),entry=timestamp(fc.dates,a),
                         exit_signal=timestamp(fc.dates,b-1),original_exit=timestamp(fc.dates,b),
                         exit=timestamp(fc.dates,c),entry_price=m.p[a],original_exit_price=m.p[b],
                         exit_price=m.p[c],reason=x["reason"],raw_pct=x["raw_net"]*100,
                         net_pct=x["net_ret"]*100,weighted_pnl=x["pnl"]*CAPITAL,
                         fixed_shares=x["fixed_shares"],fixed_profit=round(x["fixed_profit"],6),
                         d30_shares=x["d30_shares"],d30_profit=round(x["d30_profit"],6)))
    write_csv(dst/(code+"-trades.csv"),rows)
    write_csv(dst/(code+"-daily.csv"),daily)
    raw_sum = sum(x["raw_net"] for x in tape)
    clean_sum = sum(x["net_ret"] for x in tape)
    for slip in (0, .00025, .0005, .001):
        passive = hold - 2*slip/p0
        simple = sum(x["net_ret"]-2*slip/x["entry_price"] for x in tape)
        sens.append(dict(code=code, model="legacy_simple", slip=slip, t_pct=100*simple,
                         hold_pct=100*passive, excess_pp=100*(simple-passive)))
    other = src/(code+"_proxy.npz")
    proxy = None
    if other.exists():
        alt,_ = legacy(load_market(other))
        proxy = dynamic(alt,events(alt),0)*100
    return dict(code=code, days=len(daily), direct_days=int(direct[fc.eval_start_idx:].sum()),
                start_close=p0, end_close=m.p[-1], cash_pct=0, hold_net_pct=100*hold,
                original=stats, raw_simple_pct=raw_sum*100, raw_excess_pp=(raw_sum-hold)*100,
                raw_30_pct=100*(math.prod(1+.30*x["raw_net"] for x in tape)-1),
                delayed=sum(x["original_exit"]!=x["exit"] for x in rows),
                volume_checked_simple_pct=clean_sum*100, volume_checked_excess_pp=(clean_sum-hold)*100,
                fixed_lots=fixed, dynamic_lots=lots, uniform_30=variants, all_proxy_30_pct=proxy), sens, annual


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("inputs",type=Path)
    cli.add_argument("--out",type=Path,default=HERE)
    args = cli.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    results, sensitivity, annual = [], [], []
    for code in ("588000","159915"):
        a,b,c = analyze(code,args.inputs,args.out)
        results.append(a)
        sensitivity.extend(b)
        annual.extend(c)
    write_csv(args.out/"sensitivity.csv",sensitivity)
    write_csv(args.out/"yearly.csv",annual)
    output = json.dumps(results,indent=2,ensure_ascii=False,allow_nan=False)
    (args.out/"summary.json").write_text(output+"\n",encoding="utf-8",newline="\n")
    print(output)
