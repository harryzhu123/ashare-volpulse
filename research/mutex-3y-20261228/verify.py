"""用公开 CSV 独立检查旧版的成交价、费率、日终净值和同口径对照。仅需标准库。"""
import csv
import json
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read(path):
    with path.open(encoding="utf-8-sig", newline="") as src:
        return list(csv.DictReader(src))


def close(a, b, tol=1e-6):
    if abs(float(a) - float(b)) > tol:
        raise ValueError(f"{a} 与 {b} 不匹配")


def check(item):
    code = item["code"]
    trades = read(HERE / (code+"-trades.csv"))
    daily = read(HERE / (code+"-daily.csv"))
    ref = read(HERE.parent / "fusion-3y-20261228" / (code+"-daily.csv"))
    assert len(daily) == len(ref) == 725
    assert len(trades) == item["original"]["n_trades"]
    p0 = item["start_close"]
    nav = cash = 100000.
    shares = raw = simple = fixed = dynamic = 0.
    flow = defaultdict(list)
    last = ""
    for t in trades:
        sign = 1 if t["side"] == "FWD" else -1
        a, b = float(t["entry_price"]), float(t["exit_price"])
        assert last < t["entry"] <= t["exit_signal"] < t["original_exit"] <= t["exit"]
        last = t["exit"]
        raw_ret = sign*(float(t["original_exit_price"])/a - 1) - .0004
        per = sign*(b-a) - a*.0004
        close(raw_ret*100, t["raw_pct"])
        close(per/a*100, t["net_pct"])
        raw += raw_ret
        simple += per/a
        qty = nav*.3/a
        close(qty*per, t["weighted_pnl"])
        nav += qty*per
        flow[t["entry"][:10]].append((-(sign+.0004)*a*qty, sign*qty))
        flow[t["exit"][:10]].append((sign*b*qty, -sign*qty))
        for mode in ("fixed","d30"):
            q = int(t[mode+"_shares"])
            assert 0 < q <= item["fixed_lots"]["base_shares"] and q%100 == 0
            close(per*q,t[mode+"_profit"])
        fixed += per*int(t["fixed_shares"])
        dynamic += per*int(t["d30_shares"])
    for row, base in zip(daily,ref):
        assert row["date"] == base["date"]
        close(row["independent_nav"],base["t_marked"])
        close(row["hold"],base["hold_net"])
        for delta, q in flow.pop(row["date"], []):
            cash += delta
            shares += q
        price = round((float(base["hold_net"])+.0004)*p0,3)
        mtm = (cash + shares*price)/100000
        close(mtm,row["legacy_nav"])
        close((mtm-float(row["hold"]))*100,row["legacy_excess_pp"])
    assert not flow
    close(shares,0)
    close(cash,nav)
    close(raw*100,item["raw_simple_pct"])
    close(simple*100,item["volume_checked_simple_pct"])
    close(fixed,item["fixed_lots"]["profit"])
    close(dynamic,item["dynamic_lots"]["profit"])
    close((nav/100000-1)*100,item["uniform_30"]["legacy"]["t_pct"])
    close(daily[-1]["legacy_excess_pp"],item["uniform_30"]["legacy"]["excess_pp"])
    print(f"{code} | {len(trades)} 笔 | 725 个日终净值及收益核验通过")


if __name__ == "__main__":
    for summary in json.loads((HERE / "summary.json").read_text(encoding="utf-8")):
        check(summary)
