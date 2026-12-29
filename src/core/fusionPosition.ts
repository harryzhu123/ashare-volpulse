/** 单方向平仓条件，与 scripts/fusion_12_28.py 的 Position / Retest 逐分钟对应。 */
import type { FusionExitReason, FusionPositionRow, FusionRetest } from '../shared/types';
import type { FusionBarPoint } from './fusionStrategyEngine';

const EPS = 1e-10;

export function makeProbes(rev: boolean, reference: number, other: number | null): FusionRetest[] {
  const waits: (45 | 60)[] = rev ? [60] : [60, 45];
  return waits.map((wait) => ({
    wait, reference, other, armed: false, start: null, extreme: 0, total: 0, count: 0,
  }));
}

// sign=1 跟踪二冲，sign=-1 跟踪二探。观察期间即使突破也不提前重置。
function retest(
  probe: FusionRetest, sign: number, t: number, price: number, vwap: number, ratio: number | null
): boolean {
  if (probe.start === null) {
    if (sign * (price - probe.reference) >= 0) {
      probe.reference = probe.other = price;
      probe.armed = false;
      return false;
    }
    if (probe.other === null || sign * (price - probe.other) < 0) probe.other = price;
    const point = sign > 0 ? probe.other : price;
    if (sign * (probe.reference - point) / probe.reference >= 0.005) probe.armed = true;
    const near = sign * (price - probe.reference * (1 - sign * 0.002)) >= 0;
    const turn = sign * (price - probe.other) / probe.other >= 0.003 && sign * (price - vwap) >= 0;
    if (probe.armed && (near || turn)) {
      probe.start = t;
      probe.extreme = price;
      probe.total = ratio ?? 1;
      probe.count = 1;
    }
    return false;
  }
  if (sign * (price - probe.extreme) > 0) probe.extreme = price;
  if (ratio !== null) {
    probe.total += ratio;
    probe.count++;
  }
  if (t - probe.start < probe.wait) return false;
  const held = sign * (probe.extreme - probe.reference * (1 + sign * 0.001)) <= 0;
  if (held && probe.total <= probe.count) return true;
  if (sign * (probe.extreme - probe.reference) > 0) probe.reference = probe.extreme;
  probe.start = null;
  probe.armed = false;
  probe.other = price;
  return false;
}

export function minuteVolume(bars: ReadonlyMap<number, FusionBarPoint>, t: number): number {
  const bar = bars.get(t);
  if (!bar) return NaN;
  if (bar.barVolume !== undefined) return bar.barVolume ?? NaN;
  return bar.cumVolume - (t === 0 ? 0 : (bars.get(t - 1)?.cumVolume ?? NaN));
}

function shrankAtHigh(bars: ReadonlyMap<number, FusionBarPoint>, t: number): boolean {
  if (t < 29) return false;
  let prior = 0;
  let recent = 0;
  for (let k = t - 29; k <= t; k++) {
    const volume = minuteVolume(bars, k);
    if (!Number.isFinite(volume) || volume < 0) return false;
    if (k < t - 14) prior += volume;
    else recent += volume;
  }
  return prior > 0 && recent <= prior * 0.75 + EPS;
}

export function dayExtreme(bars: ReadonlyMap<number, FusionBarPoint>, end: number, rev: boolean): number {
  let extreme = rev ? Infinity : -Infinity;
  for (const [k, b] of bars) {
    if (k <= end && b.price > 0 && Number.isFinite(b.price)) {
      extreme = rev ? Math.min(extreme, b.price) : Math.max(extreme, b.price);
    }
  }
  return Number.isFinite(extreme) ? extreme : NaN;
}

export function exitSignal(
  row: FusionPositionRow, date: string, bar: FusionBarPoint,
  bars: ReadonlyMap<number, FusionBarPoint>, vwap: number, ratio: number | null,
  slope: number | null, forceFinal: boolean
): FusionExitReason | null {
  const state = (row.tracking ??= {});
  const entry = row.entryPrice!;
  const rev = row.side === 'REV';
  const sign = rev ? -1 : 1;
  const { minuteIndex: t, price } = bar;
  const first = date === row.entryDate;
  const clock = row.holdTradingDays * 240 + t;
  const force = t >= 234 && (!first || forceFinal);
  const forcedReason = rev
    ? first ? 'REV_EOD_FORCE_T0' : 'REV_NEXT_DAY_FORCE_T1'
    : first ? 'EOD_FORCE_T0' : 'NEXT_DAY_FORCE_T1';

  if (!Number.isFinite(price) || price <= 0) {
    row.aboveVwapCount = row.belowVwapCount = state.retraces = 0;
    return force ? forcedReason : null;
  }
  row.entryDayMaxPrice = Math.max(row.entryDayMaxPrice ?? entry, price);
  row.entryDayMinPrice = Math.min(row.entryDayMinPrice ?? entry, price);
  const seen = rev ? 'seenBelowVwap' : 'seenAboveVwap';
  const confirms = rev ? 'aboveVwapCount' : 'belowVwapCount';
  row[seen] ||= sign * (price - vwap) >= 0;
  row[confirms] = sign * (price - vwap * (1 - sign * 0.002)) < 0 ? row[confirms] + 1 : 0;
  if (sign * (price / entry - 1) <= -0.02) return rev ? 'REV_STOP_LOSS' : 'STOP_LOSS';
  const grace = first ? row[seen] && t - (row.entryMinuteIndex ?? 0) >= 15 : t >= 10;
  if (row[confirms] >= 5 && grace) {
    if (rev) return 'REV_RECLAIM_VWAP';
    const gap = state.gapRecovery;
    // D 仅对低开修复仓生效。第一次达到原退出条件时锁定，计数不重置，其他卖点继续判断。
    if (gap && gap.confirmationsRequired === undefined) {
      gap.confirmationsRequired = first && gap.entryVwap !== null && gap.entryVwap > 0 &&
        (vwap - gap.entryVwap) / gap.entryVwap > EPS ? 15 : 5;
    }
    if (row[confirms] >= (gap?.confirmationsRequired ?? 5)) return 'ACT15_T2_VWAP_BREAK';
  }

  const probes = state.probes ??= makeProbes(rev, (rev ? row.refLow : row.refHigh) ?? entry, entry);
  for (const probe of probes) {
    if (retest(probe, sign, t, price, vwap, ratio)) {
      if (rev) return 'REV_T1_NO_NEW_LOW';
      return probe.wait === 45 ? 'RETEST_45' : 'ACT15_T1_NO_NEW_HIGH';
    }
  }
  // 低开修复仓不做午后滞涨退出，普通正 T 与反 T 仍按原量价条件判断。
  if (!state.gapRecovery && t >= 120 && slope !== null && sign * slope <= -0.01) {
    const extreme = dayExtreme(bars, 119, rev);
    if (sign * (price - extreme * (1 - sign * 0.001)) >= 0) {
      return rev ? 'REV_T3_VOL_RECOVER' : 'ACT15_T3_VOL_STALL';
    }
  }
  if (force) return forcedReason;

  const peak = state.peak ?? entry;
  if (rev) {
    state.peak = Math.min(peak, price);
    return state.peak <= entry * 0.965 + EPS && price >= state.peak * 1.004 - EPS
      ? 'REV_DEEP_REBOUND' : null;
  }

  // 严格新高才重算成交份额。平高仅重置移动止盈的 15 分钟时钟。
  if (price > peak + EPS) {
    state.retraces = 0;
    state.shrinkAt = first && price >= entry * 1.005 - EPS && shrankAtHigh(bars, t) ? t : undefined;
  }
  if (price >= peak) {
    state.peak = price;
    state.peakAt = clock;
  }
  const high = state.peak ?? entry;
  if (high >= entry * 1.005 - EPS && clock - (state.peakAt ?? 0) >= 15 && price <= high * 0.985 + EPS) {
    return 'TRAILING_DRAWDOWN';
  }
  // 该退出单独到 14:56 失效，等待期间其余退出条件仍然有效。
  if (first && state.shrinkAt !== undefined && t - state.shrinkAt <= 30 && t < 235) {
    state.retraces = price <= high * 0.999 + EPS ? (state.retraces ?? 0) + 1 : 0;
    if (state.retraces >= 3) state.shrinkExit ??= { date, minute: t };
  }
  return null;
}
