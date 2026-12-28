"""用公开的逐笔和每日数据独立复核收益，不需行情，Python 3.10+ 标准库。"""
import csv
import json
from collections import defaultdict
from math import isclose
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read(name):
    with (HERE / name).open(encoding="utf-8-sig", newline="") as src:
        return list(csv.DictReader(src))


def close(a, b, tol=1e-6):
    if not isclose(float(a), float(b), abs_tol=tol, rel_tol=1e-10):
        raise ValueError(f"{a} 与 {b} 不匹配")


def verify(summary):
    code = summary["code"]
    tape = read(code + "-trades.csv")
    daily = read(code + "-daily.csv")
    p0 = summary["start_close"]
    assert len(daily) == 725 and len(tape) == summary["engine"]["n_trades"]
    assert daily[0]["date"] == "2023-12-29" and daily[-1]["date"] == "2026-12-28"
    assert daily[-1]["open_end"] == "0"
    # 用现金与相对原底仓增减的份额逐日核算，预扣全轮费用。
    start = cash = realized = 100000.
    shares = 0.
    fixed = lot = 0.
    ledger = defaultdict(list)
    for i, t in enumerate(tape):
        assert t["entry_signal"] < t["entry"] <= t["exit_signal"] < t["exit"]
        for flag, key in enumerate(("exit", "entry", "entry_signal")):
            ledger[t[key][:10]].append((t[key], flag, i))
    qty = {}
    seen = set()
    for row in daily:
        d = row["date"]
        price = round((float(row["hold_net"]) + .0004) * p0, 3)
        closed = 0
        for stamp, flag, i in sorted(ledger.pop(d, [])):
            tr = tape[i]
            direction = 1 if tr["side"] == "FWD" else -1
            entry, exit_ = float(tr["entry_px"]), float(tr["exit_px"])
            if flag == 2:
                close(realized * .30, tr["target_cny"])
                qty[i] = realized * .30 / entry
            elif flag == 1:
                assert (direction, d) not in seen
                seen.add((direction, d))
                cash -= qty[i] * entry * (direction + .0004)
                shares += qty[i] * direction
            else:
                cash += qty[i] * exit_ * direction
                shares -= qty[i] * direction
                per = direction * (exit_ - entry) - .0004 * entry
                close(100 * per / entry, tr["net_pct"])
                close(qty[i] * per, tr["pnl_cny"])
                close(int(tr["lot_shares"]) * per, tr["lot_pnl_cny"])
                fixed += 3000 * per
                lot += int(tr["lot_shares"]) * per
                realized += qty.pop(i) * per
                closed += 1
        assert closed == int(row["trades"]) and len(qty) == int(row["open_end"])
        close(realized / start, row["t_realized"])
        close((cash + price * shares) / start, row["t_marked"])
        close(100 * ((cash + price * shares) / start - (price / p0 - .0004)), row["excess_pp"])
    assert not ledger and not qty
    close(shares, 0)
    close(price, summary["end_close"])
    close(cash, realized)
    close(fixed, summary["fixed"]["t_profit"])
    close(lot, summary["lots"]["t_profit"])
    close((cash / start - 1) * 100, summary["engine"]["realized_return_pct"])
    close((price / p0 - 1 - .0004) * 100, summary["hold_net_pct"])
    close(daily[-1]["excess_pp"], summary["excess_pp"])
    print(f"{code} | {len(tape)} 笔 | {len(daily)} 日 | 超额 {summary['excess_pp']:+.4f} 个百分点 | 复核通过")


if __name__ == "__main__":
    for item in json.loads((HERE / "summary.json").read_text(encoding="utf-8")):
        verify(item)
