import type { AlertEventRow, FusionAlertMeta, FusionSymbolLiveState, FusionTradeSide } from '../../../shared/types';
import { getFusionExitReasonLabel, getFusionSignalTitle, isFusionAlertEventType } from '../../../core/fusionStrategyEngine';
import { REPLAY_ALERT_PREFIX, SIMULATED_ALERT_PREFIX } from '../../../shared/constants';
import { formatPrice, formatSignedPct } from './format';

/** 旧快照只存一个方向，不能把同一笔仓位同时展示给正反两侧。 */
export function fusionSideState(
  state: FusionSymbolLiveState | null | undefined,
  side: FusionTradeSide
): FusionSymbolLiveState | undefined {
  if (!state) return;
  if (state.bySide) return state.bySide[side];
  return (state.positionSide ?? 'FWD') === side ? state : undefined;
}

/** 互斥只限制新登记。升级前遗留的持仓仍能按方向修正成本和清除。 */
export function fusionEntryBlockHint(
  state: FusionSymbolLiveState | null | undefined,
  side: FusionTradeSide
): string {
  const leg = fusionSideState(state, side);
  if (!state || leg?.inPosition || (state.strategyId === 'stock_4249' && !state.bySide?.REV)) return '';
  if (leg?.entryBlocked) return leg.statusHint || '暂不可开仓';
  if (fusionSideState(state, side === 'REV' ? 'FWD' : 'REV')?.inPosition) {
    return '另一方向已有持仓，不能重复开仓';
  }
  return leg?.availShares === 0 ? '没有可卖底仓，暂不能开仓' : '';
}

export function fusionPositionBadge(
  state: FusionSymbolLiveState,
  side: FusionTradeSide,
  symbol: string
) {
  const rev = side === 'REV';
  const legacyGap = !rev && state.gapRecovery && state.strategyId === 'fusion-12.28-mutex';
  const gap = legacyGap || state.v3Source === 'B';
  const name = rev ? '反T' : gap ? '低开' : state.v3Source === 'C' ? '急跌' : '正T';
  const pnl = state.unrealizedPct == null ? '' : formatSignedPct(state.unrealizedPct, 2);
  const title = [
    legacyGap && '低开修复正 T #15470 · 卖点 #4249 + D',
    state.strategyId === 'v3-bear' && 'V3-Bear',
    state.v3Source && state.v3Source + (state.v3Source === 'A' ? ' 普通' + name : ' ' + name + '修复'),
    state.statusHint,
    state.entryPrice != null && `开仓 ${state.entryDate ?? ''} ${formatPrice(state.entryPrice, symbol)}`,
    state.stopLossPrice != null && `${rev ? '防卖飞' : '止损'} ${formatPrice(state.stopLossPrice, symbol)}`,
    state.vwap != null && `均价 ${formatPrice(state.vwap, symbol)}`,
    state.etfRoll5 != null && `5m量比 ${state.etfRoll5.toFixed(2)}x`,
    state.pendingExitReason && getFusionExitReasonLabel(state.pendingExitReason, state.v3Source),
  ].filter(Boolean).join(' · ');
  if (state.pendingExitReason) {
    return { title, tone: 'badge-warn', text: name + (rev ? '待买回' : '待卖出') };
  }
  if (state.inPosition) {
    return {
      title,
      tone: state.unrealizedPct != null && state.unrealizedPct < 0 ? 'badge-down' : 'fusion-badge-hold',
      text: name + (rev ? '待回补' : '持仓') + (pnl ? ' ' + pnl : ''),
    };
  }
  const used = rev ? state.revEntriesToday : state.entriesToday;
  let text = '待机';
  if (!state.enabled) text = '已关闭';
  else if (legacyGap || state.v3Source) return { title, tone: 'badge-warn', text: name + (rev ? '待卖开' : '待买入') };
  else if (state.availShares === 0 && (state.frozenShares || state.strategyId === 'stock_4249')) text = '已冻结';
  else if (used) text = '今日已开';
  else if (state.entryBlocked) text = '暂不可开';
  else if (state.availShares === 0) text = '无底仓';
  return { title, tone: 'badge-muted', text: name + text };
}

/** 分时横轴以分钟起点标注，信号和模拟成交展示该分钟的收盘时刻。 */
export function fusionMinuteClose(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > 239) return '—';
  const minute = (index < 120 ? 9 * 60 + 31 : 13 * 60 + 1 - 120) + index;
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

export function fusionAction(meta: FusionAlertMeta | null | undefined, type: 'FUSION_BUY' | 'FUSION_SELL') {
  const isBuy = type === 'FUSION_BUY';
  const side = meta?.tradeSide ?? 'FWD';
  const isRev = side === 'REV';
  const isEntry = meta?.isEntry ?? (isRev ? !isBuy : isBuy);
  const bear = meta?.strategyId === 'v3-bear';
  const title = (bear ? 'V3-Bear · ' : '') + getFusionSignalTitle(meta, type);
  const gap = !isRev && (bear
    ? meta.v3Source === 'B'
    : meta?.gapRecovery === true && meta.strategyId === 'fusion-12.28-mutex');
  const sharpDrop = !isRev && bear && meta.v3Source === 'C';
  const label = sharpDrop ? '急跌' : gap ? '修复' : `${isRev ? '反' : '正'}${isEntry ? '开' : '平'}`;
  const short = `${isBuy ? 'B' : 'S'}·${label}`;
  const simulatedFill = !meta?.limitBlocked && (
    bear || meta?.strategyId === 'fusion-12.28-mutex' || meta?.strategyId === 'fusion-12.28' || meta?.strategyId === 'stock_4249'
  );
  const weight = meta?.targetWeight == null ? '' : `目标 ${Math.round(meta.targetWeight * 100)}%`;
  return { isBuy, isRev, isEntry, gap, sharpDrop, title, side, short, simulatedFill, weight };
}

export function fusionTimeline(meta: FusionAlertMeta, event: Pick<AlertEventRow, 'minuteIndex' | 'tradeDate'>) {
  const signalDay = meta.signalDate && meta.signalDate !== event.tradeDate ? meta.signalDate + ' ' : '';
  const signal = meta.signalMinuteIndex == null ? '' : `信号 ${signalDay}${fusionMinuteClose(meta.signalMinuteIndex)} · `;
  return `${signal}模拟成交 ${fusionMinuteClose(event.minuteIndex)}`;
}

export function fusionChartMarkers(
  events: readonly AlertEventRow[],
  symbol: string,
  tradeDate: string | null
) {
  return events.flatMap((event) => {
    const { eventType, minuteIndex, fusionMeta: meta } = event;
    if (!isFusionAlertEventType(eventType) || !meta || event.symbol !== symbol ||
        event.tradeDate !== tradeDate || event.message.startsWith(SIMULATED_ALERT_PREFIX) ||
        meta.limitBlocked || !Number.isInteger(minuteIndex) || minuteIndex < 0 || minuteIndex > 239 ||
        !Number.isFinite(meta.triggerPrice) || meta.triggerPrice <= 0) return [];
    const action = fusionAction(meta, eventType);
    const prefix = event.message.startsWith(REPLAY_ALERT_PREFIX) ? '回放 · ' : '';
    return [{
      slotIndex: minuteIndex + 1,
      price: meta.triggerPrice,
      ...action,
      timeline: prefix + (action.simulatedFill ? fusionTimeline(meta, event) : '历史触发'),
      reason: meta.exitReason ? getFusionExitReasonLabel(meta.exitReason, meta.v3Source) : '',
    }];
  });
}

export type FusionChartMarker = ReturnType<typeof fusionChartMarkers>[number];
