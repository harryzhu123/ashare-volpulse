/** 已闭合分钟产生信号，下一分钟起模拟成交。同一标的正反 T 共用一份底仓，无下单接口。 */
import { dayExtreme, exitSignal, makeProbes, minuteVolume } from './fusionPosition';
import { V3_BEAR } from './v3Bear';
import { isAShareStockSymbol, isExchangeFundSymbol } from '../shared/constants';
import type {
  AlertEventInput,
  AlertEventType,
  CollectorMode,
  FusionAlertMeta,
  FusionExitReason,
  FusionMarketFilterMode,
  FusionOvernightGate,
  FusionPositionRow,
  FusionSignalTime,
  FusionStrategyConfig,
  FusionStrategyId,
  FusionStrategyPreset,
  FusionSymbolLiveState,
  FusionTradeSide,
  V3Source,
} from '../shared/types';
import {
  DEFAULT_PREDICTION_PRIOR_STRENGTH,
  type IntradayPredictionProfile,
  type MinuteTurnoverPoint,
} from './energyEngine';
import { LAST_MINUTE_INDEX, type MarketPhase } from './tradingClock';

/** 保留原有默认规则。V3-Bear 通过设置显式选择。 */
export const DEFAULT_FUSION_STRATEGY_CONFIG: FusionStrategyConfig = {
  enabled: true,
  popupWindowEnabled: true,
  preset: 'high_avg_ref',
  etfW: 5,
  etfShrinkL: 10,
  etfShrinkTh: 0.95,
  etfExpandTh: 1.35,
  etfTurnDelta: 0.25,
  etfSpikeCap: 3.5,
  mktFilterMode: 'proj_rising',
  mktFilterTh: 0,
  vwapProx: 0.002,
  maxVwapDist: 0.015,
  antiKnife: true,
  sessionStartBar: 14,
  sessionEndBar: 210,
  rl2: true,
  rl2Band: 0.25,
  rl2Shrink: -0.1,
  maxEntriesPerDay: 1,
  d1Grace: 15,
  d2Grace: 10,
  vwapBuf: 0.002,
  vwapConfirm: 5,
  tWait: 60,
  pbPct: 0.005,
  nearHighPct: 0.002,
  brkEps: 0.001,
  shrinkExitThresh: 1.0,
  enableR1D2: true,
  r1D2Slope: -0.01,
  stopLoss: -0.02,
  maxHoldDays: 1,
  overnightGate: 'always',
  enforceLimits: true,
  etfReverseEnabled: true,
  revShrinkTh: 0.95,
  revExpandTh: 1.35,
  revTurnDelta: 0.25,
  revSpikeCap: 3.5,
  revMktTh: 0,
  revVwapProx: 0.002,
  revMaxVwapDist: 0.015,
  revRl2BullBand: 0.25,
  revRl2BullExpand: 0.1,
  revStopLoss: -0.02,
  revD1Grace: 15,
  revD2Grace: 10,
  revVwapBuf: 0.002,
  revVwapConfirm: 5,
  revTWait: 60,
  revPbPct: 0.005,
  revNearLowPct: 0.002,
  revBrkEps: 0.001,
  revShrinkExitThresh: 1.0,
  revT3Slope: 0.01,
  revMaxHoldDays: 1,
};

/** 低回撤备选配置（fusion_same_freq，同步收敛反 T 端缓冲与观察窗） */
export const FUSION_SAME_FREQ_CONFIG: FusionStrategyConfig = {
  ...DEFAULT_FUSION_STRATEGY_CONFIG,
  preset: 'same_freq',
  d1Grace: 15,
  d2Grace: 10,
  vwapBuf: 0.001,
  vwapConfirm: 5,
  tWait: 45,
  overnightGate: 'always',
  revD1Grace: 15,
  revD2Grace: 10,
  revVwapBuf: 0.001,
  revVwapConfirm: 5,
  revTWait: 45,
};

export interface FusionBarPoint {
  readonly minuteIndex: number;
  readonly price: number;
  readonly cumVolume: number;
  readonly cumTurnover: number;
  readonly barTurnover: number | null;
  readonly barVolume?: number | null;
  readonly vwap?: number | null;
}

export interface FusionMarketContextInput {
  readonly todayBars: readonly MinuteTurnoverPoint[];
  readonly prevBars: readonly MinuteTurnoverPoint[];
  readonly prevFullDayTurnover: number | null;
  readonly predictionProfile: IntradayPredictionProfile | null;
  readonly baseline5dBars: readonly MinuteTurnoverPoint[] | null;
  readonly csi1000ChangePct: number | null;
  readonly sse50ChangePct: number | null;
  readonly minuteIndex: number | null;
  readonly currentTodayCumTurnover: number | null;
  readonly config: FusionStrategyConfig;
}

export interface FusionMarketContext {
  readonly source: '10d_profile' | 'prev_day_fallback' | 'unavailable';
  readonly spreadPct: number | null;
  readonly rl2Blocked: boolean;
  readonly revRl2BullBlocked: boolean;
  readonly mktCumPctPrev: number | null;
  readonly mktProjJumpYi5: number | null;
  readonly mktCumSlope5d: number | null;
}

export interface FusionSymbolEvaluationInput {
  /** 昨日 15:00 原始收盘，与当日行情给出的除权参考前收分别传入。 */
  readonly previousCloseBar?: { tradeDate: string; price: number } | null;
  /** 当日正式开盘价。缺失时跳过两类修复。 */
  readonly openPrice?: number | null;
  readonly symbol: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly snapshotValid: boolean;
  readonly price: number | null;
  readonly prevClose: number | null;
  readonly minuteIndex: number | null;
  readonly cumVolume: number | null;
  readonly cumTurnover: number | null;
  readonly todayBars: readonly FusionBarPoint[];
  /** 旧调用方兼容字段。fusion-12.28 固定关闭 MA60 过滤。 */
  readonly revBlockedByMa60?: boolean;
}

export interface FusionEvaluationBatchInput {
  readonly mode: CollectorMode;
  readonly phase: MarketPhase;
  readonly tradeDate: string | null;
  readonly timestampMs: number;
  readonly globalStale: boolean;
  /** 仅离线回放最后一日用于结清统计。 */
  readonly forceFinal?: boolean;
  readonly marketContext: FusionMarketContext;
  readonly marketAt?: (minute: number) => FusionMarketContext;
  readonly symbols: readonly FusionSymbolEvaluationInput[];
}

export interface FusionEvaluationBatchResult {
  readonly triggeredEvents: AlertEventInput[];
  readonly changedPositions: FusionPositionRow[];
  readonly symbolStates: Record<string, FusionSymbolLiveState>;
}

/** 旧版按品种分流，V3-Bear 对个股与 ETF 使用相同的双向互斥组合。 */
export function resolveFusionSymbolStrategy(
  symbol: string | null | undefined, preset?: FusionStrategyPreset
): FusionStrategyId | null {
  if (!symbol) return null;
  const normalized = symbol.trim().toUpperCase();
  if (isExchangeFundSymbol(normalized)) return preset === 'v3_bear' ? 'v3-bear' : 'fusion-12.28-mutex';
  if (isAShareStockSymbol(normalized)) return preset === 'v3_bear' ? 'v3-bear' : 'stock_4249';
  return null;
}

/** 精确判断是否为 Fusion 做 T 告警事件 */
export function isFusionAlertEventType(
  eventType: AlertEventType | null | undefined
): eventType is 'FUSION_BUY' | 'FUSION_SELL' {
  return eventType === 'FUSION_BUY' || eventType === 'FUSION_SELL';
}

/** 获取 Fusion 信号标题（区分正 T 买卖与 ETF 反 T 卖开/买回） */
export function getFusionSignalTitle(
  meta: Pick<FusionAlertMeta, 'tradeSide' | 'isEntry' | 'strategyId' | 'gapRecovery' | 'v3Source'> | null | undefined,
  eventType: AlertEventType
): string {
  if (meta?.tradeSide === 'REV') {
    const isRevOpen =
      typeof meta.isEntry === 'boolean' ? meta.isEntry : eventType === 'FUSION_SELL';
    const prefix = meta.strategyId === 'v3-bear' ? '' : 'ETF';
    return prefix + (isRevOpen ? '反T卖开' : '反T买回');
  }
  if (meta?.strategyId === 'v3-bear') {
    const label = meta.v3Source === 'B' ? '低开修复' : meta.v3Source === 'C' ? '急跌修复' : '普通正T';
    return label + (eventType === 'FUSION_BUY' ? '买入' : '卖出');
  }
  if (meta?.gapRecovery && meta.strategyId === 'fusion-12.28-mutex') {
    return eventType === 'FUSION_BUY' ? '低开修复买入' : '低开修复卖出';
  }
  if (meta?.strategyId === 'fusion-12.28' || meta?.strategyId === 'fusion-12.28-mutex' || meta?.strategyId === 'stock_4249') {
    return eventType === 'FUSION_BUY' ? '正T买入' : '正T卖出';
  }
  return eventType === 'FUSION_BUY' ? '做T买入' : '做T卖出';
}

/** 获取 Fusion 出场原因的简体中文可读标签 */
export function getFusionExitReasonLabel(reason: FusionExitReason | null | undefined, source?: V3Source): string {
  if (source === 'A') {
    switch (reason) {
      case 'TRAILING_DRAWDOWN': return '高点满30分钟后回落2.5%';
      case 'REV_DEEP_REBOUND': return '反T·下跌3%后反弹0.8%';
      case 'STOP_LOSS': return '硬止损(-1.5%)';
      case 'REV_STOP_LOSS': return '反T防卖飞止损(+1.5%)';
      case 'ACT15_T1_NO_NEW_HIGH': return '60分钟二冲缩量未破前高';
    }
  }
  switch (reason) {
    case 'RETEST_45':
      return '45分钟二冲缩量未破前高';
    case 'TRAILING_DRAWDOWN':
      return '高点满15分钟后回落1.5%';
    case 'SHRINK_BREAKOUT':
      return '缩量新高后连续3分钟回落';
    case 'REV_DEEP_REBOUND':
      return '反T·下跌3.5%后反弹0.4%';
    case 'STOP_LOSS':
      return '硬止损(-2%)';
    case 'ACT15_T2_VWAP_BREAK':
      return 'T2·破均价线';
    case 'ACT15_T1_NO_NEW_HIGH':
      return 'T1·二次冲高缩量未新高';
    case 'ACT15_T3_VOL_STALL':
      return 'T3·午后量能失速';
    case 'NEXT_DAY_FORCE_T1':
      return '次日14:55强平(T+1)';
    case 'EOD_FORCE_T0':
      return '尾盘强平(T0)';
    case 'EOD_GATE_EXIT':
      return '尾盘未站上均价线';
    case 'REV_STOP_LOSS':
      return '反T防卖飞止损(+2%)';
    case 'REV_RECLAIM_VWAP':
      return '反T·站回均价线';
    case 'REV_T1_NO_NEW_LOW':
      return '反T·二次回踩缩量未新低';
    case 'REV_T3_VOL_RECOVER':
      return '反T·午后量能回暖接回';
    case 'REV_NEXT_DAY_FORCE_T1':
      return '反T次日14:55强买(T+1)';
    case 'REV_EOD_FORCE_T0':
      return '反T尾盘强买(T0)';
    default:
      return '做T平仓';
  }
}

function clampNum(raw: unknown, min: number, max: number, fallback: number, digits = 4): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const clamped = Math.max(min, Math.min(max, raw));
  const factor = 10 ** digits;
  return Math.round(clamped * factor) / factor;
}

/** 根据预设名生成基础策略配置 */
export function getFusionPresetConfig(preset: FusionStrategyPreset): FusionStrategyConfig {
  if (preset === 'v3_bear') {
    const { volume, exit } = V3_BEAR;
    return {
      ...DEFAULT_FUSION_STRATEGY_CONFIG, preset,
      etfExpandTh: 0, revExpandTh: volume.reverse_min,
      etfShrinkTh: volume.prior_max, revShrinkTh: volume.prior_max,
      etfSpikeCap: volume.cap, revSpikeCap: volume.cap,
      etfTurnDelta: volume.min_increase, revTurnDelta: volume.min_increase,
      stopLoss: -exit.stop_bp / 10000, revStopLoss: -exit.stop_bp / 10000,
      vwapBuf: exit.vwap_buffer_bp / 10000, revVwapBuf: exit.vwap_buffer_bp / 10000,
      vwapConfirm: exit.confirmations, revVwapConfirm: exit.confirmations,
      d1Grace: exit.grace, revD1Grace: exit.grace,
      maxVwapDist: V3_BEAR.forward.max_distance_bp / 10000,
      mktFilterTh: V3_BEAR.forward.min_projection_yi, revMktTh: -V3_BEAR.reverse.min_projection_yi,
      sessionStartBar: 24,
    };
  }
  return preset === 'same_freq'
    ? { ...FUSION_SAME_FREQ_CONFIG }
    : { ...DEFAULT_FUSION_STRATEGY_CONFIG };
}

/** 校验并规范化 FusionStrategyConfig */
export function sanitizeFusionStrategyConfig(
  raw: Partial<FusionStrategyConfig> | null | undefined,
  base: FusionStrategyConfig = DEFAULT_FUSION_STRATEGY_CONFIG
): FusionStrategyConfig {
  const src = raw ?? {};
  const preset: FusionStrategyPreset =
    src.preset === 'v3_bear' || src.preset === 'same_freq' || src.preset === 'high_avg_ref' ? src.preset : base.preset;
  if (preset === 'v3_bear') {
    return {
      ...getFusionPresetConfig(preset),
      enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
      popupWindowEnabled: typeof src.popupWindowEnabled === 'boolean' ? src.popupWindowEnabled : base.popupWindowEnabled,
      etfReverseEnabled: typeof src.etfReverseEnabled === 'boolean' ? src.etfReverseEnabled : base.etfReverseEnabled,
    };
  }
  const mktFilterMode: FusionMarketFilterMode =
    src.mktFilterMode === 'proj_rising' ||
    src.mktFilterMode === 'not_shrinking_hard' ||
    src.mktFilterMode === 'none'
      ? src.mktFilterMode
      : base.mktFilterMode;
  const overnightGate: FusionOvernightGate =
    src.overnightGate === 'always' || src.overnightGate === 'above_vwap'
      ? src.overnightGate
      : base.overnightGate;

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    popupWindowEnabled:
      typeof src.popupWindowEnabled === 'boolean'
        ? src.popupWindowEnabled
        : base.popupWindowEnabled,
    preset,
    etfW: Math.round(clampNum(src.etfW, 2, 15, base.etfW, 0)),
    etfShrinkL: Math.round(clampNum(src.etfShrinkL, 3, 30, base.etfShrinkL, 0)),
    etfShrinkTh: clampNum(src.etfShrinkTh, 0.3, 1.5, base.etfShrinkTh, 3),
    etfExpandTh: clampNum(src.etfExpandTh, 1.0, 5.0, base.etfExpandTh, 3),
    etfTurnDelta: clampNum(src.etfTurnDelta, 0.05, 2.0, base.etfTurnDelta, 3),
    etfSpikeCap: clampNum(src.etfSpikeCap, 1.5, 10.0, base.etfSpikeCap, 2),
    mktFilterMode,
    mktFilterTh: clampNum(src.mktFilterTh, -5000, 5000, base.mktFilterTh, 2),
    vwapProx: clampNum(src.vwapProx, 0, 0.03, base.vwapProx, 4),
    maxVwapDist: clampNum(src.maxVwapDist, 0.002, 0.08, base.maxVwapDist, 4),
    antiKnife: typeof src.antiKnife === 'boolean' ? src.antiKnife : base.antiKnife,
    sessionStartBar: Math.round(clampNum(src.sessionStartBar, 0, 200, base.sessionStartBar, 0)),
    sessionEndBar: Math.round(clampNum(src.sessionEndBar, 30, 239, base.sessionEndBar, 0)),
    rl2: typeof src.rl2 === 'boolean' ? src.rl2 : base.rl2,
    rl2Band: clampNum(src.rl2Band, 0.05, 2.0, base.rl2Band, 3),
    rl2Shrink: clampNum(src.rl2Shrink, -0.8, 0.2, base.rl2Shrink, 3),
    maxEntriesPerDay: Math.round(clampNum(src.maxEntriesPerDay, 1, 5, base.maxEntriesPerDay, 0)),
    d1Grace: Math.round(clampNum(src.d1Grace, 0, 60, base.d1Grace, 0)),
    d2Grace: Math.round(clampNum(src.d2Grace, 0, 60, base.d2Grace, 0)),
    vwapBuf: clampNum(src.vwapBuf, 0, 0.02, base.vwapBuf, 4),
    vwapConfirm: Math.round(clampNum(src.vwapConfirm, 1, 30, base.vwapConfirm, 0)),
    tWait: Math.round(clampNum(src.tWait, 5, 180, base.tWait, 0)),
    pbPct: clampNum(src.pbPct, 0.001, 0.05, base.pbPct, 4),
    nearHighPct: clampNum(src.nearHighPct, 0, 0.02, base.nearHighPct, 4),
    brkEps: clampNum(src.brkEps, 0, 0.02, base.brkEps, 4),
    shrinkExitThresh: clampNum(src.shrinkExitThresh, 0.3, 2.0, base.shrinkExitThresh, 3),
    enableR1D2: typeof src.enableR1D2 === 'boolean' ? src.enableR1D2 : base.enableR1D2,
    r1D2Slope: clampNum(src.r1D2Slope, -0.5, 0.1, base.r1D2Slope, 4),
    stopLoss: clampNum(src.stopLoss, -0.15, -0.005, base.stopLoss, 4),
    maxHoldDays: Math.round(clampNum(src.maxHoldDays, 0, 5, base.maxHoldDays, 0)),
    overnightGate,
    enforceLimits: typeof src.enforceLimits === 'boolean' ? src.enforceLimits : base.enforceLimits,
    etfReverseEnabled:
      typeof src.etfReverseEnabled === 'boolean'
        ? src.etfReverseEnabled
        : base.etfReverseEnabled,
    revShrinkTh: clampNum(src.revShrinkTh, 0.3, 1.5, base.revShrinkTh, 3),
    revExpandTh: clampNum(src.revExpandTh, 1.0, 5.0, base.revExpandTh, 3),
    revTurnDelta: clampNum(src.revTurnDelta, 0.05, 2.0, base.revTurnDelta, 3),
    revSpikeCap: clampNum(src.revSpikeCap, 1.5, 10.0, base.revSpikeCap, 2),
    revMktTh: clampNum(src.revMktTh, -5000, 5000, base.revMktTh, 2),
    revVwapProx: clampNum(src.revVwapProx, 0, 0.03, base.revVwapProx, 4),
    revMaxVwapDist: clampNum(src.revMaxVwapDist, 0.002, 0.08, base.revMaxVwapDist, 4),
    revRl2BullBand: clampNum(src.revRl2BullBand, 0.05, 2.0, base.revRl2BullBand, 3),
    revRl2BullExpand: clampNum(src.revRl2BullExpand, -0.2, 0.8, base.revRl2BullExpand, 3),
    revStopLoss: clampNum(src.revStopLoss, -0.15, -0.005, base.revStopLoss, 4),
    revD1Grace: Math.round(clampNum(src.revD1Grace, 0, 60, base.revD1Grace, 0)),
    revD2Grace: Math.round(clampNum(src.revD2Grace, 0, 60, base.revD2Grace, 0)),
    revVwapBuf: clampNum(src.revVwapBuf, 0, 0.02, base.revVwapBuf, 4),
    revVwapConfirm: Math.round(clampNum(src.revVwapConfirm, 1, 30, base.revVwapConfirm, 0)),
    revTWait: Math.round(clampNum(src.revTWait, 5, 180, base.revTWait, 0)),
    revPbPct: clampNum(src.revPbPct, 0.001, 0.05, base.revPbPct, 4),
    revNearLowPct: clampNum(src.revNearLowPct, 0, 0.02, base.revNearLowPct, 4),
    revBrkEps: clampNum(src.revBrkEps, 0, 0.02, base.revBrkEps, 4),
    revShrinkExitThresh: clampNum(src.revShrinkExitThresh, 0.3, 2.0, base.revShrinkExitThresh, 3),
    revT3Slope: clampNum(src.revT3Slope, -0.1, 0.5, base.revT3Slope, 4),
    revMaxHoldDays: Math.round(clampNum(src.revMaxHoldDays, 0, 5, base.revMaxHoldDays, 0)),
  };
}

/**
 * 纯 JS 十进制 ROUND_HALF_UP 四舍五入（规避 JS 浮点 1.005.toFixed(2) === "1.00" 陷阱）
 */
export function roundHalfUp(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  const negative = value < 0;
  const absStr = Math.abs(value).toFixed(Math.max(decimals + 8, 12));
  const [intPart, fracPart = ''] = absStr.split('.');
  const scale = Math.max(0, Math.floor(decimals));
  const paddedFrac = fracPart.padEnd(scale + 1, '0');
  const keepDigits = intPart + paddedFrac.slice(0, scale);
  const nextDigit = Number(paddedFrac[scale] ?? '0');
  let scaled = BigInt(keepDigits);
  if (nextDigit >= 5) {
    scaled += 1n;
  }
  const factor = 10 ** scale;
  const result = Number(scaled) / factor;
  return negative ? -result : result;
}

const TWENTY_PCT_PREFIX_RE = /^(300|301|302|688|689|588|589|159915|159949|159952|159977)/;

/**
 * 计算单日涨跌停价（ROUND_HALF_UP）：
 * - ETF 保留 3 位小数，股票保留 2 位小数
 * - 创业板/科创板股票与科创/创业板 ETF 用 ±20%，其余主板与常规 ETF 用 ±10%
 */
export function computeAshareLimitPrices(
  symbol: string,
  prevClose: number | null | undefined
): { limitUp: number | null; limitDown: number | null; decimals: number; pct: number } {
  const normalized = symbol.trim().toUpperCase();
  const isEtf = isExchangeFundSymbol(normalized);
  const decimals = isEtf ? 3 : 2;
  const ticker = normalized.slice(0, 6);
  const pct = TWENTY_PCT_PREFIX_RE.test(ticker) ? 0.2 : 0.1;

  if (typeof prevClose !== 'number' || !Number.isFinite(prevClose) || prevClose <= 0) {
    return { limitUp: null, limitDown: null, decimals, pct };
  }

  const pc = roundHalfUp(prevClose, decimals);
  return {
    limitUp: roundHalfUp(pc * (1 + pct), decimals),
    limitDown: roundHalfUp(pc * (1 - pct), decimals),
    decimals,
    pct,
  };
}

/**
 * 计算分时累计均价线 VWAP = 累计成交额(元) / 累计成交量(股)。
 * 对异常源数据加 [0.7 * price, 1.3 * price] 保护，防止脏数据伪造信号。
 */
export function computeBarVwap(
  price: number | null | undefined,
  cumTurnover: number | null | undefined,
  cumVolumeShares: number | null | undefined
): number | null {
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price <= 0 ||
    typeof cumTurnover !== 'number' ||
    !Number.isFinite(cumTurnover) ||
    cumTurnover <= 0 ||
    typeof cumVolumeShares !== 'number' ||
    !Number.isFinite(cumVolumeShares) ||
    cumVolumeShares <= 0
  ) {
    return null;
  }
  const vwap = cumTurnover / cumVolumeShares;
  if (!Number.isFinite(vwap) || vwap < price * 0.7 || vwap > price * 1.3) {
    return null;
  }
  return vwap;
}

/** 格式化标的价格（ETF 保留 3 位，股票保留 2 位） */
export function formatFusionPrice(price: number | null | undefined, symbol: string): string {
  if (typeof price !== 'number' || !Number.isFinite(price)) return '—';
  const digits = isExchangeFundSymbol(symbol.trim().toUpperCase()) ? 3 : 2;
  return price.toFixed(digits);
}

/**
 * 计算标的自有 w 分钟滚动量比序列（严格对齐 scripts/fusion_high_avg_ref.py）：
 * e_mean[t] = mean(barTurnover[t-w+1..t])
 * e_base[t] = mean(barTurnover[t-4*w+1..t-w])  (即之前 3*w 分钟均值)
 * roll[t] = e_mean[t] / e_base[t]
 * 若窗口内任一分钟缺失或 barTurnover 为 null，该点严格置 null，绝不补零。
 */
export function computeEtfRoll5Series(
  bars: readonly FusionBarPoint[],
  w = 5
): Map<number, number> {
  const result = new Map<number, number>();
  const win = Math.max(2, Math.floor(w));
  const baseWin = 3 * win;
  const totalNeed = 4 * win;
  const byMinute = new Map<number, number>();

  for (const b of bars) {
    if (
      b.minuteIndex >= 0 &&
      b.minuteIndex < 240 &&
      typeof b.barTurnover === 'number' &&
      Number.isFinite(b.barTurnover) &&
      b.barTurnover >= 0
    ) {
      byMinute.set(b.minuteIndex, b.barTurnover);
    }
  }

  for (let t = totalNeed - 1; t < 240; t++) {
    let recentSum = 0;
    let valid = true;
    for (let k = t - win + 1; k <= t; k++) {
      const val = byMinute.get(k);
      if (val === undefined) {
        valid = false;
        break;
      }
      recentSum += val;
    }
    if (!valid) continue;

    let baseSum = 0;
    for (let k = t - totalNeed + 1; k <= t - win; k++) {
      const val = byMinute.get(k);
      if (val === undefined) {
        valid = false;
        break;
      }
      baseSum += val;
    }
    if (!valid) continue;

    const eMean = recentSum / win;
    const eBase = baseSum / baseWin;
    if (eBase > 1e-9) {
      result.set(t, eMean / eBase);
    }
  }

  return result;
}

function buildMinuteTurnoverMap(series: readonly MinuteTurnoverPoint[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const pt of series) {
    if (
      pt.minuteIndex >= 0 &&
      pt.minuteIndex < 240 &&
      Number.isFinite(pt.cumTurnover) &&
      pt.cumTurnover >= 0
    ) {
      map.set(pt.minuteIndex, pt.cumTurnover);
    }
  }
  return map;
}

/**
 * 计算两市大盘因果过滤上下文（000001.SH + 399106.SZ + 中证1000-上证50）。
 */
export function computeMarketFusionContext(input: FusionMarketContextInput): FusionMarketContext {
  const {
    todayBars,
    prevBars,
    prevFullDayTurnover,
    predictionProfile,
    baseline5dBars,
    csi1000ChangePct,
    sse50ChangePct,
    minuteIndex,
    currentTodayCumTurnover,
    config,
  } = input;

  const spreadPct =
    typeof csi1000ChangePct === 'number' &&
    Number.isFinite(csi1000ChangePct) &&
    typeof sse50ChangePct === 'number' &&
    Number.isFinite(sse50ChangePct)
      ? csi1000ChangePct - sse50ChangePct
      : null;

  if (minuteIndex === null || minuteIndex < 0 || minuteIndex >= 240) {
    return {
      source: 'unavailable',
      spreadPct,
      rl2Blocked: false,
      revRl2BullBlocked: false,
      mktCumPctPrev: null,
      mktProjJumpYi5: null,
      mktCumSlope5d: null,
    };
  }

  const todayMap = buildMinuteTurnoverMap(todayBars);
  if (
    typeof currentTodayCumTurnover === 'number' &&
    Number.isFinite(currentTodayCumTurnover) &&
    currentTodayCumTurnover >= 0
  ) {
    todayMap.set(minuteIndex, currentTodayCumTurnover);
  }
  const prevMap = buildMinuteTurnoverMap(prevBars);
  const base5dMap = baseline5dBars ? buildMinuteTurnoverMap(baseline5dBars) : null;

  const resolvedPrevFull =
    typeof prevFullDayTurnover === 'number' && Number.isFinite(prevFullDayTurnover) && prevFullDayTurnover > 0
      ? prevFullDayTurnover
      : (prevMap.get(239) ?? null);

  const curCum = todayMap.get(minuteIndex);
  const prevCum = prevMap.get(minuteIndex);
  const mktCumPctPrev =
    curCum !== undefined && prevCum !== undefined && prevCum > 1e-9
      ? (curCum - prevCum) / prevCum
      : null;

  const w = Math.max(2, Math.floor(config.etfW));
  const lam = DEFAULT_PREDICTION_PRIOR_STRENGTH;

  let source: FusionMarketContext['source'] = 'unavailable';
  const computeProjDeltaYi = (t: number): number | null => {
    const todayT = todayMap.get(t);
    if (todayT === undefined || resolvedPrevFull === null || resolvedPrevFull <= 0) return null;

    let wBar: number | null = null;
    let aFullBar: number | null = null;
    if (
      predictionProfile &&
      predictionProfile.sampleDays >= 2 &&
      predictionProfile.avgFullDayTurnover > 0
    ) {
      const share = predictionProfile.minuteShares.get(t);
      if (share !== undefined && share > 0 && share <= 1) {
        wBar = share;
        aFullBar = predictionProfile.avgFullDayTurnover;
        source = '10d_profile';
      }
    }
    if (wBar === null || aFullBar === null) {
      const prevT = prevMap.get(t);
      if (prevT !== undefined && prevT > 0 && resolvedPrevFull > 0) {
        wBar = Math.min(1, prevT / resolvedPrevFull);
        aFullBar = resolvedPrevFull;
        if (source === 'unavailable') {
          source = 'prev_day_fallback';
        }
      }
    }
    if (wBar === null || aFullBar === null || wBar <= 0) return null;

    const rT = todayT / (aFullBar * wBar);
    const alpha = wBar / (wBar + lam);
    const projFull = todayT + (alpha * rT + (1 - alpha)) * aFullBar * (1 - wBar);
    return (projFull - resolvedPrevFull) / 1e8;
  };

  let mktProjJumpYi5: number | null = null;
  if (minuteIndex >= w) {
    const dCur = computeProjDeltaYi(minuteIndex);
    const dPrev = computeProjDeltaYi(minuteIndex - w);
    if (dCur !== null && dPrev !== null) {
      mktProjJumpYi5 = dCur - dPrev;
    }
  }

  let mktCumSlope5d: number | null = null;
  if (base5dMap && minuteIndex >= w) {
    const cur5 = base5dMap.get(minuteIndex);
    const prev5 = base5dMap.get(minuteIndex - w);
    const todayPrev = todayMap.get(minuteIndex - w);
    if (
      curCum !== undefined &&
      todayPrev !== undefined &&
      cur5 !== undefined &&
      prev5 !== undefined &&
      cur5 > 1e-9 &&
      prev5 > 1e-9
    ) {
      mktCumSlope5d = curCum / cur5 - todayPrev / prev5;
    }
  }

  const rl2Blocked = Boolean(
    config.rl2 &&
      spreadPct !== null &&
      Math.abs(spreadPct) <= config.rl2Band &&
      mktCumPctPrev !== null &&
      mktCumPctPrev <= config.rl2Shrink
  );

  const revRl2BullBlocked = Boolean(
    config.rl2 &&
      spreadPct !== null &&
      Math.abs(spreadPct) <= config.revRl2BullBand &&
      mktCumPctPrev !== null &&
      mktCumPctPrev >= config.revRl2BullExpand
  );

  return {
    source,
    spreadPct,
    rl2Blocked,
    revRl2BullBlocked,
    mktCumPctPrev,
    mktProjJumpYi5,
    mktCumSlope5d,
  };
}

function createEmptyPosition(
  symbol: string,
  name: string,
  nowMs: number,
  settlementDate: string | null = null
): FusionPositionRow {
  return {
    symbol,
    name,
    status: 'CLOSED',
    side: 'FWD',
    availShares: 1,
    frozenShares: 0,
    settlementDate,
    entryDate: null,
    entryMinuteIndex: null,
    entryPrice: null,
    entryDayMaxPrice: null,
    entryDayMinPrice: null,
    holdTradingDays: 0,
    lastEvalDate: null,
    lastEvalMinuteIndex: null,
    refHigh: null,
    seenPullback: false,
    troughSinceHigh: null,
    inSurge: false,
    surgeStartMinuteIndex: null,
    surgeMaxPrice: null,
    surgeVolSum: 0,
    surgeVolCount: 0,
    seenAboveVwap: false,
    belowVwapCount: 0,
    refLow: null,
    seenBounce: false,
    peakSinceLow: null,
    inDipRetest: false,
    retestStartMinuteIndex: null,
    retestMinPrice: null,
    retestVolSum: 0,
    retestVolCount: 0,
    seenBelowVwap: false,
    aboveVwapCount: 0,
    pendingExitReason: null,
    entriesTodayDate: null,
    entriesTodayCount: 0,
    revEntriesTodayCount: 0,
    updatedAt: nowMs,
  };
}

interface Frame {
  date: string;
  bar: FusionBarPoint;
  bars: ReadonlyMap<number, FusionBarPoint>;
  vwap: number;
  ratios: ReadonlyMap<number, number>;
  market: FusionMarketContext;
  asset: FusionSymbolEvaluationInput;
  strategyId: FusionStrategyId;
  now: number;
  forceFinal: boolean;
}

function readVwap(bar: FusionBarPoint): number {
  return (bar.vwap === undefined
    ? computeBarVwap(bar.price, bar.cumTurnover, bar.cumVolume) : bar.vwap) ?? NaN;
}

/** #15470 只取当天第一个合格分钟。用完整前缀重算，避免重启、延迟补数或错过成交后追买。 */
function gapRecoverySummary({ asset, bar, bars, strategyId }: Frame): string | null {
  const { openPrice: open, prevClose: prev } = asset;
  const t = bar.minuteIndex;
  // 14:59 闭合的分钟线仍可发信号，15:00 闭合后当天已无下一根可成交分钟线。
  if ((strategyId !== 'fusion-12.28-mutex' && strategyId !== 'v3-bear') || t < 2 || t >= LAST_MINUTE_INDEX ||
      !open || !prev || !Number.isFinite(open) || !Number.isFinite(prev) || open <= 0 || prev <= 0) return null;
  const gap = 1 - open / prev;
  // 取 [1%, 2.5%)，容忍二进制浮点在边界上的舍入误差。
  if (gap < 0.01 - 1e-12 || gap >= 0.025 - 1e-12) return null;
  let low = open;
  let age = 0;
  for (let k = 0; k <= t; k++) {
    const b = bars.get(k);
    if (!b || !Number.isFinite(b.price) || b.price <= 0) return null;
    if (b.price < low) {
      low = b.price;
      age = 0;
    } else {
      age++;
    }
    if (age < 2 || b.price >= open) continue;
    const volume = minuteVolume(bars, k);
    if (!Number.isFinite(volume) || volume < 0) return null;
    if (volume === 0) continue;
    if (k !== t) return null;
    return '#15470 低开' + (gap * 100).toFixed(2) + '% · 低于开盘价 ' +
      formatFusionPrice(open, asset.symbol) + ' · 连续' + age + '分钟未创新低';
  }
  return null;
}

/** F37236。只记首次触及，错过首次修复不追买。窗口的 3+3 比较用成交份额。 */
function plungeRecoverySummary({ asset, bar, bars, strategyId }: Frame): string | null {
  const { openPrice: open, prevClose: prev } = asset;
  const t = bar.minuteIndex;
  if (strategyId !== 'v3-bear' || t < 5 || t > 22 || !open || !prev ||
      !Number.isFinite(open) || !Number.isFinite(prev) || prev <= 0 || open < prev) return null;
  let low = open;
  let hit: number | null = null;
  const volumes: number[] = [];
  for (let k = 0; k <= t; k++) {
    const price = bars.get(k)?.price;
    const volume = minuteVolume(bars, k);
    if (!price || price <= 0 || !Number.isFinite(price) || !Number.isFinite(volume) || volume < 0) return null;
    volumes.push(volume);
    low = Math.min(low, price);
    if (hit === null && k < 18 && volume > 0 && price <= open * 0.99375 + 1e-12) hit = k;
    if (hit === null || k < 5 || volume === 0 || price >= open || price < low * 1.002 - 1e-12) continue;
    if (k > hit + 5) return null;
    const earlier = volumes[k - 5] + volumes[k - 4] + volumes[k - 3];
    const recent = volumes[k - 2] + volumes[k - 1] + volumes[k];
    if (recent > earlier && earlier > 0) {
      return k === t ? 'F37236 急跌修复 · 从低点反弹' + ((price / low - 1) * 100).toFixed(2) +
        '% · 近3分钟成交量高于前3分钟' : null;
    }
  }
  return null;
}

function entrySummary(f: Frame, rev: boolean): string | null {
  const { bar, bars, ratios, vwap, market, strategyId } = f;
  const { price, minuteIndex: t } = bar;
  const sign = rev ? -1 : 1;
  const jump = market.mktProjJumpYi5;
  const v3 = strategyId === 'v3-bear';
  const rules = rev ? V3_BEAR.reverse : V3_BEAR.forward;
  const volume = V3_BEAR.volume;
  const first = v3 ? (rev ? 29 : 24) : 14;
  const last = v3 && rev ? 179 : 209;
  if (t < first || t > last || jump === null || !Number.isFinite(jump) ||
      sign * jump < (v3 ? rules.min_projection_yi : 0)) return null;
  if (rev ? market.revRl2BullBlocked : market.rl2Blocked) return null;
  const ratio = ratios.get(t);
  const old = ratios.get(t - 5);
  const prev = bars.get(t - 5);
  const lower = v3 ? (rev ? volume.reverse_min : 0) : 1.35;
  if (ratio === undefined || old === undefined || !prev || !(prev.price > 0) ||
      ratio < lower || ratio > (v3 ? volume.cap : 3.5) || ratio - old < (v3 ? volume.min_increase : 0.25)) return null;
  if (!(vwap > 0 && price > 0 && sign * (price - vwap) > 0 &&
      sign * (price - prev.price) > 0 && sign * (price - vwap * (1 + sign * 0.015)) <= 0)) return null;
  if (v3) {
    const distance = sign * (price / vwap - 1) * 10000;
    const momentum = sign * (price / prev.price - 1) * 10000;
    if (distance < rules.min_distance_bp || distance > rules.max_distance_bp ||
        momentum < rules.min_momentum_bp) return null;
  }
  let min = Infinity;
  for (let k = t - 10; k < t; k++) min = Math.min(min, ratios.get(k) ?? Infinity);
  if (min > (v3 ? volume.prior_max : 0.95)) return null;
  if (strategyId === 'stock_4249') {
    const prices = [1, 2, 3].map((n) => bars.get(t - n)?.price ?? NaN);
    if (!prices.every((p) => p > 0) || Math.min(...prices) > vwap * 1.002) return null;
  }
  return (rev ? '放量跌破均价线' : '缩转放站上均价线') +
    ' · 量比 ' + min.toFixed(2) + '→' + ratio.toFixed(2) + ' · 大盘预测变化 ' + jump.toFixed(2) + '亿';
}

function tradable(f: Frame, buy: boolean, source?: V3Source): boolean {
  const { bar, bars, asset } = f;
  // 对齐五年研究的收盘集合竞价。保留 15:00 撮合，未成交退出信号顺延。
  if (source && (bar.minuteIndex === 237 || bar.minuteIndex === 238) &&
      (f.date >= '2026-07-06' || isAShareStockSymbol(asset.symbol))) return false;
  const volume = minuteVolume(bars, bar.minuteIndex);
  if (!Number.isFinite(volume) || volume <= 0 || !Number.isFinite(bar.price) || bar.price <= 0) return false;
  const { limitUp, limitDown } = computeAshareLimitPrices(asset.symbol, asset.prevClose);
  if (limitUp === null || limitDown === null) return false;
  return buy ? bar.price < limitUp - 1e-6 : bar.price > limitDown + 1e-6;
}

function settle(row: FusionPositionRow, date: string, asset: FusionSymbolEvaluationInput): void {
  if (row.settlementDate === date) return;
  // V3 回测用复权价。仅在上一持仓日收盘和当前参考前收均可核对时统一价格单位。
  const prior = asset.previousCloseBar;
  const refClose = asset.prevClose;
  if (row.status === 'OPEN' && row.tracking?.v3Source && row.entryDate !== date &&
      prior && prior.tradeDate === row.settlementDate && prior.tradeDate < date &&
      Number.isFinite(prior.price) && prior.price > 0 && refClose && Number.isFinite(refClose) &&
      refClose > 0 && refClose !== prior.price) {
    const factor = refClose / prior.price;
    for (const key of ['entryPrice', 'entryDayMaxPrice', 'entryDayMinPrice', 'refHigh', 'refLow'] as const) {
      if (row[key] !== null) row[key] *= factor;
    }
    if (row.tracking.peak) row.tracking.peak *= factor;
    if (row.tracking.entryVwap) row.tracking.entryVwap *= factor;
  }
  row.availShares += row.frozenShares;
  row.frozenShares = 0;
  row.settlementDate = date;
  if (date !== row.entriesTodayDate) {
    row.entriesTodayDate = date;
    row.entriesTodayCount = row.revEntriesTodayCount = 0;
  }
  const state = (row.tracking ??= {});
  delete state.order;
  delete state.shrinkAt;
  delete state.shrinkExit;
  if (row.status !== 'OPEN' || row.entryDate === date) return;
  row.holdTradingDays++;
  row.seenAboveVwap = row.seenBelowVwap = false;
  row.aboveVwapCount = row.belowVwapCount = 0;
  const rev = row.side === 'REV';
  const ref = (rev ? row.entryDayMinPrice : row.entryDayMaxPrice) ?? row.entryPrice!;
  state.probes = makeProbes(rev, ref, null, state.v3Source);
}

function stopPrice(row: FusionPositionRow): number | null {
  const stop = row.tracking?.v3Source === 'A' ? V3_BEAR.exit.stop_bp / 10000 : 0.02;
  return row.entryPrice === null ? null : roundHalfUp(
    row.entryPrice * (row.side === 'REV' ? 1 + stop : 1 - stop), isExchangeFundSymbol(row.symbol) ? 3 : 2
  );
}

function returnPct(row: FusionPositionRow, price: number | null): number | null {
  return price && row.entryPrice ? (row.side === 'REV' ? -1 : 1) * (price / row.entryPrice - 1) * 100 : null;
}

function fixedConfig(config: Partial<FusionStrategyConfig>): FusionStrategyConfig {
  const clean = sanitizeFusionStrategyConfig(config);
  if (clean.preset === 'v3_bear') return clean;
  const { enabled, popupWindowEnabled, etfReverseEnabled } = clean;
  return { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled, popupWindowEnabled, etfReverseEnabled };
}

function openRow(
  symbol: string, name: string, date: string, minute: number, price: number,
  side: FusionTradeSide, now: number, bars?: ReadonlyMap<number, FusionBarPoint>,
  v3Source?: V3Source, entryVwap?: number | null
): FusionPositionRow {
  const rev = side === 'REV';
  const prior = bars?.get(minute - 1);
  const reference = bars ? dayExtreme(bars, minute, rev) : price;
  const seen = !prior || (rev ? -1 : 1) * (prior.price - readVwap(prior)) >= 0;
  return {
    ...createEmptyPosition(symbol, name, now, date),
    status: 'OPEN', side, availShares: rev ? 0 : 1, frozenShares: rev ? 0 : 1,
    entryDate: date, entryMinuteIndex: minute, entryPrice: price,
    entryDayMaxPrice: Math.max(price, prior?.price ?? price),
    entryDayMinPrice: Math.min(price, prior?.price ?? price),
    lastEvalDate: date, lastEvalMinuteIndex: minute,
    refHigh: rev ? null : reference, refLow: rev ? reference : null,
    seenAboveVwap: !rev && seen, seenBelowVwap: rev && seen,
    entriesTodayDate: date, entriesTodayCount: rev ? 0 : 1, revEntriesTodayCount: rev ? 1 : 0,
    tracking: {
      peak: price, peakAt: minute, probes: makeProbes(rev, reference, price, v3Source),
      ...(v3Source && { v3Source, entryVwap: entryVwap && entryVwap > 0 ? entryVwap : null }),
    },
  };
}

function positionKey(symbol: string, side: FusionTradeSide): string {
  return symbol.trim().toUpperCase() + ':' + side;
}

// 老版本按方向存行。两行代表对同一份底仓的约束，不能相加。
// 已持仓的一侧负责退出，空仓时任一侧冻结都会占用这份共享底仓。
function entryRestriction(
  rows: readonly FusionPositionRow[], side: FusionTradeSide, date: string | null
): string | null {
  for (const r of rows) {
    const direction = r.side === 'FWD' ? '正T' : '反T';
    if (r.status === 'OPEN') return direction + '持仓中，正反T互斥';
    if (r.tracking?.order?.date === date) return direction + '等待模拟开仓';
  }
  for (const r of rows) {
    if (r.availShares < 1 && (!date || !r.settlementDate || r.settlementDate >= date)) {
      return '共享底仓T+1冻结';
    }
    if (r.entriesTodayDate === date && (side === 'FWD' ? r.entriesTodayCount : r.revEntriesTodayCount) > 0) {
      return '本方向今日已开仓';
    }
  }
  return null;
}

export class FusionStrategyEngine {
  private config: FusionStrategyConfig;
  private readonly positions = new Map<string, FusionPositionRow>();
  private readonly triggeredRuleKeys = new Set<string>();
  private hydratedTradeDate: string | null = null;
  private readonly lastSignal = new Map<string, { action: 'BUY' | 'SELL'; reason: string }>();

  constructor(config: Partial<FusionStrategyConfig> = {}) {
    this.config = fixedConfig(config);
  }

  getConfig(): FusionStrategyConfig {
    return { ...this.config };
  }

  updateConfig(next: Partial<FusionStrategyConfig> | null | undefined): void {
    this.config = fixedConfig({ ...this.config, ...next });
  }

  hydrate(date: string | null, rows: readonly FusionPositionRow[], triggeredKeys: readonly string[]): void {
    this.hydratedTradeDate = date;
    this.positions.clear();
    this.triggeredRuleKeys.clear();
    this.lastSignal.clear();
    for (const key of triggeredKeys) if (key.startsWith('FUSION:')) this.triggeredRuleKeys.add(key);
    for (const source of rows) {
      const row = structuredClone(source);
      row.symbol = row.symbol.trim().toUpperCase();
      if (row.side === 'REV' && !isExchangeFundSymbol(row.symbol) &&
          !(isAShareStockSymbol(row.symbol) && (row.status === 'CLOSED' || row.tracking?.v3Source))) continue;
      if (row.status === 'OPEN' && !row.tracking) {
        // 旧版只有 60 分钟窗口，保留其进度。45 分钟窗口从升级时开始独立观察。
        const rev = row.side === 'REV';
        const ref = (rev ? row.refLow : row.refHigh) ?? row.entryPrice!;
        const probes = makeProbes(rev, ref, rev ? row.peakSinceLow : row.troughSinceHigh);
        Object.assign(probes[0], {
          armed: rev ? row.seenBounce : row.seenPullback,
          start: rev ? row.retestStartMinuteIndex : row.surgeStartMinuteIndex,
          extreme: (rev ? row.retestMinPrice : row.surgeMaxPrice) ?? ref,
          count: rev ? row.retestVolCount : row.surgeVolCount,
          total: rev ? row.retestVolSum : row.surgeVolSum,
        });
        row.tracking = {
          probes, peak: (rev ? row.entryDayMinPrice : row.entryDayMaxPrice) ?? row.entryPrice!,
          peakAt: row.holdTradingDays * 240 + (row.lastEvalMinuteIndex ?? 0),
        };
      }
      this.positions.set(positionKey(row.symbol, row.side), row);
    }
    // 升级前的实有双仓仍逐侧退出。冲突的未成交开仓指令不再执行。
    const conflicting: FusionPositionRow[] = [];
    for (const row of this.positions.values()) {
      if (!row.tracking?.order) continue;
      const other = this.positions.get(positionKey(row.symbol, row.side === 'FWD' ? 'REV' : 'FWD'));
      if (other?.status === 'OPEN' || other?.tracking?.order) conflicting.push(row);
    }
    for (const row of conflicting) delete row.tracking!.order;
  }

  getHydratedTradeDate(): string | null {
    return this.hydratedTradeDate;
  }

  getPositions(): FusionPositionRow[] {
    return structuredClone([...this.positions.values()]);
  }

  clearPosition(symbol: string, now: number, side?: FusionTradeSide, discardEntry = false): FusionPositionRow {
    const sym = symbol.trim().toUpperCase();
    if (!side && this.positions.has(positionKey(sym, 'REV'))) this.clearPosition(sym, now, 'REV', discardEntry);
    const key = positionKey(sym, side ?? 'FWD');
    const old = this.positions.get(key);
    const row = createEmptyPosition(sym, old?.name ?? sym, now, old?.settlementDate);
    row.side = side ?? 'FWD';
    if (old) {
      row.entriesTodayDate = old.entriesTodayDate;
      row.entriesTodayCount = old.entriesTodayCount;
      row.revEntriesTodayCount = old.revEntriesTodayCount;
      row.lastEvalDate = old.lastEvalDate;
      row.lastEvalMinuteIndex = old.lastEvalMinuteIndex;
      // 弹窗“忽略”表示实际未开仓。手动确认平仓仍须执行 T+1。
      if (old.status === 'OPEN' && !discardEntry && (isExchangeFundSymbol(sym) || old.tracking?.v3Source)) {
        const date = this.hydratedTradeDate ?? old.settlementDate;
        const frozen = old.side === 'REV' || old.entryDate === date;
        row.settlementDate = date;
        row.availShares = frozen ? 0 : 1;
        row.frozenShares = frozen ? 1 : 0;
      } else if (old.status === 'CLOSED') {
        row.availShares = old.availShares;
        row.frozenShares = old.frozenShares;
      }
    }
    this.lastSignal.delete(key);
    this.positions.set(key, row);
    return { ...row };
  }

  recordManualEntry(params: {
    symbol: string; name: string; tradeDate: string; minuteIndex: number | null;
    price: number; side?: FusionTradeSide; nowMs: number; entryVwap?: number | null;
  }): FusionPositionRow {
    const symbol = params.symbol.trim().toUpperCase();
    const v3 = resolveFusionSymbolStrategy(symbol, this.config.preset) === 'v3-bear';
    const side = params.side === 'REV' ? 'REV' : 'FWD';
    const key = positionKey(symbol, side);
    const existing = this.positions.get(key);
    const book = [...this.positions.values()].filter((item) => item.symbol === symbol);
    if (v3 || isExchangeFundSymbol(symbol) || book.some(r =>
      r.side === 'REV' || r.tracking?.v3Source || r.tracking?.order?.v3Source || r.availShares < 1)) {
      if (existing?.status === 'OPEN') {
        // 纠价不重置跨日计时、交收进度或已产生的平仓指令。
        existing.entryPrice = params.price;
        existing.updatedAt = params.nowMs;
        return structuredClone(existing);
      }
      const blocked = entryRestriction(book, side, params.tradeDate);
      if (blocked) throw new Error(blocked);
      if (side === 'REV' && !this.config.etfReverseEnabled) throw new Error('反T卖开已关闭');
    }
    if (side === 'REV' && !isExchangeFundSymbol(symbol) && !v3) throw new Error('个股反T卖开需启用 V3-Bear');
    const row = openRow(symbol, params.name, params.tradeDate, params.minuteIndex ?? 0,
      params.price, side, params.nowMs, undefined, v3 ? 'A' : undefined, params.entryVwap);
    this.positions.set(key, row);
    this.lastSignal.set(key, { action: side === 'REV' ? 'SELL' : 'BUY', reason: '手动登记' });
    return structuredClone(row);
  }

  private notify(
    f: Frame, row: FusionPositionRow, signal: FusionSignalTime, reason: FusionExitReason | null,
    summary: string, events: AlertEventInput[]
  ): void {
    const { symbol, side, name } = row;
    const isEntry = reason === null;
    const buy = isEntry === (side === 'FWD');
    const key = positionKey(symbol, side);
    const ruleKey = ['FUSION', key, isEntry ? 'OPEN' : 'CLOSE', row.entryDate, row.entryMinuteIndex].join(':');
    if (this.triggeredRuleKeys.has(ruleKey)) return;
    this.triggeredRuleKeys.add(ruleKey);
    const v3Source = row.tracking?.v3Source;
    const preset = v3Source ? 'v3_bear' : 'high_avg_ref';
    const strategyId = resolveFusionSymbolStrategy(symbol, preset) ?? f.strategyId;
    const meta: FusionAlertMeta = {
      v3Source, gapRecovery: row.tracking?.gapRecovery || v3Source === 'B' ? true : undefined,
      action: buy ? 'BUY' : 'SELL', preset, strategyId,
      tradeSide: side, isEntry, targetWeight: strategyId === 'stock_4249' ? undefined : 0.3,
      signalDate: signal.date, signalMinuteIndex: signal.minute,
      triggerPrice: f.bar.price, vwap: Number.isFinite(f.vwap) ? f.vwap : null,
      etfRoll5: f.ratios.get(f.bar.minuteIndex) ?? null,
      mktProjJumpYi5: f.market.mktProjJumpYi5, spreadPct: f.market.spreadPct,
      exitReason: reason, entryPrice: row.entryPrice, unrealizedPct: returnPct(row, f.bar.price),
      stopLossPrice: stopPrice(row), limitBlocked: false, ruleSummary: summary,
      invalidation: isEntry ? '按分钟收盘判断退出，下一可成交分钟模拟平仓' : '已模拟平仓，再开仓需有可卖底仓和当日名额',
    };
    const eventType = buy ? 'FUSION_BUY' : 'FUSION_SELL';
    this.lastSignal.set(key, { action: meta.action, reason: summary });
    events.push({
      symbol, name, tradeDate: f.date, minuteIndex: f.bar.minuteIndex, eventType,
      direction: null, slope: null, windowMultiple: null, cumRatio: null, ruleKey, fusionMeta: meta,
      message: (v3Source ? 'V3-Bear · ' : '') + getFusionSignalTitle(meta, eventType) + ' · 模拟成交 ' +
        formatFusionPrice(f.bar.price, symbol) + ' · ' + summary,
      createdAt: f.now,
    });
  }

  private advance(
    row: FusionPositionRow, book: readonly FusionPositionRow[], f: Frame, events: AlertEventInput[]
  ): void {
    const { date, bar, bars, asset, now } = f;
    const { side, symbol } = row;
    const rev = side === 'REV';
    const t = bar.minuteIndex;
    const state = (row.tracking ??= {});
    const enabled = !rev || this.config.etfReverseEnabled;
    if (state.order) {
      const order = state.order;
      delete state.order;
      if (enabled && order.date === date && t === order.minute + 1 &&
          !entryRestriction(book, side, date) && tradable(f, !rev, order.v3Source)) {
        Object.assign(row, openRow(symbol, asset.name, date, t, bar.price, side, now, bars, order.v3Source, f.vwap));
        if (order.gapRecovery && !rev && !order.v3Source) {
          row.tracking!.gapRecovery = {
            entryVwap: Number.isFinite(f.vwap) && f.vwap > 0 ? f.vwap : null,
          };
        }
        this.notify(f, row, order, null, order.summary, events);
        return; // 成交分钟不再检查本方向退出。
      }
    }
    if (row.status === 'OPEN') {
      if (state.shrinkExit && (t > 235 || state.shrinkExit.date !== date)) delete state.shrinkExit;
      const reason = state.shrinkExit ? 'SHRINK_BREAKOUT' : row.pendingExitReason;
      if (reason && (rev || row.availShares >= 1) && tradable(f, rev, state.v3Source)) {
        const signal = state.shrinkExit ?? state.exit ??
          { date: row.lastEvalDate ?? date, minute: row.lastEvalMinuteIndex ?? t };
        const delay = state.gapRecovery?.confirmationsRequired === 15 && reason === 'ACT15_T2_VWAP_BREAK';
        const label = delay ? '均价线下方0.2%连续15分钟（D）' : getFusionExitReasonLabel(reason, state.v3Source);
        const confirmed = state.v3Source && state.vwapThreshold &&
          (reason === 'ACT15_T2_VWAP_BREAK' || reason === 'REV_RECLAIM_VWAP');
        this.notify(f, row, signal, reason,
          confirmed ? label + ' · 连续' + state.vwapThreshold + '分钟' : label, events);
        row.availShares -= rev ? 0 : 1;
        row.frozenShares += rev ? 1 : 0;
        row.status = 'CLOSED';
        row.entryPrice = row.entryMinuteIndex = row.entryDate = row.pendingExitReason = null;
        row.holdTradingDays = 0;
        row.tracking = {};
      } else {
        if (!row.pendingExitReason) {
          row.pendingExitReason = exitSignal(row, date, bar, bars, f.vwap,
            f.ratios.get(t) ?? null, f.market.mktCumSlope5d, f.forceFinal);
          if (row.pendingExitReason) state.exit = { date, minute: t };
        }
        // 14:56 已尝试成交，缩量单失效，独立排队的其他退出单保留。
        if (t >= 235) delete state.shrinkExit;
        return;
      }
    }
  }

  private considerEntry(row: FusionPositionRow, book: readonly FusionPositionRow[], f: Frame): void {
    const { date, bar } = f;
    const t = bar.minuteIndex;
    const { symbol, side } = row;
    const rev = side === 'REV';
    if ((rev && (!this.config.etfReverseEnabled || f.strategyId === 'stock_4249')) ||
        entryRestriction(book, side, date)) return;
    const v3 = f.strategyId === 'v3-bear';
    const gap = rev && !v3 ? null : gapRecoverySummary(f);
    const plunge = v3 && !gap ? plungeRecoverySummary(f) : null;
    // 修复覆盖同分钟的普通信号。即使正向名额已用也不回退到反向。
    if (rev && (gap || plunge)) return;
    const summary = gap ?? plunge ?? entrySummary(f, rev);
    if (!summary) return;
    const oldKey = 'FUSION:' + symbol + (rev ? ':REV_SELL:' : ':BUY:') + date + ':E1';
    if (this.triggeredRuleKeys.has(oldKey) ||
      this.triggeredRuleKeys.has('FUSION:' + positionKey(symbol, side) + ':OPEN:' + date + ':' + (t + 1))) return;
    (row.tracking ??= {}).order = {
      date, minute: t, summary, gapRecovery: gap ? true : undefined,
      v3Source: v3 ? (gap ? 'B' : plunge ? 'C' : 'A') : undefined,
    };
  }

  private view(
    row: FusionPositionRow, asset: FusionSymbolEvaluationInput, date: string | null,
    strategyId: FusionStrategyId | null, vwap: number | null, ratio: number | null
  ): FusionSymbolLiveState {
    const rev = row.side === 'REV';
    const signal = this.lastSignal.get(positionKey(row.symbol, row.side));
    const inPosition = row.status === 'OPEN';
    const v3Source = row.tracking?.v3Source ?? row.tracking?.order?.v3Source;
    if (inPosition || row.tracking?.order) {
      strategyId = resolveFusionSymbolStrategy(row.symbol, v3Source ? 'v3_bear' : 'high_avg_ref');
    }
    const today = row.entriesTodayDate === date;
    const pending = row.tracking?.shrinkExit ? 'SHRINK_BREAKOUT' : row.pendingExitReason;
    const enabled = !!strategyId && this.config.enabled && asset.enabled &&
      (!rev || (strategyId !== 'stock_4249' && this.config.etfReverseEnabled) || inPosition);
    const used = today && (rev ? row.revEntriesTodayCount : row.entriesTodayCount) > 0;
    let statusHint = rev ? '监控反T卖开' : '监控正T买入';
    if (!strategyId) statusHint = '仅适用个股/ETF';
    else if (!enabled) statusHint = '监控已关闭';
    else if (pending) statusHint = rev ? '待模拟买回' : '待模拟卖出';
    else if (inPosition) statusHint = rev ? '反T跟踪买回' : '正T跟踪卖出';
    else if (row.tracking?.order) statusHint = '已触发，等下一分钟模拟开仓';
    else if (row.availShares < 1) statusHint = 'T+1冻结';
    else if (used) statusHint = '本方向今日已开仓';
    return {
      v3Source, gapRecovery: !!(v3Source === 'B' || row.tracking?.gapRecovery || row.tracking?.order?.gapRecovery),
      enabled, strategyId, inPosition, positionSide: inPosition ? row.side : null,
      availShares: row.availShares, frozenShares: row.frozenShares, entryDate: row.entryDate,
      entryPrice: row.entryPrice, holdTradingDays: row.holdTradingDays,
      unrealizedPct: returnPct(row, asset.price), stopLossPrice: stopPrice(row),
      vwap, etfRoll5: ratio, entriesToday: today ? row.entriesTodayCount : 0,
      revEntriesToday: today ? row.revEntriesTodayCount : 0,
      lastSignalAction: signal?.action ?? null, lastSignalReason: signal?.reason ?? null,
      pendingExitReason: pending, statusHint,
    };
  }

  evaluate(input: FusionEvaluationBatchInput): FusionEvaluationBatchResult {
    const triggeredEvents: AlertEventInput[] = [];
    const changedPositions: FusionPositionRow[] = [];
    const symbolStates: Record<string, FusionSymbolLiveState> = {};
    const date = input.tradeDate;
    const active = input.mode === 'LIVE' && this.config.enabled && !input.globalStale &&
      ['MORNING_SESSION', 'LUNCH_BREAK', 'AFTERNOON_SESSION', 'POST_MARKET'].includes(input.phase);
    if (date && date !== this.hydratedTradeDate && active) {
      this.lastSignal.clear();
      this.triggeredRuleKeys.clear();
      this.hydratedTradeDate = date;
    }

    for (const asset of input.symbols) {
      const symbol = asset.symbol.trim().toUpperCase();
      const strategyId = resolveFusionSymbolStrategy(symbol, this.config.preset);
      // 切换到旧版后也要完成个股 V3 反 T 的回补和交收。
      const dual = strategyId === 'fusion-12.28-mutex' || strategyId === 'v3-bear' ||
        this.positions.has(positionKey(symbol, 'REV'));
      const sides: FusionTradeSide[] = dual ? ['FWD', 'REV'] : ['FWD'];
      const bySide: Partial<Record<FusionTradeSide, FusionSymbolLiveState>> = {};
      const latest = asset.todayBars.at(-1);
      const ratios = computeEtfRoll5Series(asset.todayBars);
      const bars = new Map(asset.todayBars.map((b) => [b.minuteIndex, b]));
      const ratio = latest ? ratios.get(latest.minuteIndex) ?? null : null;
      const vwap = computeBarVwap(asset.price, asset.cumTurnover, asset.cumVolume) ??
        (latest ? readVwap(latest) : NaN);
      const canEvaluate = active && asset.enabled && asset.snapshotValid && latest &&
        (input.phase !== 'LUNCH_BREAK' || latest.minuteIndex === 119) &&
        (input.phase !== 'POST_MARKET' || latest.minuteIndex === 239);

      const book = sides.map((side) => {
        const row = this.positions.get(positionKey(symbol, side)) ??
          createEmptyPosition(symbol, asset.name, input.timestampMs, date);
        row.side = side;
        return row;
      });
      const processed = new Set<FusionPositionRow>();
      if (canEvaluate && date && strategyId && latest && latest.minuteIndex >= 0 && latest.minuteIndex < 240 &&
          book.every((r) => !r.lastEvalDate || r.lastEvalDate <= date)) {
        const lastMinute = (r: FusionPositionRow) => r.lastEvalDate === date ? r.lastEvalMinuteIndex ?? -1 : -1;
        for (const row of book) settle(row, date, asset);
        // 同分钟先完成交收和两侧的在途成交，再检查新信号。隔夜正T卖出后
        // 可以用剩下的一份底仓，反T隔夜回补后则必须等次日解冻。
        const from = Math.min(...book.map((r) =>
          r.status === 'OPEN' || r.tracking?.order ? lastMinute(r) + 1 : latest.minuteIndex));
        for (let k = from; k <= latest.minuteIndex; k++) {
          const bar = bars.get(k);
          if (!bar) continue;
          const current = k === latest.minuteIndex;
          const market = input.marketAt?.(k) ?? (current ? input.marketContext : {
            ...input.marketContext, mktCumSlope5d: null, mktProjJumpYi5: null,
          });
          const frame: Frame = {
            date, bar, bars, vwap: readVwap(bar), ratios, market, asset, strategyId,
            now: input.timestampMs, forceFinal: !!input.forceFinal,
          };
          const due = book.filter((row) => k > lastMinute(row));
          for (const row of due) {
            this.advance(row, book, frame, triggeredEvents);
            row.lastEvalDate = date;
            row.lastEvalMinuteIndex = k;
            row.updatedAt = input.timestampMs;
            processed.add(row);
          }
          // 被拦截的开仓不排队，也不用断线后的行情追开过去的信号。
          if (current) for (const row of due) this.considerEntry(row, book, frame);
        }
      }
      const frozen = book.some((row) => row.status === 'CLOSED' && row.availShares < 1 &&
        (!date || !row.settlementDate || row.settlementDate >= date));
      for (const row of book) {
        const side = row.side;
        const key = positionKey(symbol, side);
        if (processed.has(row) && (this.positions.has(key) || row.tracking?.order || row.status === 'OPEN')) {
          this.positions.set(key, row);
          changedPositions.push(structuredClone(row));
        }
        // 交易日切换后、首根分钟线到达前也应展示已解冻份额。只读展示不推进持仓时钟。
        const displayRow = date && row.settlementDate && row.settlementDate < date && row.status === 'CLOSED'
          ? { ...row, tracking: undefined, availShares: row.availShares + row.frozenShares, frozenShares: 0 }
          : row;
        const view = this.view(displayRow, asset, date, strategyId, Number.isFinite(vwap) ? vwap : null, ratio);
        if (dual && !view.inPosition) {
          const block = entryRestriction(book, side, date);
          view.entryBlocked = !!block || (side === 'REV' && (!this.config.etfReverseEnabled || strategyId === 'stock_4249'));
          if (view.enabled && block && !displayRow.tracking?.order) view.statusHint = block;
          if (frozen) {
            view.availShares = 0;
            view.frozenShares = 1;
          }
        }
        bySide[side] = view;
      }
      const fwd = bySide.FWD!;
      const rev = bySide.REV;
      const primary = rev && !fwd.inPosition && (rev.inPosition || book[1]?.tracking?.order) ? rev : fwd;
      symbolStates[symbol] = {
        ...primary, bySide, entriesToday: fwd.entriesToday, revEntriesToday: rev?.revEntriesToday ?? 0,
        statusHint: rev?.inPosition && fwd.inPosition ? '旧版双仓仅跟踪退出' : primary.statusHint,
      };
    }
    return { triggeredEvents, changedPositions, symbolStates };
  }
}
