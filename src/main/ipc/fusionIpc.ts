import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  FusionStrategyEngine,
  formatFusionPrice,
  getFusionExitReasonLabel,
  getFusionSignalTitle,
  resolveFusionSymbolStrategy,
} from '../../core/fusionStrategyEngine';
import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import {
  SIMULATED_ALERT_PREFIX,
  isAShareStockSymbol,
  isExchangeFundSymbol,
} from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type {
  AlertEventInput,
  FusionAlertMeta,
  FusionPositionRow,
  FusionTradeSide,
} from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册 Fusion 做 T 持仓管理、手动登记、模拟弹窗测试与弹窗关闭 IPC */
export function registerFusionIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.FUSION_GET_POSITIONS, (): FusionPositionRow[] => {
    if (!runtime.database) return [];
    return runtime.database.getFusionPositions();
  });

  ipcMain.handle(
    IPC_CHANNELS.FUSION_CLEAR_POSITION,
    (_event, symbol: string, side?: FusionTradeSide, discardEntry = false): FusionPositionRow[] => {
      if (side !== undefined && side !== 'FWD' && side !== 'REV') throw new Error('无效的做 T 方向');
      const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
      if (!normalized) {
        throw new Error('标的代码不能为空');
      }
      if (runtime.scheduler) {
        const rows = runtime.scheduler.clearFusionPosition(normalized, side, discardEntry === true);
        void runtime.scheduler.refreshNow().catch(() => {});
        return rows;
      }
      if (!runtime.database) return [];
      const engine = new FusionStrategyEngine();
      engine.hydrate(null, runtime.database.getFusionPositions(), []);
      engine.clearPosition(normalized, Date.now(), side, discardEntry === true);
      for (const row of engine.getPositions()) {
        if (row.symbol === normalized && (!side || side === row.side)) runtime.database.upsertFusionPosition(row);
      }
      return runtime.database.getFusionPositions();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.FUSION_RECORD_MANUAL_ENTRY,
    (_event, symbol: string, price: number, side?: FusionTradeSide): FusionPositionRow[] => {
      const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
      if (!normalized) {
        throw new Error('标的代码不能为空');
      }
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new Error('开仓价格必须为大于 0 的有效数字');
      }
      const strategyId = resolveFusionSymbolStrategy(normalized);
      if (strategyId === null) {
        throw new Error('仅支持对沪深 A 股个股或场内 ETF 登记做 T 持仓');
      }
      const resolvedSide: FusionTradeSide = side === 'REV' ? 'REV' : 'FWD';
      // 统一交给引擎区分新登记与旧持仓纠价。切换预设后仍可改原反 T 的成本。

      if (runtime.scheduler) {
        const rows = runtime.scheduler.recordManualFusionEntry(normalized, price, resolvedSide);
        void runtime.scheduler.refreshNow().catch(() => {});
        return rows;
      }
      if (!runtime.database) return [];
      const nowMs = Date.now();
      const tradeDate = getShanghaiParts(nowMs).dateStr;
      const watchlistName =
        runtime.database.getWatchlist().find((w) => w.symbol.toUpperCase() === normalized)?.name ??
        normalized;
      const engine = new FusionStrategyEngine(runtime.monitorSettingsStore?.load().fusionStrategy);
      engine.hydrate(tradeDate, runtime.database.getFusionPositions(), runtime.database.getTriggeredRuleKeys(tradeDate));
      const entry = engine.recordManualEntry({
        symbol: normalized, name: watchlistName, tradeDate, price, side: resolvedSide,
        minuteIndex: timestampToMinuteIndex(nowMs), nowMs,
      });
      runtime.database.upsertFusionPosition(entry);
      return runtime.database.getFusionPositions();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.FUSION_SIMULATE_ALERT,
    (_event, action: 'BUY' | 'SELL', symbol?: string, side?: FusionTradeSide) => {
      if (runtime.replayEngine) {
        throw new Error('回放模式下禁止触发模拟做 T 弹窗，防止写入实盘告警库。');
      }
      if (!runtime.alertDispatcher) {
        throw new Error('AlertDispatcher is not initialized.');
      }
      if (action !== 'BUY' && action !== 'SELL') {
        throw new Error(`Invalid fusion action: ${String(action)}`);
      }
      const tradeSide: FusionTradeSide = side === 'REV' ? 'REV' : 'FWD';
      const watchlist = runtime.database?.getWatchlist() ?? [];
      let targetSym = symbol?.trim().toUpperCase() || '';
      if (!targetSym) {
        if (tradeSide === 'REV') {
          targetSym =
            watchlist.find((w) => isExchangeFundSymbol(w.symbol))?.symbol.toUpperCase() ??
            '588000.SH';
        } else {
          targetSym =
            watchlist.find((w) => isAShareStockSymbol(w.symbol))?.symbol.toUpperCase() ??
            '603986.SH';
        }
      }
      const targetName =
        watchlist.find((w) => w.symbol.toUpperCase() === targetSym)?.name ??
        (tradeSide === 'REV' ? '科创50ETF' : '兆易创新');
      const isEtf = isExchangeFundSymbol(targetSym);
      const nowMs = Date.now();
      const { dateStr } = getShanghaiParts(nowMs);
      const minuteIndex = timestampToMinuteIndex(nowMs) ?? 30;
      const cfg =
        runtime.monitorSettingsStore?.load().fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;

      const isEntry = tradeSide === 'REV' ? action === 'SELL' : action === 'BUY';
      const strategyId = resolveFusionSymbolStrategy(targetSym, cfg.preset);
      if (!strategyId) throw new Error('仅支持沪深个股或场内ETF');
      if (tradeSide === 'REV' && strategyId === 'stock_4249') throw new Error('个股反T卖开需启用 V3-Bear');
      const v3 = strategyId === 'v3-bear';
      const triggerPrice = isEtf ? 1.125 : 88.6;
      const vwap = isEtf ? (tradeSide === 'REV' ? 1.131 : 1.12) : 88.15;
      const entryPrice = isEtf
        ? tradeSide === 'REV'
          ? 1.142
          : 1.108
        : 87.3;
      const stopLossPrice = (isEntry ? triggerPrice : entryPrice) *
        (tradeSide === 'REV' ? 1 - cfg.revStopLoss : 1 + cfg.stopLoss);
      const exitReason = isEntry ? null : tradeSide === 'REV'
        ? v3 ? 'REV_DEEP_REBOUND' : 'REV_T1_NO_NEW_LOW'
        : 'ACT15_T1_NO_NEW_HIGH';

      let ruleSummary: string;
      let invalidation: string;
      let msg: string;
      if (v3) {
        const title = getFusionSignalTitle({ strategyId, tradeSide, isEntry, v3Source: 'A' },
          action === 'BUY' ? 'FUSION_BUY' : 'FUSION_SELL');
        ruleSummary = isEntry
          ? (tradeSide === 'REV' ? '放量跌破均价线 · 大盘预测变化 -160 亿' : '缩转放站上均价线 · 大盘预测变化 +185 亿')
          : getFusionExitReasonLabel(exitReason, 'A');
        invalidation = isEntry
          ? '硬止损 1.5% · ' + formatFusionPrice(stopLossPrice, targetSym)
          : '仅演示提醒，不改变持仓';
        msg = `${SIMULATED_ALERT_PREFIX} V3-Bear · ${title} ${formatFusionPrice(triggerPrice, targetSym)} · ${ruleSummary}`;
      } else if (tradeSide === 'REV' && isEntry) {
        ruleSummary = '放量砸盘(0.78→1.68x) + 跌破均价线 + 大盘预测斜率 -160亿';
        invalidation = `涨破 ${formatFusionPrice(stopLossPrice, targetSym)}（+2%）防卖飞买回（模拟演练）`;
        msg = `${SIMULATED_ALERT_PREFIX} ETF反T卖开 ${formatFusionPrice(triggerPrice, targetSym)}（防卖飞 ${formatFusionPrice(stopLossPrice, targetSym)}）`;
      } else if (tradeSide === 'REV') {
        ruleSummary = '反T·二次回踩缩量未新低（模拟演练）';
        invalidation = '买回底仓后当日 T+1 冻结，次日开盘恢复可用';
        msg = `${SIMULATED_ALERT_PREFIX} 反T·二次回踩缩量未新低 ${formatFusionPrice(triggerPrice, targetSym)}（差价 +1.49%）`;
      } else if (isEntry) {
        ruleSummary = '缩转放(0.82→1.62x) + 站上均价线 + 大盘预测斜率 +185亿';
        invalidation = `跌破 ${formatFusionPrice(stopLossPrice, targetSym)}（-2%）硬止损`;
        msg = `${SIMULATED_ALERT_PREFIX} 买入触发 ${formatFusionPrice(triggerPrice, targetSym)}（止损 ${formatFusionPrice(stopLossPrice, targetSym)}）`;
      } else {
        ruleSummary = 'T1·二次冲高缩量未新高（模拟演练）';
        invalidation = '本方向平仓后保留当日已用名额';
        msg = `${SIMULATED_ALERT_PREFIX} T1·二次冲高缩量未新高 ${formatFusionPrice(triggerPrice, targetSym)}（浮盈 +1.49%）`;
      }

      const meta: FusionAlertMeta = {
        action,
        preset: cfg.preset,
        strategyId,
        tradeSide,
        v3Source: v3 ? 'A' : undefined,
        targetWeight: v3 || isEtf ? 0.3 : undefined,
        isEntry,
        triggerPrice,
        vwap,
        etfRoll5: isEntry ? 1.62 : 0.88,
        mktProjJumpYi5: tradeSide === 'REV' ? (isEntry ? -160 : 95) : isEntry ? 185 : -140,
        spreadPct: tradeSide === 'REV' ? -0.32 : isEntry ? 0.48 : -0.35,
        exitReason,
        entryPrice: isEntry ? triggerPrice : entryPrice,
        unrealizedPct: isEntry ? 0 : (tradeSide === 'REV' ? -1 : 1) * (triggerPrice / entryPrice - 1) * 100,
        stopLossPrice,
        limitBlocked: false,
        ruleSummary,
        invalidation,
      };

      const simEvent: AlertEventInput = {
        symbol: targetSym,
        name: targetName,
        tradeDate: dateStr,
        minuteIndex,
        eventType: action === 'BUY' ? 'FUSION_BUY' : 'FUSION_SELL',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: null,
        fusionMeta: meta,
        message: msg,
        createdAt: nowMs,
      };

      const dispatched = runtime.alertDispatcher.dispatch(simEvent, { isSimulated: true });
      if (cfg.popupWindowEnabled !== false) {
        runtime.windowManager?.showFusionPopup(dispatched);
      }
      return dispatched;
    }
  );

  ipcMain.handle(IPC_CHANNELS.FUSION_POPUP_DISMISS, (_event, alertId?: number) => {
    runtime.windowManager?.dismissFusionPopup(
      typeof alertId === 'number' && Number.isFinite(alertId) ? alertId : undefined
    );
  });

  ipcMain.handle(IPC_CHANNELS.FUSION_POPUP_GET_QUEUE, () => {
    return runtime.windowManager?.getFusionPopupQueue() ?? [];
  });
}
