import { describe, expect, it } from 'vitest';
import {
  FusionStrategyEngine, type FusionBarPoint, type FusionSymbolEvaluationInput,
} from '../../src/core/fusionStrategyEngine';

const ETF = '588000.SH';
const day = '2026-12-28';
const points = (prices: number[], vwap: number | ((i: number) => number) = 0.98): FusionBarPoint[] =>
  prices.map((price, i) => ({
    price, minuteIndex: i, barTurnover: 100, barVolume: 100,
    cumTurnover: (i + 1) * 100, cumVolume: (i + 1) * 100,
    vwap: typeof vwap === 'number' ? vwap : vwap(i),
  }));

function run(engine: FusionStrategyEngine, bars: FusionBarPoint[],
  overrides: Partial<FusionSymbolEvaluationInput> = {}, date = day) {
  const b = bars.at(-1)!;
  return engine.evaluate({
    mode: 'LIVE', phase: 'MORNING_SESSION', tradeDate: date, timestampMs: 1,
    globalStale: false,
    marketContext: {
      source: 'unavailable', spreadPct: null, rl2Blocked: true, revRl2BullBlocked: false,
      mktCumPctPrev: null, mktProjJumpYi5: null, mktCumSlope5d: null,
    },
    symbols: [{
      name: 'ETF', symbol: ETF, enabled: true, snapshotValid: true, minuteIndex: b.minuteIndex,
      openPrice: 0.99, prevClose: 1, price: b.price, cumVolume: b.cumVolume,
      cumTurnover: b.cumTurnover, todayBars: bars, ...overrides,
    }],
  });
}

function restore(engine: FusionStrategyEngine) {
  const fresh = new FusionStrategyEngine();
  fresh.hydrate(day, JSON.parse(JSON.stringify(engine.getPositions())), []);
  return fresh;
}

const start = [0.98, 0.982, 0.98, 0.98];
function openGap() {
  const e = new FusionStrategyEngine();
  run(e, points(start.slice(0, 3)));
  run(e, points(start));
  return e;
}

describe('ETF 低开修复 #15470', () => {
  it.each([[0.991, false], [0.99, true], [0.976, true], [0.975, false], [0, false], [null, false], [NaN, false]] as const)(
    '开盘 %s，低开至少 1%% 且不足 2.5%%', (openPrice, expected) => {
      const row = run(new FusionStrategyEngine(), points([0.96, 0.961, 0.96]), { openPrice });
      expect(!!row.symbolStates[ETF].gapRecovery).toBe(expected);
    });

  it('平低计数，下一分钟买入。待成交与持仓均可恢复，卖出保留低开标记并冻结共享底仓', () => {
    const e = new FusionStrategyEngine();
    const queued = run(e, points(start.slice(0, 3)));
    expect(queued.triggeredEvents).toHaveLength(0);
    const fresh = restore(e);
    const bought = run(fresh, points(start));
    expect(bought.triggeredEvents[0].fusionMeta).toMatchObject({
      gapRecovery: true, signalMinuteIndex: 2, isEntry: true, tradeSide: 'FWD', targetWeight: 0.3,
    });
    expect(bought.symbolStates[ETF].bySide?.REV?.entryBlocked).toBe(true);
    expect(run(fresh, points(start)).triggeredEvents).toEqual([]);
    const recovered = restore(fresh);
    const sold = run(recovered, points([...start, 0.959, 0.958]));
    expect(sold.triggeredEvents[0].fusionMeta).toMatchObject({
      isEntry: false, gapRecovery: true, exitReason: 'STOP_LOSS', signalMinuteIndex: 4,
    });
    expect(sold.symbolStates[ETF].bySide?.REV?.entryBlocked).toBe(true);
    expect(sold.symbolStates[ETF].gapRecovery).toBe(false);
  });

  it('必须有完整前缀，不追已错过的首个信号，不适用于个股', () => {
    for (const [bars, override] of [
      [points(start).slice(1), {}], [points(start), {}],
      [points(start.slice(0, 3)), { symbol: '603986.SH' }],
      [points([0.98, 0.984, 0.99]), {}], [points([0.98, 0.983, 0.979]), {}],
      [points(start.slice(0, 3)), { prevClose: null }],
    ] as [FusionBarPoint[], Partial<FusionSymbolEvaluationInput>][]) {
      const e = new FusionStrategyEngine();
      run(e, bars, override);
      expect(e.getPositions().some(r => r.tracking?.order)).toBe(false);
    }
  });

  it('首个信号无量未成交不重报，未消耗正 T 名额', () => {
    const e = new FusionStrategyEngine();
    run(e, points(start.slice(0, 3)));
    const bars = points([...start, 0.981, 0.982]);
    bars[3] = { ...bars[3], barVolume: 0 };
    const again = run(e, bars);
    expect(again.triggeredEvents).toHaveLength(0);
    expect(again.symbolStates[ETF].entriesToday).toBe(0);
    expect(e.getPositions()[0].tracking?.order).toBeUndefined();
  });

  it('10:00 仍可发信号，10:01 只能成交', () => {
    for (const minute of [29, 30]) {
      const e = new FusionStrategyEngine();
      const p = points([...Array(minute - 2).fill(0.99), ...start]);
      run(e, p.slice(0, minute + 1));
      expect(run(e, p).triggeredEvents).toHaveLength(minute === 29 ? 1 : 0);
    }
  });

  it('只按成交时均价比较，锁定 D 的 15 根，断线和均价转向均不重新判定', () => {
    const e = openGap();
    const bars = points([...start, ...Array(25).fill(0.98)], i => i < 14 ? 0.98 : i <= 18 ? 0.99 : 0.985);
    run(e, bars.slice(0, 19));
    expect(e.getPositions()[0].tracking?.gapRecovery?.confirmationsRequired).toBe(15);
    const fresh = restore(e);
    expect(run(fresh, bars).triggeredEvents).toHaveLength(0);
    const exit = run(fresh, [...bars, { ...bars.at(-1)!, minuteIndex: 29 }]);
    expect(exit.triggeredEvents[0].fusionMeta).toMatchObject({
      exitReason: 'ACT15_T2_VWAP_BREAK', signalMinuteIndex: 28, gapRecovery: true,
    });
  });

  it('D 门槛跨日保留，连续计数每日重置，次日 09:45 确认后 09:46 卖出', () => {
    const e = openGap();
    run(e, points([...start, ...Array(15).fill(0.98)], i => i < 14 ? 0.98 : 0.99));
    const r = restore(e);
    const bars = points(Array(16).fill(0.98), 0.99);
    const nextDay = '2026-12-29';
    expect(run(r, bars.slice(0, 14), {}, nextDay).triggeredEvents).toHaveLength(0);
    expect(run(r, bars, {}, nextDay).triggeredEvents[0].fusionMeta).toMatchObject({
      signalMinuteIndex: 14, exitReason: 'ACT15_T2_VWAP_BREAK',
    });
  });

  it('均价持平维持 5 根，入场保护期可累计。D 等待期间硬止损仍优先', () => {
    const e = openGap();
    const base = points([...start, ...Array(10).fill(0.98), ...Array(6).fill(0.976)]);
    expect(run(e, base).triggeredEvents[0].fusionMeta).toMatchObject({
      signalMinuteIndex: 18, exitReason: 'ACT15_T2_VWAP_BREAK',
    });
    const f = openGap();
    const bars = points([...start, ...Array(15).fill(0.98), 0.950, 0.955], i => i < 14 ? 0.98 : 0.99);
    expect(run(f, bars).triggeredEvents[0].fusionMeta).toMatchObject({
      signalMinuteIndex: 19, exitReason: 'STOP_LOSS',
    });
  });
});
