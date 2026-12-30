import { describe, expect, it } from 'vitest';
import {
  FusionStrategyEngine, getFusionSignalTitle, resolveFusionSymbolStrategy,
  type FusionBarPoint, type FusionSymbolEvaluationInput,
} from '../../src/core/fusionStrategyEngine';
import { AppDatabase } from '../../src/main/storage/database';
import { MonitorSettingsStore } from '../../src/main/storage/monitorSettingsStore';

const day = '2026-12-29';
const stock = '300308.SZ';
const bear = () => new FusionStrategyEngine({ preset: 'v3_bear' });
function bars(prices: number[], volumes: number[] = []): FusionBarPoint[] {
  let cumVolume = 0;
  return prices.map((price, minuteIndex) => {
    const volume = volumes[minuteIndex] ?? 100;
    cumVolume += volume;
    return { minuteIndex, price, barTurnover: volume * 100, cumTurnover: cumVolume * 100, cumVolume };
  });
}
function pulse(t: number, close = 100.6, recent = 80) {
  return bars(Array.from({ length: t + 2 }, (_, k) => k >= t ? close : 100),
    Array.from({ length: t + 2 }, (_, k) => k > t - 5 ? recent : k > t - 10 ? 50 : 100));
}
function poll(engine: FusionStrategyEngine, data: FusionBarPoint[], t: number, jump = 15,
              extra: Partial<FusionSymbolEvaluationInput> = {}, tradeDate = day) {
  const bar = data[t];
  return engine.evaluate({
    tradeDate, mode: 'LIVE', phase: t < 120 ? 'MORNING_SESSION' : 'AFTERNOON_SESSION',
    timestampMs: t * 60000, globalStale: false,
    marketContext: { source: '10d_profile', spreadPct: 0.6, mktProjJumpYi5: jump, mktCumSlope5d: 0,
      rl2Blocked: false, revRl2BullBlocked: false, mktCumPctPrev: 0 },
    symbols: [{ symbol: stock, name: stock, enabled: true, snapshotValid: true, price: bar.price,
      prevClose: 100, minuteIndex: t, cumTurnover: bar.cumTurnover, cumVolume: bar.cumVolume,
      todayBars: data.slice(0, t + 1), ...extra }],
  });
}

describe('V3-Bear #28791 实时组合', () => {
  it('配置写入 SQLite 后保留选择、开关和冻结阈值，指数不参与', () => {
    const db = new AppDatabase(':memory:');
    try {
      const store = new MonitorSettingsStore(db);
      expect(store.load().fusionStrategy?.preset).toBe('high_avg_ref');
      store.update({ fusionStrategy: { ...bear().getConfig(), popupWindowEnabled: false, stopLoss: -0.07 } });
      expect(new MonitorSettingsStore(db).load().fusionStrategy).toMatchObject({
        preset: 'v3_bear', etfExpandTh: 0, stopLoss: -0.015, popupWindowEnabled: false,
      });
      expect(resolveFusionSymbolStrategy('000001.SH', 'v3_bear')).toBeNull();
    } finally { db.close(); }
  });

  it('正 T 量比低于 1 也可开仓，保留动量、均价距离、量比增量与大盘门槛', () => {
    const data = pulse(24);
    const engine = bear();
    expect(poll(engine, data, 24).triggeredEvents).toHaveLength(0);
    expect(poll(engine, data, 25).triggeredEvents[0].fusionMeta).toMatchObject({
      strategyId: 'v3-bear', v3Source: 'A', tradeSide: 'FWD', isEntry: true, targetWeight: 0.3,
      signalMinuteIndex: 24, stopLossPrice: 99.09,
    });
    for (const [price, recent, jump] of [[100.4, 80, 15], [100.8, 80, 15], [100.6, 60, 15], [100.6, 80, 14.99]]) {
      expect(poll(bear(), pulse(24, price, recent), 24, jump).changedPositions).toHaveLength(0);
    }
    expect(poll(bear(), pulse(210), 210).changedPositions).toHaveLength(0);
  });

  it('反 T 只在 10:00 至 14:00 触发，个股可用且尊重开关', () => {
    for (const t of [28, 29, 179, 180]) {
      const data = pulse(t, 99.7, 150);
      const engine = bear();
      poll(engine, data, t, -10);
      const fills = poll(engine, data, t + 1, -10).triggeredEvents;
      expect(fills).toHaveLength(t === 29 || t === 179 ? 1 : 0);
      if (fills.length) expect(fills[0].fusionMeta).toMatchObject({ v3Source: 'A', tradeSide: 'REV' });
    }
    const off = bear();
    off.updateConfig({ etfReverseEnabled: false });
    expect(poll(off, pulse(29, 99.7, 150), 29, -10).changedPositions).toHaveLength(0);
    expect(poll(bear(), pulse(29, 99.7, 90), 29, -10).changedPositions).toHaveLength(0);
  });

  it('低开修复覆盖同分钟反 T，等待成交和持仓跨重启仍按 B 平仓', () => {
    const data: FusionBarPoint[] = pulse(29, 98.6, 150).map((b, t) => ({
      ...b, vwap: 99, price: t === 27 ? 98.4 : t === 28 ? 98.5 : b.price,
    }));
    const engine = bear();
    poll(engine, data, 29, -10, { openPrice: 99 });
    engine.updateConfig({ preset: 'high_avg_ref' });
    expect(() => engine.recordManualEntry({
      symbol: stock, name: stock, tradeDate: day, price: 99, minuteIndex: 29, nowMs: 1,
    })).toThrow(/等待模拟开仓/);
    const db = new AppDatabase(':memory:');
    try {
      engine.getPositions().forEach(row => db.upsertFusionPosition(row));
      const restored = new FusionStrategyEngine();
      restored.hydrate(day, db.getFusionPositions(), []);
      const fill = poll(restored, data, 30).triggeredEvents;
      expect(fill).toHaveLength(1);
      expect(fill[0].fusionMeta).toMatchObject({ v3Source: 'B', gapRecovery: true, tradeSide: 'FWD' });
      expect(restored.getPositions()[0].tracking?.probes?.map(p => p.wait)).toEqual([45]);
      data.push(...bars(Array(33).fill(96)).slice(31).map(b => ({ ...b, barVolume: 10 })));
      const exit = poll(restored, data, 32).triggeredEvents[0];
      expect(exit.fusionMeta).toMatchObject({ v3Source: 'B', exitReason: 'STOP_LOSS', isEntry: false });
      expect(() => restored.recordManualEntry({
        symbol: stock, name: stock, tradeDate: day, price: 96, minuteIndex: 32, nowMs: 2,
      })).toThrow(/冻结/);
    } finally { db.close(); }
  });

  it('急跌修复只取首次放量反弹，正式开盘价缺失、量不足、观察窗过期均不追单', () => {
    const data = bars([100, 99.8, 99.3, 99.2, 99.2, 99.5, 99.6, 99.6], [1, 1, 1, 2, 2, 2, 3, 3]);
    const engine = bear();
    expect(poll(engine, data, 5).changedPositions).toHaveLength(0);
    const opts = { openPrice: 100, symbol: '588000.SH' };
    poll(engine, data, 5, 0, opts);
    const fill = poll(engine, data, 6, 0, opts).triggeredEvents[0];
    expect(fill.fusionMeta).toMatchObject({ v3Source: 'C', isEntry: true, stopLossPrice: 97.608 });
    expect(getFusionSignalTitle(fill.fusionMeta, 'FUSION_BUY')).toBe('急跌修复买入');
    expect(poll(bear(), data, 6, 0, opts).changedPositions).toHaveLength(0);
    expect(poll(bear(), bars(data.map(b => b.price)), 5, 0, opts).changedPositions).toHaveLength(0);
    const late = bars([99.3, 99.2, 99.2, 99.2, 99.2, 99.2, 99.6], [1, 1, 1, 2, 2, 2, 3]);
    expect(poll(bear(), late, 6, 0, opts).changedPositions).toHaveLength(0);
  });

  it('切回旧版后个股反 T 仍能纠价、回补并冻结底仓，不能再开反 T', () => {
    const engine = bear();
    const entry = { symbol: stock, name: stock, price: 100, side: 'REV' as const, nowMs: 1, tradeDate: day, minuteIndex: 0 };
    engine.recordManualEntry(entry);
    engine.updateConfig({ preset: 'high_avg_ref', etfReverseEnabled: false });
    expect(engine.recordManualEntry(entry).side).toBe('REV');
    const resumed = new FusionStrategyEngine();
    resumed.hydrate(day, engine.getPositions(), []);
    const result = poll(resumed, bars([100, 101.6, 101.7]), 2);
    expect(result.triggeredEvents[0].fusionMeta).toMatchObject({ v3Source: 'A', exitReason: 'REV_STOP_LOSS' });
    expect(result.symbolStates[stock].availShares).toBe(0);
    expect(() => resumed.recordManualEntry({ ...entry, side: 'FWD' })).toThrow(/冻结/);
    expect(() => resumed.recordManualEntry({ ...entry, tradeDate: '2026-12-30' })).toThrow(/V3-Bear/);
  });

  it('仅在上次交收日与昨日真实收盘日期一致时折算跨日成本，重复轮询不重复折算', () => {
    const engine = bear();
    engine.recordManualEntry({ symbol: stock, name: stock, tradeDate: day, minuteIndex: 235, price: 100, nowMs: 1 });
    const adjusted = { prevClose: 70, previousCloseBar: { tradeDate: day, price: 100 } };
    for (const t of [0, 0, 1]) {
      const result = poll(engine, bars([70, 70]), t, 0, adjusted, '2026-12-30');
      expect(result.triggeredEvents).toHaveLength(0);
      expect(result.symbolStates[stock].entryPrice).toBe(70);
    }
  });

  it('14:58 和 14:59 不模拟平仓，15:00 可成交', () => {
    const engine = bear();
    engine.recordManualEntry({ symbol: '588000.SH', name: stock, tradeDate: day, minuteIndex: 235, price: 100, nowMs: 1 });
    const data = bars(Array(240).fill(98));
    const opts = { symbol: '588000.SH' };
    expect(poll(engine, data, 238, 0, opts).triggeredEvents).toHaveLength(0);
    expect(poll(engine, data, 239, 0, opts).triggeredEvents[0].fusionMeta?.signalMinuteIndex).toBe(236);
  });
});
