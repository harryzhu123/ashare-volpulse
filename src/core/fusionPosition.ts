/** 单方向平仓条件，与 scripts/fusion_12_28.py 的 Position / Retest 逐分钟对应。 */
import type { FusionExitReason, FusionPositionRow, FusionRetest, V3Source } from '../shared/types';
import type { FusionBarPoint } from './fusionStrategyEngine';
import { V3_BEAR } from './v3Bear';

const EPS = 1e-10;

export function makeProbes(
  rev: boolean, reference: number, other: number | null, source?: V3Source
): FusionRetest[] {
  // V3-Bear 普通正 T 只看 60 分钟，修复只看 45 分钟，反 T 不做二探。
  if (source && rev) return [];
  const waits: (45 | 60)[] = source ? [source === 'A' ? 60 : 45] : rev ? [60] : [60, 45];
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
  const source = state.v3Source;
  const ordinary = source === 'A' ? V3_BEAR.exit : null;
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
  const buffer = (ordinary?.vwap_buffer_bp ?? 20) / 10000;
  row[confirms] = sign * (price - vwap * (1 - sign * buffer)) < 0 ? row[confirms] + 1 : 0;
  const stop = (ordinary?.stop_bp ?? 200) / 10000;
  if (sign * (price / entry - 1) <= -stop) return rev ? 'REV_STOP_LOSS' : 'STOP_LOSS';
  const grace = first ? row[seen] && t - (row.entryMinuteIndex ?? 0) >= (ordinary?.grace ?? 15) : t >= 10;
  const base = ordinary?.confirmations ?? 5;
  if (row[confirms] >= base && grace) {
    // 首次满足基础条件时锁定本笔确认门槛，换日只清零连续计数。
    let required = base;
    const gap = state.gapRecovery;
    if (source) {
      const start = state.entryVwap;
      const trend = ordinary?.trend_confirmations ?? (source === 'C' ? 15 : 5);
      state.vwapThreshold ??= first && start != null && start > 0 &&
        sign * (vwap - start) / start > EPS ? trend : base;
      required = state.vwapThreshold;
    } else if (gap && !rev) {
      gap.confirmationsRequired ??= first && gap.entryVwap !== null && gap.entryVwap > 0 &&
        (vwap - gap.entryVwap) / gap.entryVwap > EPS ? 15 : 5;
      required = gap.confirmationsRequired;
    }
    if (row[confirms] >= required) return rev ? 'REV_RECLAIM_VWAP' : 'ACT15_T2_VWAP_BREAK';
  }

  const probes = state.probes ??= makeProbes(rev, (rev ? row.refLow : row.refHigh) ?? entry, entry, source);
  for (const probe of probes) {
    if (retest(probe, sign, t, price, vwap, ratio)) {
      if (rev) return 'REV_T1_NO_NEW_LOW';
      return probe.wait === 45 ? 'RETEST_45' : 'ACT15_T1_NO_NEW_HIGH';
    }
  }
  // 两类修复均不做午后滞涨退出。
  const repair = source ? source !== 'A' : !!state.gapRecovery;
  if (!repair && t >= 120 && slope !== null && sign * slope <= -0.01) {
    const extreme = dayExtreme(bars, 119, rev);
    if (sign * (price - extreme * (1 - sign * 0.001)) >= 0) {
      return rev ? 'REV_T3_VOL_RECOVER' : 'ACT15_T3_VOL_STALL';
    }
  }
  if (force) return forcedReason;

  const peak = state.peak ?? entry;
  if (rev) {
    state.peak = Math.min(peak, price);
    const drop = (ordinary?.reverse_drop_bp ?? 350) / 10000;
    const bounce = (ordinary?.reverse_bounce_bp ?? 40) / 10000;
    return state.peak <= entry * (1 - drop) + EPS && price >= state.peak * (1 + bounce) - EPS
      ? 'REV_DEEP_REBOUND' : null;
  }

  // 严格新高才重算成交份额。平高仅重置移动止盈时钟。
  if (price > peak + EPS) {
    state.retraces = 0;
    state.shrinkAt = first && price >= entry * 1.005 - EPS && shrankAtHigh(bars, t) ? t : undefined;
  }
  if (price >= peak) {
    state.peak = price;
    state.peakAt = clock;
  }
  const high = state.peak ?? entry;
  const activation = (ordinary?.trail_activation_bp ?? 50) / 10000;
  const drawdown = (ordinary?.trail_drawdown_bp ?? 150) / 10000;
  if (high >= entry * (1 + activation) - EPS && clock - (state.peakAt ?? 0) >= (ordinary?.trail_wait ?? 15) &&
      price <= high * (1 - drawdown) + EPS) {
    return 'TRAILING_DRAWDOWN';
  }
  // 该退出单独到 14:56 失效，等待期间其余退出条件仍然有效。
  if (first && state.shrinkAt !== undefined && t - state.shrinkAt <= 30 && t < 235) {
    state.retraces = price <= high * 0.999 + EPS ? (state.retraces ?? 0) + 1 : 0;
    if (state.retraces >= 3) state.shrinkExit ??= { date, minute: t };
  }
  return null;
}
