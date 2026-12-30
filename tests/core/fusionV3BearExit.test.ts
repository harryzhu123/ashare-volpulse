import { describe, expect, it } from 'vitest';
import { exitSignal, makeProbes } from '../../src/core/fusionPosition';
import { FusionStrategyEngine, type FusionBarPoint } from '../../src/core/fusionStrategyEngine';
import type { FusionPositionRow, FusionTradeSide, V3Source } from '../../src/shared/types';

const DAY = '2026-12-24';
const NEXT = '2026-12-25';

function open(source: V3Source, side: FusionTradeSide = 'FWD'): FusionPositionRow {
  const row = new FusionStrategyEngine().recordManualEntry({
    symbol: '588000.SH', name: '科创50 ETF', tradeDate: DAY, minuteIndex: 30,
    price: 100, side, nowMs: 1,
  });
  row.tracking = {
    v3Source: source, entryVwap: 100, peak: 100, peakAt: 30,
    probes: makeProbes(side === 'REV', 100, 100, source),
  };
  return row;
}

function point(minuteIndex: number, price: number): FusionBarPoint {
  return { minuteIndex, price, cumVolume: 1, cumTurnover: price, barTurnover: price };
}

function tick(
  row: FusionPositionRow, t: number, price: number, vwap = price, slope: number | null = null
) {
  return exitSignal(row, row.holdTradingDays ? NEXT : DAY, point(t, price),
    new Map([[119, point(119, 100)]]), vwap, 1, slope, false);
}

describe('V3-Bear 按开仓来源平仓', () => {
  it('普通双向止损 1.5%，修复仓仍为 2%，优先于均价线和强平', () => {
    expect(tick(open('A'), 31, 98.5)).toBe('STOP_LOSS');
    expect(tick(open('A', 'REV'), 31, 101.51)).toBe('REV_STOP_LOSS');
    for (const source of ['B', 'C'] as const) {
      const row = open(source);
      expect(tick(row, 31, 98.5)).toBeNull();
      row.holdTradingDays = 1;
      row.belowVwapCount = 4;
      expect(tick(row, 234, 98, 100)).toBe('STOP_LOSS');
    }
  });

  it('普通均价线需严格越过 0.25%，至少连续 6 分钟并等满 30 分钟', () => {
    const row = open('A');
    expect(tick(row, 53, 99.75, 100)).toBeNull();
    expect(row.belowVwapCount).toBe(0);
    for (let t = 54; t < 60; t++) expect(tick(row, t, 99.7, 100)).toBeNull();
    expect(row.tracking?.vwapThreshold).toBeUndefined();
    expect(tick(row, 60, 99.7, 100)).toBe('ACT15_T2_VWAP_BREAK');
    expect(row.tracking?.vwapThreshold).toBe(6);
  });

  it.each(['FWD', 'REV'] as const)('普通 %s 顺向首次锁定 40 分钟，重启和换日保留门槛', (side) => {
    const sign = side === 'FWD' ? 1 : -1;
    const row = open('A', side);
    for (let t = 55; t <= 60; t++) expect(tick(row, t, 100, 100 + sign)).toBeNull();
    expect(row.tracking?.vwapThreshold).toBe(40);
    const restored = structuredClone(row);
    restored.aboveVwapCount = restored.belowVwapCount = 0;
    restored.holdTradingDays = 1;
    restored.tracking!.probes = makeProbes(side === 'REV', 100, null, restored.tracking?.v3Source);
    for (let t = 0; t < 39; t++) expect(tick(restored, t, 100 - sign, 100)).toBeNull();
    expect(tick(restored, 39, 100 - sign, 100)).toBe(
      side === 'REV' ? 'REV_RECLAIM_VWAP' : 'ACT15_T2_VWAP_BREAK'
    );
  });

  it('低开修复顺向只等 5 分钟，急跌修复顺向仍等 15 分钟', () => {
    for (const source of ['B', 'C'] as const) {
      const row = open(source);
      const count = source === 'B' ? 5 : 15;
      for (let n = 1; n < count; n++) expect(tick(row, 40 + n, 100, 101)).toBeNull();
      expect(tick(row, 40 + count, 100, 101)).toBe('ACT15_T2_VWAP_BREAK');
      expect(row.tracking?.vwapThreshold).toBe(count);
    }
  });

  it('普通仅保留正 T 60 分钟二冲，两个修复仅保留 45 分钟二冲', () => {
    expect(makeProbes(true, 100, null, 'A')).toEqual([]);
    for (const source of ['A', 'B', 'C'] as const) {
      const row = open(source);
      const wait = source === 'A' ? 60 : 45;
      expect(row.tracking?.probes?.map(p => p.wait)).toEqual([wait]);
      expect(tick(row, 31, 99)).toBeNull();
      for (let t = 32; t < 32 + wait; t++) expect(tick(row, t, 99.9)).toBeNull();
      expect(tick(row, 32 + wait, 99.9)).toBe(wait === 60 ? 'ACT15_T1_NO_NEW_HIGH' : 'RETEST_45');
    }
  });

  it('仅普通仓参与午后量价退出，午休前最后一分钟作为极值', () => {
    expect(tick(open('A'), 119, 100, 100, -0.01)).toBeNull();
    expect(tick(open('A'), 120, 100, 100, -0.01)).toBe('ACT15_T3_VOL_STALL');
    expect(tick(open('A', 'REV'), 120, 100, 100, 0.01)).toBe('REV_T3_VOL_RECOVER');
    expect(tick(open('B'), 120, 100, 100, -0.01)).toBeNull();
    expect(tick(open('C'), 120, 100, 100, -0.01)).toBeNull();
  });

  it('反 T 从卖开价下跌 3% 后从低点反弹 0.8% 才触发回补', () => {
    const row = open('A', 'REV');
    expect(tick(row, 31, 97.01)).toBeNull();
    expect(tick(row, 32, 98)).toBeNull();
    expect(tick(row, 33, 97)).toBeNull();
    expect(tick(row, 34, 97.77)).toBeNull();
    expect(tick(row, 35, 97.776)).toBe('REV_DEEP_REBOUND');
  });

  it('普通仓 1.5% 激活，平高重置等待，跨午休满 30 分钟且回撤 2.5% 才触发', () => {
    const row = open('A');
    expect(tick(row, 80, 101.49)).toBeNull();
    expect(tick(row, 110, 98.9)).toBeNull();
    expect(tick(row, 111, 101.5)).toBeNull();
    expect(tick(row, 119, 101.5)).toBeNull();
    expect(tick(row, 148, 98.9)).toBeNull();
    expect(tick(row, 149, 99)).toBeNull();
    expect(tick(row, 150, 101.5 * 0.975)).toBe('TRAILING_DRAWDOWN');
  });

  it('两类修复保留原移动止盈，当天收盘不强平，次日 14:55 强平', () => {
    for (const source of ['B', 'C'] as const) {
      const row = open(source);
      expect(tick(row, 31, 100.5)).toBeNull();
      expect(tick(row, 46, 100.5 * 0.985)).toBe('TRAILING_DRAWDOWN');
      const overnight = open(source);
      expect(tick(overnight, 239, 100)).toBeNull();
      overnight.holdTradingDays = 1;
      expect(tick(overnight, 233, 100)).toBeNull();
      expect(tick(overnight, 234, 100)).toBe('NEXT_DAY_FORCE_T1');
    }
  });
});
