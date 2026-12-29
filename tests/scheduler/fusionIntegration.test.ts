import { afterEach, describe, expect, it } from 'vitest';
import { minuteIndexToLabel, shanghaiToTimestampMs } from '../../src/core/tradingClock';
import {
  DashboardStateBuilder,
  type DashboardBuildContext,
} from '../../src/main/scheduler/dashboardStateBuilder';
import { createSchedulerMarketStore } from '../../src/main/scheduler/schedulerHelpers';
import { MinuteBarAggregator } from '../../src/main/scheduler/minuteBarAggregator';
import { AppDatabase } from '../../src/main/storage/database';
import type { AlertEventInput, IntradayBarRow, QuoteSnapshot } from '../../src/shared/types';

const symbol = '588000.SH';
const tradeDate = '2026-12-28';
const prevDate = '2026-12-25';
let db: AppDatabase;
afterEach(() => db.close());

function prepare(last: 119 | 239) {
  db = new AppDatabase(':memory:');
  const store = createSchedulerMarketStore();
  const events: AlertEventInput[] = [];
  const builder = new DashboardStateBuilder({
    database: db,
    store,
    getPredictionProfile: () => null,
    isStopped: () => false,
    onAlertTriggered: (event) => {
      if (event.fusionMeta) events.push(event);
    },
  });
  const lunch = last === 119;
  const close = shanghaiToTimestampMs(tradeDate, lunch ? 11 : 15, lunch ? 30 : 0);
  const context: DashboardBuildContext = {
    mode: 'REPLAY',
    phase: lunch ? 'LUNCH_BREAK' : 'POST_MARKET',
    justClosedSession: true,
    nowMs: close + 3_000,
    displayTradeDate: tradeDate,
    prevTradeDate: prevDate,
    calendarSource: 'sqlite_cache',
    calendarDegraded: false,
    activeIntradayProvider: 'tencent',
    failoverStatus: {
      activeSnapshotProvider: 'tencent', configuredIntervalSec: 3, effectiveIntervalSec: 3,
      consecutiveFailures: 0, lastLatencyMs: 20, lastUpdatedAt: close + 2_000,
    },
    enabledCoreIndices: [],
    enabledOptionalIndices: [],
    watchlistItems: [{ symbol, name: symbol, alertEnabled: true, sortOrder: 0, customThresholdsJson: null }],
  };
  function snapshot(price: number, timestampMs: number, count: number): QuoteSnapshot {
    return {
      symbol, name: symbol, price, timestampMs, tradeDate, source: 'tencent',
      prevClose: 1, open: 1, high: 1, low: price, changeAmt: price - 1, changePct: (price - 1) * 100,
      turnover: count * 100_000, volumeShares: count * 100_000,
    };
  }
  const manual = { symbol, name: symbol, price: 1, tradeDate, nowMs: close - 150_000 };
  store.latestSnapshots.set(symbol, snapshot(1, manual.nowMs, last - 1));
  builder.recordManualFusionEntry({ ...manual, side: 'FWD' });
  // 倒数第二根跌幅超过 2%，此时应只登记卖出信号，等待本段最后一根成交。
  for (const code of [symbol, '000001.SH', '399106.SZ', '000852.SH', '000016.SH']) {
    function bars(day: string, count: number): IntradayBarRow[] {
      let cumTurnover = 0;
      return Array.from({ length: count }, (_, minuteIndex) => {
        const price = code === symbol && day === tradeDate && minuteIndex >= last - 1
          ? minuteIndex === last ? 0.965 : 0.97
          : 1;
        const barTurnover = price * 100_000;
        cumTurnover += barTurnover;
        return {
          symbol: code, tradeDate: day, minuteIndex, minuteStr: minuteIndexToLabel(minuteIndex),
          price, cumVolume: (minuteIndex + 1) * 100_000, barTurnover, cumTurnover, source: 'tencent',
        };
      });
    }
    store.prevBars.set(code, bars(prevDate, 240));
    store.todayBars.set(code, bars(tradeDate, last));
    store.latestSnapshots.set(code, {
      ...snapshot(code === symbol ? 0.97 : 1, close - 57_000, last), symbol: code,
    });
  }
  builder.buildDashboardState({
    ...context, mode: 'LIVE', phase: lunch ? 'MORNING_SESSION' : 'AFTERNOON_SESSION',
    nowMs: close - 57_000, justClosedSession: false,
    failoverStatus: { ...context.failoverStatus, lastUpdatedAt: close - 57_000 },
  });
  expect(events).toHaveLength(0);
  expect(db.getFusionPositions().find((row) => row.side === 'FWD')).toMatchObject({
    status: 'OPEN', pendingExitReason: 'STOP_LOSS', lastEvalMinuteIndex: last - 1,
  });
  for (const [code, series] of store.todayBars) {
    const price = code === symbol ? 0.965 : 1;
    const barTurnover = price * 100_000;
    const cumTurnover = series[last - 1].cumTurnover + barTurnover;
    series.push({
      symbol: code, tradeDate, minuteIndex: last, minuteStr: minuteIndexToLabel(last),
      price, cumVolume: (last + 1) * 100_000, cumTurnover, barTurnover, source: 'tencent',
    });
    store.latestSnapshots.set(code, {
      ...snapshot(price, close, last + 1), symbol: code, turnover: cumTurnover,
    });
  }
  return { builder, context, store, events, close };
}

describe('Fusion 分钟闭合与看板状态衔接', () => {
  it.each([
    { source: '正式开盘优先', open: 1.185, auction: 1.20, turnover: 20_000, buy: true },
    { source: '快照缺开盘时取成交竞价', open: 0, auction: 1.185, turnover: 20_000, buy: true },
    { source: '竞价无成交', open: 0, auction: 1.185, turnover: 0, buy: false },
    { source: '盘前预估不能作开盘价', open: 0, auction: 1.185, turnover: 20_000, early: true, buy: false },
    { source: '竞价不可覆盖有效的平开快照', open: 1.201, auction: 1.185, turnover: 20_000, buy: false },
    { source: '非当日快照', open: 1.185, auction: 1.185, turnover: 20_000, stale: true, buy: false },
  ])('#15470 在开盘前四分钟使用真实开盘锚点：$source', ({ open, auction, turnover, buy, early, stale }) => {
    db = new AppDatabase(':memory:');
    const store = createSchedulerMarketStore();
    const events: AlertEventInput[] = [];
    const options = {
      database: db, store, getPredictionProfile: () => null, isStopped: () => false,
      onAlertTriggered: (e: AlertEventInput) => { if (e.fusionMeta) events.push(e); },
    };
    const agg = new MinuteBarAggregator({ store, persistence: db });
    const stamp = (min: number) => shanghaiToTimestampMs(tradeDate, 9, min, 3);
    const snap: QuoteSnapshot = {
      symbol, name: symbol, tradeDate, timestampMs: stamp(early ? 24 : 26), source: 'tencent',
      prevClose: 1.201, open: auction, price: auction, high: auction, low: auction, changeAmt: 0,
      changePct: 0, turnover, volumeShares: 10_000,
    };
    agg.ingestSnapshots({
      snapshots: new Map([[symbol, snap]]), displayTradeDate: tradeDate,
      nowMs: stamp(26), phase: 'AUCTION_GAP',
    });
    const prices = [1.181, 1.184, 1.181, 1.180, 1.182];
    let cumTurnover = turnover;
    for (const [k, price] of prices.entries()) {
      const nowMs = stamp(30 + k);
      cumTurnover += price * 100_000;
      agg.ingestSnapshots({
        snapshots: new Map([[symbol, {
          ...snap, open, price, timestampMs: nowMs, tradeDate: stale ? prevDate : tradeDate,
          volumeShares: 10_000 + (k + 1) * 100_000, turnover: cumTurnover,
        }]]),
        displayTradeDate: tradeDate, nowMs, phase: 'MORNING_SESSION',
      });
      if (k < 3) continue;
      // 09:33 信号与 09:34 成交分属两次实例，验证持久化后的在途委托。
      const builder = new DashboardStateBuilder(options);
      builder.buildDashboardState({
        mode: 'LIVE', phase: 'MORNING_SESSION', nowMs, displayTradeDate: tradeDate, prevTradeDate: prevDate,
        calendarSource: 'sqlite_cache', calendarDegraded: false, activeIntradayProvider: 'tencent',
        failoverStatus: {
          activeSnapshotProvider: 'tencent', configuredIntervalSec: 3, effectiveIntervalSec: 3,
          consecutiveFailures: 0, lastLatencyMs: 20, lastUpdatedAt: nowMs,
        },
        enabledCoreIndices: [], enabledOptionalIndices: [],
        watchlistItems: [{ symbol, name: symbol, alertEnabled: true, sortOrder: 0, customThresholdsJson: null }],
      });
      if (k === 3) {
        expect(events).toHaveLength(0);
        expect(!!db.getFusionPositions().find((r) => r.side === 'FWD')?.tracking?.order?.gapRecovery).toBe(buy);
      }
    }
    if (!buy) {
      expect(events).toHaveLength(0);
      return;
    }
    expect(events).toMatchObject([{
      symbol, eventType: 'FUSION_BUY', minuteIndex: 3,
      fusionMeta: { gapRecovery: true, signalMinuteIndex: 2, isEntry: true, triggerPrice: 1.18 },
    }]);
  });

  it.each([119, 239] as const)('切段时只处理一次终态分钟 %i，普通复盘不推进持仓', (last) => {
    const { builder, context, events } = prepare(last);
    const before = db.getFusionPositions();
    builder.buildDashboardState({ ...context, justClosedSession: false });
    expect(db.getFusionPositions()).toEqual(before);
    expect(events).toHaveLength(0);
    const dash = builder.buildDashboardState(context);
    expect(dash.status.mode).toBe('REPLAY');
    expect(dash.fusion?.symbolStates[symbol].bySide?.FWD?.inPosition).toBe(false);
    expect(events).toMatchObject([{
      symbol, eventType: 'FUSION_SELL', tradeDate, minuteIndex: last,
      fusionMeta: { strategyId: 'fusion-12.28-mutex', tradeSide: 'FWD', isEntry: false, signalMinuteIndex: last - 1,
        triggerPrice: 0.965, exitReason: 'STOP_LOSS' },
    }]);
    builder.buildDashboardState(context);
    expect(events).toHaveLength(1);
    expect(db.getFusionPositions().find((row) => row.side === 'FWD')).toMatchObject({
      status: 'CLOSED', lastEvalMinuteIndex: last, frozenShares: 1, availShares: 0,
    });
  });

  it('失败、过期或缺失的终态快照不会成交', () => {
    const { builder, context, store, events, close } = prepare(239);
    const before = db.getFusionPositions();
    for (const invalid of [{ consecutiveFailures: 1 }, { lastUpdatedAt: close - 20_000 }]) {
      builder.buildDashboardState({ ...context, failoverStatus: { ...context.failoverStatus, ...invalid } });
    }
    const current = store.latestSnapshots.get(symbol)!;
    store.latestSnapshots.set(symbol, { ...current, timestampMs: close - 120_000 });
    builder.buildDashboardState(context);
    store.latestSnapshots.delete(symbol);
    builder.buildDashboardState(context);
    expect(events).toHaveLength(0);
    expect(db.getFusionPositions()).toEqual(before);
  });

  it.each([119, 239] as const)('切段 %i 的快照必须达到闭合时刻，慢轮询也只宽限 15 秒', (last) => {
    const { builder, context, store, events, close } = prepare(last);
    const quote = store.latestSnapshots.get(symbol)!;
    const before = db.getFusionPositions();
    // 同一根 K 线内的上一秒仍属于未闭合行情。
    store.latestSnapshots.set(symbol, { ...quote, timestampMs: close - 1_000 });
    builder.buildDashboardState(context);
    expect(db.getFusionPositions()).toEqual(before);
    store.latestSnapshots.set(symbol, quote);
    const status = {
      ...context.failoverStatus, effectiveIntervalSec: 15, configuredIntervalSec: 15, lastUpdatedAt: close,
    };
    builder.buildDashboardState({ ...context, nowMs: close + 15_001, failoverStatus: status });
    expect(db.getFusionPositions()).toEqual(before);
    expect(events).toHaveLength(0);
    builder.buildDashboardState({ ...context, nowMs: close + 15_002,
      failoverStatus: { ...status, lastUpdatedAt: close + 2 } });
    expect(events).toMatchObject([{ eventType: 'FUSION_SELL', minuteIndex: last }]);
  });

  it('正 T 止损在途时，冲突手工卖开会被拒绝，数据库记录保持原样', () => {
    const { builder, context, events, close } = prepare(119);
    const before = db.getFusionPositions();
    const register = () => builder.recordManualFusionEntry({
      symbol, name: symbol, tradeDate, price: 0.965, nowMs: close, side: 'REV',
    });
    expect(register).toThrow();
    expect(db.getFusionPositions()).toEqual(before);
    builder.resetAlertContextForDate(tradeDate);
    builder.buildDashboardState(context);
    expect(events).toHaveLength(1);
    expect(register).toThrow();
    const restored = builder.buildDashboardState({ ...context, justClosedSession: false });
    expect(restored.fusion?.symbolStates[symbol].bySide?.REV).toMatchObject({
      inPosition: false, availShares: 0, frozenShares: 1,
    });
  });

  it('尚未刷新看板时也须从数据库恢复未平仓，手工忽略后才释放给反方向', () => {
    const { store, close } = prepare(119);
    const fresh = new DashboardStateBuilder({
      database: db,
      store,
      getPredictionProfile: () => null,
      isStopped: () => false,
      onAlertTriggered: () => {},
    });
    const register = () => fresh.recordManualFusionEntry({
      symbol, name: symbol, tradeDate, price: 0.965, nowMs: close, side: 'REV',
    });
    expect(() => register()).toThrow();
    fresh.clearFusionPosition(symbol, close, 'FWD', true);
    expect(register()).toMatchObject({ side: 'REV', status: 'OPEN', availShares: 0 });
    expect(db.getFusionPositions().filter((row) => row.status === 'OPEN')).toMatchObject([{ side: 'REV' }]);
  });

  it('只纠正原方向的价格，另一只 ETF 可单独登记，与第一只分开恢复', () => {
    const { builder, context, close } = prepare(119);
    const other = '159915.SZ';
    builder.recordManualFusionEntry({ symbol, name: symbol, tradeDate, price: 0.993, nowMs: close, side: 'FWD' });
    builder.recordManualFusionEntry({ symbol: other, name: other, tradeDate, price: 2.2, nowMs: close, side: 'REV' });
    builder.resetAlertContextForDate(tradeDate);
    const view = builder.buildDashboardState({ ...context, justClosedSession: false });
    expect(view.fusion?.symbolStates[symbol].bySide?.FWD).toMatchObject({
      inPosition: true, entryPrice: 0.993, availShares: 1, frozenShares: 1, pendingExitReason: 'STOP_LOSS',
    });
    const opens = db.getFusionPositions().filter((p) => p.status === 'OPEN');
    expect(opens).toHaveLength(2);
    expect(opens.find((p) => p.symbol === other)).toMatchObject({ side: 'REV', entryPrice: 2.2 });
    builder.clearFusionPosition(symbol, close + 1_000, 'FWD');
    expect(db.getFusionPositions().filter((p) => p.status === 'OPEN')).toMatchObject([{ symbol: other, side: 'REV' }]);
  });

  it.each(['FWD', 'REV'] as const)('兼容升级前已双持仓，清除 %s 后另一方向仍可恢复', (side) => {
    const { builder, context, close } = prepare(119);
    const forward = db.getFusionPositions().find((row) => row.side === 'FWD')!;
    db.upsertFusionPosition({
      ...forward, side: 'REV', availShares: 0, frozenShares: 0, entriesTodayCount: 0, revEntriesTodayCount: 1,
      entryPrice: 0.965, pendingExitReason: null, tracking: { peak: 0.965 },
    });
    builder.resetAlertContextForDate(tradeDate);
    const other = side === 'FWD' ? 'REV' : 'FWD';
    const retained = db.getFusionPositions().find((row) => row.side === other)!;
    expect(retained.status).toBe('OPEN');
    builder.clearFusionPosition(symbol, close + 1_000, side);
    builder.resetAlertContextForDate(tradeDate);
    const view = builder.buildDashboardState({ ...context, justClosedSession: false });
    const states = view.fusion?.symbolStates[symbol].bySide;
    expect(states?.[side]?.inPosition).toBe(false);
    expect(states?.[other]?.inPosition).toBe(true);
    expect(db.getFusionPositions().find((row) => row.side === other)).toMatchObject({
      status: 'OPEN', pendingExitReason: retained.pendingExitReason, entryPrice: retained.entryPrice,
    });
    expect(db.getFusionPositions().find((row) => row.side === side)?.status).toBe('CLOSED');
  });

  it('恢复旧版冲突的挂单时，只执行正 T 平仓，不补发反 T 开仓告警', () => {
    const { builder, context, events } = prepare(119);
    const forward = db.getFusionPositions().find((row) => row.side === 'FWD')!;
    db.upsertFusionPosition({
      ...forward, side: 'REV', status: 'CLOSED', frozenShares: 0, entriesTodayCount: 0,
      entryDate: null, entryMinuteIndex: null, entryPrice: null, pendingExitReason: null,
      tracking: { order: { date: tradeDate, minute: 118, summary: '反 T 卖开' } },
    });
    builder.resetAlertContextForDate(tradeDate);
    builder.buildDashboardState(context);
    expect(events).toMatchObject([
      { eventType: 'FUSION_SELL', minuteIndex: 119, fusionMeta: { tradeSide: 'FWD', isEntry: false } },
    ]);
    db.insertAlertEvent(events[0]);
    builder.resetAlertContextForDate(tradeDate);
    builder.buildDashboardState(context);
    expect(events).toHaveLength(1);
    expect(db.getTriggeredRuleKeys(tradeDate)).toHaveLength(1);
    expect(db.getFusionPositions().some((row) => row.tracking?.order)).toBe(false);
  });
});
