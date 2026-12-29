import { useState } from 'react';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../../../core/fusionStrategyEngine';
import type {
  FusionStrategyConfig,
  FusionTradeSide,
  MonitorConfig,
} from '../../../../shared/types';

export interface FusionStrategySectionProps {
  monitorConfig: MonitorConfig | null;
  savingMonitor: boolean;
  onApplyMonitorPatch: (patch: Partial<MonitorConfig>) => Promise<void>;
}

/** ETF 正反 T 互斥，个股只做正 T。 */
export function FusionStrategySection({
  monitorConfig,
  savingMonitor,
  onApplyMonitorPatch,
}: FusionStrategySectionProps) {
  const cfg: FusionStrategyConfig =
    monitorConfig?.fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
  const [simFeedback, setSimFeedback] = useState<string | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const patchFusion = async (patch: Partial<FusionStrategyConfig>) => {
    await onApplyMonitorPatch({
      fusionStrategy: {
        ...cfg,
        ...patch,
      },
    });
  };

  const handleSimulate = async (
    action: 'BUY' | 'SELL',
    side: FusionTradeSide,
    label: string
  ) => {
    setSimBusy(true);
    setSimFeedback(null);
    try {
      await window.api.simulateFusionAlert(action, undefined, side);
      setSimFeedback(`已触发「${label}」模拟做 T 置顶弹窗`);
    } catch (err: unknown) {
      setSimFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSimBusy(false);
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>做 T 实时策略与置顶弹窗</span>
        <span className="badge badge-compact badge-flat">
          fusion-12.28 互斥版
        </span>
      </h2>

      <div className="setting-row">
        <div>
          <div className="setting-label">启用自选标的做 T 实时监控</div>
          <div className="setting-desc">
            场内 ETF 同时监控普通正 T #4249 和低开修复 #15470，可另启用反 T #258665。每笔目标权重 30%。A 股个股只做原有正 T #4249。按分钟收盘判断，最早在下一交易分钟模拟成交，<strong>不会自动下单</strong>。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={savingMonitor}
            onChange={(e) => void patchFusion({ enabled: e.target.checked })}
          />
          <span>{cfg.enabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">ETF 启用反 T 卖开</div>
          <div className="setting-desc">
            正 T 先买后卖，反 T 先卖底仓再买回。同一只 ETF 的两种正 T 买点共用每日一次的开仓名额，并与反 T 共用一份底仓。等待开仓成交或持仓时不能再开仓。按 T+1 规则，当日买入份额冻结，没有可卖底仓时暂停开仓。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.etfReverseEnabled}
            disabled={savingMonitor || !cfg.enabled}
            onChange={(e) => void patchFusion({ etfReverseEnabled: e.target.checked })}
          />
          <span>{cfg.etfReverseEnabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">触发后立刻弹出独立置顶提醒窗</div>
          <div className="setting-desc">
            屏幕右下角置顶弹出且不抢键盘焦点，即使主悬浮窗已隐藏也会立刻弹出提醒并播报专属提示音。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.popupWindowEnabled}
            disabled={savingMonitor || !cfg.enabled}
            onChange={(e) => void patchFusion({ popupWindowEnabled: e.target.checked })}
          />
          <span>{cfg.popupWindowEnabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row setting-row-stack">
        <div className="setting-label">ETF 低开修复正 T #15470</div>
        <div className="setting-desc">
          仅当正式开盘价较昨收低至少 1% 且不足 2.5% 时，全天观察至 14:59。盘中急跌不能替代低开。价格仍低于开盘价且连续 2 个交易分钟未创新低时发出买入信号，每天只取第一次。平低不重新计时。
          <br />
          低开修复使用 #4249 + D，取消午后滞涨卖点。开仓当天首次满足均价线止损时，若均价高于买入成交时的均价，连续确认由 5 分钟延长至 15 分钟（含已累计时间）。2% 硬止损和其他卖点仍有效。
        </div>
      </div>

      <div className="setting-row setting-row-stack">
        <div className="setting-label">ETF 固定规则</div>
        <div className="setting-desc">
          普通正 T 与反 T 的开仓信号时段为 09:45–14:30。两侧均有 2% 止损、均价线连续 5 分钟确认及午后量价条件。最迟下一交易日 14:55 发出退出信号。
          <br />
          正 T 卖出检查 45 / 60 分钟二冲失败、高点回落与缩量创新高后回落。
          <br />
          反 T 买回检查 60 分钟二探失败，或下跌至少 3.5% 后从低点反弹 0.4%。
        </div>
      </div>

      <div className="setting-row" style={{ flexWrap: 'wrap', gap: '8px' }}>
        <div>
          <div className="setting-label">即时测试弹窗与提示音</div>
          <div className="setting-desc">
            仅做模拟演练（明确标注「模拟测试」），不会修改实盘持仓跟踪状态。
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-surge"
            disabled={simBusy}
            onClick={() => void handleSimulate('BUY', 'FWD', '正T买入')}
          >
            测正T买入
          </button>
          <button
            type="button"
            className="btn btn-shrink"
            disabled={simBusy}
            onClick={() => void handleSimulate('SELL', 'FWD', '正T卖出')}
          >
            测正T卖出
          </button>
          <button
            type="button"
            className="btn btn-shrink"
            disabled={simBusy}
            onClick={() => void handleSimulate('SELL', 'REV', 'ETF反T卖开')}
          >
            测ETF反T卖开
          </button>
          <button
            type="button"
            className="btn btn-surge"
            disabled={simBusy}
            onClick={() => void handleSimulate('BUY', 'REV', 'ETF反T买回')}
          >
            测ETF反T买回
          </button>
        </div>
      </div>
      {simFeedback && (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '6px' }}>
          {simFeedback}
        </div>
      )}
    </section>
  );
}
