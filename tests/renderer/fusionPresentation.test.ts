import { describe, expect, it } from 'vitest';
import { buildEnergyChartOption } from '@renderer/detail/chartOption';
import {
  fusionAction,
  fusionChartMarkers,
  fusionEntryBlockHint,
  fusionMinuteClose,
  fusionPositionBadge,
  fusionSideState,
  fusionTimeline,
} from '@renderer/utils/fusion';
import { buildEnergyChartDataset } from '@shared/chartData';
import { SIMULATED_ALERT_PREFIX } from '@shared/constants';
import type {
  AlertEventRow,
  FusionAlertMeta,
  FusionSymbolLiveState,
  FusionTradeSide,
} from '@shared/types';

function event(side: FusionTradeSide, isEntry: boolean, minuteIndex: number): AlertEventRow {
  const buy = (side === 'FWD') === isEntry;
  return {
    id: minuteIndex, isRead: false,
    name: '科创50 ETF', symbol: '588000.SH', tradeDate: '2026-12-24', minuteIndex,
    eventType: buy ? 'FUSION_BUY' : 'FUSION_SELL',
    direction: null, slope: null, windowMultiple: null, cumRatio: null, message: '模拟成交',
    createdAt: 0,
    fusionMeta: {
      action: buy ? 'BUY' : 'SELL', preset: 'high_avg_ref', strategyId: 'fusion-12.28',
      tradeSide: side, isEntry, signalMinuteIndex: minuteIndex - 1, targetWeight: 0.3,
      triggerPrice: 1.318, vwap: 1.316, etfRoll5: 1.4, mktProjJumpYi5: 0.5,
      spreadPct: 0.5, exitReason: null, entryPrice: null, unrealizedPct: null,
      stopLossPrice: null, limitBlocked: false, ruleSummary: '', invalidation: '',
    },
  };
}

function live(side: FusionTradeSide): FusionSymbolLiveState {
  return {
    enabled: true, strategyId: 'fusion-12.28', inPosition: true, positionSide: side,
    availShares: side === 'REV' ? 0 : 1, frozenShares: 0, entryDate: '2026-12-24',
    entryPrice: side === 'REV' ? 1.32 : 1.318, holdTradingDays: 0, unrealizedPct: -0.5,
    stopLossPrice: null, vwap: 1.31, etfRoll5: 1.5, entriesToday: 1, revEntriesToday: 1,
    lastSignalAction: null, lastSignalReason: null, pendingExitReason: null, statusHint: '',
  };
}

describe('V3-Bear 展示', () => {
  it('区分普通、低开和急跌的成交来源及止损标签，个股反 T 不显示 ETF 前缀', () => {
    const trades = [event('REV', false, 90), event('FWD', true, 6), event('FWD', false, 30)];
    trades.forEach((e, i) => {
      e.symbol = '603986.SH';
      e.fusionMeta = {
        ...e.fusionMeta!, strategyId: 'v3-bear', preset: 'v3_bear', v3Source: (['A', 'B', 'C'] as const)[i],
      };
    });
    trades[0].fusionMeta!.exitReason = 'REV_STOP_LOSS';
    trades[2].fusionMeta!.exitReason = 'STOP_LOSS';
    const markers = fusionChartMarkers(trades, '603986.SH', trades[0].tradeDate);
    expect(markers.map(m => m.short)).toEqual(['B·反平', 'B·修复', 'S·急跌']);
    expect(markers.map(m => m.title)).toEqual([
      'V3-Bear · 反T买回', 'V3-Bear · 低开修复买入', 'V3-Bear · 急跌修复卖出',
    ]);
    expect(markers[0].reason).toContain('+1.5%');
    expect(markers[1].timeline).toBe('信号 09:36 · 模拟成交 09:37');
    expect(markers[2].reason).toContain('-2%');
  });

  it('持仓和在途信号按原来源显示，旧版个股持仓阻止切换后登记反 T', () => {
    const leg: FusionSymbolLiveState = {
      ...live('FWD'), strategyId: 'v3-bear', v3Source: 'C',
    };
    expect(fusionPositionBadge(leg, 'FWD', '588000.SH').text).toContain('急跌持仓');
    const wait = { ...leg, inPosition: false, positionSide: null };
    expect(fusionPositionBadge(wait, 'FWD', '588000.SH').text).toBe('急跌待买入');
    expect(fusionPositionBadge({ ...leg, v3Source: 'B' }, 'FWD', '588000.SH').title).toContain('V3-Bear · B 低开修复');
    const legacy: FusionSymbolLiveState = { ...live('FWD'), strategyId: 'stock_4249' };
    expect(fusionEntryBlockHint({ ...legacy, bySide: { FWD: legacy, REV: wait } }, 'REV')).toContain('已有持仓');
  });
});

describe('fusion-12.28 互斥版与历史成交呈现', () => {
  it('低开修复在买卖提醒和分时图保留同一标识，普通正 T 和历史交易仍按原方向呈现', () => {
    const buy = event('FWD', true, 3);
    const sell = event('FWD', false, 35);
    for (const e of [buy, sell]) {
      e.fusionMeta!.strategyId = 'fusion-12.28-mutex';
      e.fusionMeta!.gapRecovery = true;
    }
    sell.fusionMeta!.exitReason = 'SHRINK_BREAKOUT';
    const markers = fusionChartMarkers([buy, sell], buy.symbol, buy.tradeDate);
    expect(markers[0]).toMatchObject({
      title: '低开修复买入', gap: true, isEntry: true, isRev: false, short: 'B·修复',
      timeline: '信号 09:33 · 模拟成交 09:34',
    });
    expect(markers[1]).toMatchObject({
      title: '低开修复卖出', gap: true, isEntry: false, isRev: false, short: 'S·修复',
      timeline: '信号 10:05 · 模拟成交 10:06',
    });
    expect(markers[1].reason).toContain('缩量');
    expect(fusionAction({ ...buy.fusionMeta!, gapRecovery: false }, 'FUSION_BUY').short).toBe('B·正开');
    expect(fusionAction({ ...buy.fusionMeta!, strategyId: 'stock_4249' }, 'FUSION_BUY').short).toBe('B·正开');
    expect(fusionAction({ ...buy.fusionMeta!, tradeSide: 'REV' }, 'FUSION_SELL').short).toBe('S·反开');
  });

  it('低开修复待买、持有及待卖状态可从 HUD 和自选表徽标识别', () => {
    const state: FusionSymbolLiveState = {
      ...live('FWD'), strategyId: 'fusion-12.28-mutex', gapRecovery: true,
    };
    expect(fusionPositionBadge(
      { ...state, inPosition: false, positionSide: null, entryBlocked: true }, 'FWD', '588000.SH'
    ).text).toBe('低开待买入');
    expect(fusionPositionBadge(state, 'FWD', '588000.SH')).toMatchObject({
      title: expect.stringContaining('低开修复正 T #15470'),
      text: '低开持仓 -0.50%', tone: 'badge-down',
    });
    expect(fusionPositionBadge(
      { ...state, pendingExitReason: 'STOP_LOSS' }, 'FWD', '588000.SH'
    ).text).toBe('低开待卖出');
  });

  it('互斥版禁止重复登记和冻结底仓开仓，在途时展示策略禁开原因', () => {
    const FWD: FusionSymbolLiveState = {
      ...live('FWD'), strategyId: 'fusion-12.28-mutex', entryBlocked: true,
    };
    const REV: FusionSymbolLiveState = {
      ...FWD, inPosition: false, positionSide: null, revEntriesToday: 0,
      statusHint: '正 T 已占用底仓',
    };
    const state = { ...FWD, bySide: { FWD, REV } };
    expect(fusionEntryBlockHint(state, 'REV')).toBe('正 T 已占用底仓');
    expect(fusionEntryBlockHint(state, 'FWD')).toBe('');
    expect(fusionPositionBadge(REV, 'REV', '588000.SH').text).toBe('反T暂不可开');
    const frozen = { ...REV, availShares: 0, frozenShares: 1, statusHint: 'T+1冻结' };
    expect(fusionPositionBadge(frozen, 'REV', '588000.SH').text).toBe('反T已冻结');
    expect(fusionEntryBlockHint({ ...frozen, bySide: { REV: frozen } }, 'REV')).toBe('T+1冻结');
    const pending = { ...REV, statusHint: '等待模拟开仓' };
    expect(fusionEntryBlockHint({ ...pending, bySide: { REV: pending } }, 'REV')).toBe('等待模拟开仓');
    expect(fusionEntryBlockHint({ ...REV, entryBlocked: false }, 'FWD')).toBe('');
  });

  it('互斥版和历史独立版保留模拟成交 B/S 时间及方向', () => {
    const old = event('REV', true, 10);
    const updated = event('FWD', true, 20);
    updated.fusionMeta!.strategyId = 'fusion-12.28-mutex';
    const markers = fusionChartMarkers([old, updated], old.symbol, old.tradeDate);
    expect(markers.map(m => m.short)).toEqual(['S·反开', 'B·正开']);
    expect(markers.map(m => m.timeline)).toEqual([
      '信号 09:40 · 模拟成交 09:41', '信号 09:50 · 模拟成交 09:51',
    ]);
  });

  it('从旧单仓快照和独立快照提取正确方向，反 T 卖出底仓后仍然显示待回补', () => {
    const FWD = live('FWD');
    const REV = live('REV');
    expect(fusionSideState(REV, 'FWD')).toBeUndefined();
    expect(fusionSideState(REV, 'REV')).toBe(REV);
    const state = { ...FWD, bySide: { FWD, REV } };
    expect(fusionSideState(state, 'REV')?.entryPrice).toBe(1.32);
    expect(fusionSideState(state, 'FWD')?.entryPrice).toBe(1.318);
    expect(fusionEntryBlockHint(state, 'REV')).toBe('');
    expect(fusionEntryBlockHint(state, 'FWD')).toBe('');
    expect(fusionPositionBadge(REV, 'REV', '588000.SH')).toMatchObject({
      text: '反T待回补 -0.50%', tone: 'badge-down',
    });
    expect(fusionPositionBadge(
      { ...REV, pendingExitReason: 'REV_STOP_LOSS' }, 'REV', '588000.SH'
    ).text).toBe('反T待买回');
  });

  it('旧事件缺省正 T，旧反 T 可按卖开买平推断，不冒充新模拟成交', () => {
    const old: FusionAlertMeta = {
      ...event('REV', true, 10).fusionMeta!, strategyId: 'etf_dual_t_mutex',
      isEntry: undefined, targetWeight: undefined, signalMinuteIndex: undefined,
    };
    expect(fusionAction(old, 'FUSION_SELL')).toMatchObject({
      short: 'S·反开', simulatedFill: false, weight: '', isEntry: true,
    });
    expect(fusionAction(old, 'FUSION_BUY').short).toBe('B·反平');
    expect(fusionAction(null, 'FUSION_BUY').short).toBe('B·正开');
    expect(fusionAction(null, 'FUSION_SELL').short).toBe('S·正平');
  });

  it('区分分钟收盘信号和实际模拟成交，跨午休及跨日标签无误', () => {
    expect([0, 119, 120, 239].map(fusionMinuteClose)).toEqual(['09:31', '11:30', '13:01', '15:00']);
    const e = event('FWD', false, 120);
    expect(fusionTimeline(e.fusionMeta!, e)).toBe('信号 11:30 · 模拟成交 13:01');
    expect(fusionTimeline(
      { ...e.fusionMeta!, signalDate: '2026-12-23', signalMinuteIndex: 239 },
      { ...e, minuteIndex: 0 }
    )).toBe('信号 2026-12-23 15:00 · 模拟成交 09:31');
  });

  it('只在相符的标的与交易日标注有效买卖，排除测试、受阻和无效价格', () => {
    const e = event('FWD', true, 57);
    const events = [
      e, { ...e, symbol: '159915.SZ' }, { ...e, tradeDate: '2026-12-25' },
      { ...e, minuteIndex: 240 }, { ...e, message: SIMULATED_ALERT_PREFIX + e.message },
      { ...e, fusionMeta: { ...e.fusionMeta!, limitBlocked: true } },
      { ...e, fusionMeta: { ...e.fusionMeta!, triggerPrice: NaN } },
      { ...e, fusionMeta: null },
    ];
    expect(fusionChartMarkers(events, e.symbol, null)).toHaveLength(0);
    const markers = fusionChartMarkers(events, e.symbol, e.tradeDate);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ slotIndex: 58, short: 'B·正开', weight: '目标 30%' });
  });

  it('两个方向在同一时间成交，价格图和悬浮提示同时保留两个开平标记', () => {
    const events = [event('REV', true, 122), event('FWD', false, 122)];
    const { symbol, tradeDate } = events[0];
    const dataset = buildEnergyChartDataset({ market: null, alerts: [], symbol });
    dataset.priceSeries[123] = 1.318;
    const fusionMarkers = fusionChartMarkers(events, symbol, tradeDate);
    const option = buildEnergyChartOption({ ...dataset, fusionMarkers }) as {
      series: { name: string; markPoint?: { data: { label: { formatter: string; position: string } }[] } }[];
      tooltip: { formatter: (params: unknown) => string };
    };
    const points = option.series.find(s => s.name === dataset.priceSeriesName)?.markPoint?.data;
    expect(points?.map(p => p.label.formatter)).toEqual(['S·反开', 'S·正平']);
    expect(points?.map(p => p.label.position)).toEqual(['top', 'bottom']);
    const html = option.tooltip.formatter([{ axisValueIndex: 123 }]);
    expect(html).toContain('S·反开');
    expect(html).toContain('S·正平');
    expect(html).toContain('模拟成交 13:03');
    expect(html).not.toContain('快速放量');
  });
});
