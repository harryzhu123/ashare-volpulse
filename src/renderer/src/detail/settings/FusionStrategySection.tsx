import { useState } from 'react';
import { DEFAULT_FUSION_STRATEGY_CONFIG, getFusionPresetConfig } from '../../../../core/fusionStrategyEngine';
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

export function FusionStrategySection({
  monitorConfig,
  savingMonitor,
  onApplyMonitorPatch,
}: FusionStrategySectionProps) {
  const cfg: FusionStrategyConfig =
    monitorConfig?.fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
  const isBear = cfg.preset === 'v3_bear';
  const activePreset = isBear ? 'v3_bear' : 'high_avg_ref';
  const [simFeedback, setSimFeedback] = useState<string | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const patchFusion = async (patch: Partial<FusionStrategyConfig>) => {
    // 切换时仅保留三个用户开关，避免把上一套参数写回另一套策略。
    const base = patch.preset ? {
      ...getFusionPresetConfig(patch.preset),
      enabled: cfg.enabled,
      popupWindowEnabled: cfg.popupWindowEnabled,
      etfReverseEnabled: cfg.etfReverseEnabled,
    } : cfg;
    await onApplyMonitorPatch({
      fusionStrategy: {
        ...base,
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
          {isBear ? 'V3-Bear · #28791' : 'fusion-12.28 互斥版'}
        </span>
      </h2>

      <div className="setting-row">
        <div>
          <div className="setting-label">做 T 策略</div>
          <div className="setting-desc">
            切换后立即用于新信号。已持仓和等待成交的信号仍按原策略跟踪。
          </div>
        </div>
        <div className="segmented-group" role="group" aria-label="做 T 策略" style={{ flexShrink: 0 }}>
          {(['high_avg_ref', 'v3_bear'] as const).map((preset) => {
            const active = activePreset === preset;
            return (
              <button
                key={preset}
                type="button"
                aria-pressed={active}
                className={active ? 'seg-btn active' : 'seg-btn'}
                disabled={savingMonitor || !monitorConfig}
                onClick={() => {
                  if (!active) void patchFusion({ preset });
                }}
              >
                {preset === 'v3_bear' ? 'V3-Bear' : 'fusion-12.28'}
              </button>
            );
          })}
        </div>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">启用自选标的做 T 实时监控</div>
          <div className="setting-desc">
            {isBear
              ? '场内 ETF 和 A 股个股均可做普通正反 T、低开修复和急跌修复。每笔目标权重 30%。参数按科创50 ETF（588000）选定，不随牛熊切换。'
              : '场内 ETF 同时监控普通正 T #4249 和低开修复 #15470，可另启用反 T #258665。每笔目标权重 30%。A 股个股只做原有正 T #4249。'}
            按分钟收盘判断，最早在下一交易分钟模拟成交，<strong>不会自动下单</strong>。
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
          <div className="setting-label">{isBear ? 'ETF 和个股' : 'ETF'} 启用反 T 卖开</div>
          <div className="setting-desc">
            正 T 先买后卖，反 T 先卖底仓再买回。同一标的共用一份底仓，每个方向每日最多开仓一次。持仓、等待成交或底仓因 T+1 冻结时暂停开仓。关闭反 T 后仍跟踪已有反 T 的回补。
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

      {isBear ? <BearRules /> : <LegacyRules />}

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
            onClick={() => void handleSimulate('SELL', 'REV', '反T卖开')}
          >
            测反T卖开
          </button>
          <button
            type="button"
            className="btn btn-surge"
            disabled={simBusy}
            onClick={() => void handleSimulate('BUY', 'REV', '反T买回')}
          >
            测反T买回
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

function BearRules() {
  return (
    <>
      <div className="setting-row setting-row-stack">
        <div className="setting-label">A · 普通正反 T</div>
        <div className="setting-desc">
          正 T 观察 09:55–14:30，反 T 观察 10:00–14:00。结合均价线、5 分钟涨跌幅、量比及沪深预测成交额变化判断入场。
          <br />
          硬止损 1.5%。均价线越界 0.25% 后，基本确认 6 分钟，顺向确认 40 分钟。正 T 只保留 60 分钟二冲，反 T 不检查二探。
        </div>
      </div>
      <div className="setting-row setting-row-stack">
        <div className="setting-label">B · 低开修复　C · 急跌修复</div>
        <div className="setting-desc">
          低开至少 1% 且不足 2.5% 时，观察开盘价下方连续 2 分钟未创新低的机会。
          <br />
          平开或高开时，前 18 分钟内首次较开盘价下跌至少 0.625%，从当分钟起至其后第 5 分钟，寻找开盘价下方放量反弹至少 0.2% 的机会。
          <br />
          修复只做正 T，与普通信号同时出现时优先。硬止损 2%，只检查 45 分钟二冲。均价线基本确认均为 5 分钟，顺向确认低开为 5 分钟、急跌为 15 分钟。
        </div>
      </div>
    </>
  );
}

function LegacyRules() {
  return (
    <>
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
    </>
  );
}
