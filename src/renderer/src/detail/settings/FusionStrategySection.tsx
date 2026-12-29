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
            场内 ETF 使用正 T #4249 与反 T #258665，每笔目标权重 30%。A 股个股保留原有买入条件，只按正 T #4249 跟踪卖点。信号按分钟收盘判断，最早在下一交易分钟模拟成交，<strong>不会自动下单</strong>。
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
            正 T 先买后卖，反 T 先卖底仓再买回。同一只 ETF 的两个方向共用一份底仓，任一方向等待开仓成交或持仓时，均不能再开仓。按 T+1 规则，当日买入份额冻结，没有可卖底仓时暂停开仓。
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
        <div className="setting-label">ETF 固定规则</div>
        <div className="setting-desc">
          开仓信号时段 09:45–14:30。两侧均有 2% 止损、均价线连续 5 分钟确认及午后量价条件。最迟下一交易日 14:55 发出退出信号。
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
