import React, { useEffect, useState } from 'react';
import { agentInfo, sortAgents } from '../../backend/app/agents.js';
import { dateIn } from '../../backend/app/metrics.js';
import type { PeriodComparisonData, ComparisonPeriod, ComparisonStatus } from './types';
import { referencePrice } from './pricing';
import './period-comparison.css';

const whole = new Intl.NumberFormat('zh-CN');
const signedWhole = new Intl.NumberFormat('zh-CN', { signDisplay: 'exceptZero' });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const signedUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6, signDisplay: 'exceptZero' });
const updatedAt = (time: number, timeZone: string) => new Intl.DateTimeFormat('zh-CN', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(time);
const statusLabel: Record<ComparisonStatus, string> = {
  ok: '来源正常', partial: '已同步 · 历史待核对', abnormal: '来源异常', stale: '来源待更新', missing: '未检测到来源', absent: '未再读到记录',
};
const metrics = [
  ['totalTokens', '原始 Token'],
  ['freshTokens', '新鲜 Token'],
  ['totalCost', '费用估算（USD）'],
] as const;
type Metric = typeof metrics[number][0];
const unavailablePeriod: ComparisonPeriod = { hasRecords: false, metrics: null };

function money(value: number, signed = false) {
  if (value !== 0 && Math.abs(value) < 0.000001) {
    return signed ? '≈ $0.00' : '< $0.000001';
  }
  return (signed ? signedUsd : usd).format(value);
}

function PeriodValue({ period, metric }: { period: ComparisonPeriod; metric: Metric }) {
  const { hasRecords } = period;
  const totals = period.metrics && referencePrice(period.metrics);
  if (!totals) return <span className="muted">—</span>;
  const value = totals[metric];
  if (value === null) return <span className="muted">不可归属</span>;
  if (!hasRecords) return <span>{metric === 'totalCost' ? '$0.00' : '0'} <small className="muted">无记录</small></span>;
  if (metric !== 'totalCost') return <>{whole.format(value)}</>;
  const incomplete = totals.pricingUncertain || totals.unpricedModels.length > 0;
  return <span>
    {incomplete
      ? <span className="uncertain" title={totals.unpricedModels.join('、')}>{value > 0 ? money(value) + ' + 未知' : '未知'}</span>
      : money(value)}
    {totals.reference && <small className="uncertain" title={'官网估算部分 ' + money(totals.reference.officialUsd)}> 含官网估算</small>}
    {totals.isFallback && <small className="uncertain"> 含回退估算</small>}
  </span>;
}

function MetricCell({ current, previous, delta, metric }: {
  current: ComparisonPeriod; previous: ComparisonPeriod; delta: number | null; metric: Metric;
}) {
  return <td>
    <dl className="comparison-values">
      <div><dt>最近</dt><dd><PeriodValue period={current} metric={metric} /></dd></div>
      <div><dt>前期</dt><dd><PeriodValue period={previous} metric={metric} /></dd></div>
      <div className="comparison-delta"><dt>差额</dt><dd>{delta === null
        ? <span className="muted">暂不可比</span>
        : metric === 'totalCost' ? money(delta, true) : signedWhole.format(delta)}</dd></div>
    </dl>
  </td>;
}

export function PeriodComparison({ agentLabel, refreshKey, calendar }: {
  agentLabel: (agent: string) => string; refreshKey: string; calendar: string;
}) {
  const [now, setNow] = useState(() => new Date());
  const [snapshot, setSnapshot] = useState<PeriodComparisonData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let request: AbortController | undefined;
    const load = async () => {
      request?.abort();
      const current = new AbortController();
      request = current;
      setNow(new Date());
      try {
        const response = await fetch('/api/period-comparison', { signal: AbortSignal.any([current.signal, AbortSignal.timeout(10000)]) });
        if (!response.ok) throw new Error('Period comparison unavailable');
        const result = await response.json() as PeriodComparisonData;
        if (current.signal.aborted) return;
        setNow(new Date());
        setSnapshot(result);
        setFailed(false);
      } catch {
        if (!current.signal.aborted) setFailed(true);
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    void load();
    const timer = window.setInterval(load, 30000);
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', onVisible);
      request?.abort();
    };
  }, [refreshKey]);

  const data = snapshot && snapshot.today === dateIn(snapshot.timezone, now) && !failed ? snapshot : null;
  const agentNames = sortAgents(data?.agents.map(row => row.agent) ?? []);
  const byStart = agentNames.filter(agent => agentInfo(agent)?.byStart).map(agentLabel);

  return <section className="comparison panel" aria-labelledby="period-comparison-heading">
    <div className="section-heading">
      <div>
        <h2 id="period-comparison-heading">周期对比</h2>
        <p>{calendar} · 两段各 7 个完整日 · 今天不计入 · 显示所有 Agent</p>
      </div>
    </div>
    {data ? <>
      <dl className="comparison-ranges">
        <div><dt>最近 7 天</dt><dd>{data.current.since} 至 {data.current.until}</dd></div>
        <div><dt>前 7 天</dt><dd>{data.previous.since} 至 {data.previous.until}</dd></div>
      </dl>
      <div className="table-scroll comparison-scroll" tabIndex={0} aria-label="各 Agent 的周期对比">
        <table>
          <thead><tr><th scope="col">Agent / 来源</th>{metrics.map(([key, title]) => <th key={key} scope="col">{title}</th>)}</tr></thead>
          <tbody>{agentNames.map(agent => {
            const row = data.agents.find(item => item.agent === agent);
            const status = row?.status ?? 'missing';
            const lastSuccess = row?.lastSuccess ? Date.parse(row.lastSuccess) : NaN;
            return <tr key={agent}>
              <th scope="row">
                <strong>{agentLabel(agent)}</strong>
                <small className={status === 'ok' ? 'muted' : 'uncertain'}>{statusLabel[status]}</small>
                {status !== 'ok' && Number.isFinite(lastSuccess) && <small className="muted">上次成功 {updatedAt(lastSuccess, data.timezone)}</small>}
              </th>
              {metrics.map(([key]) => <MetricCell key={key} metric={key}
                current={row?.current ?? unavailablePeriod} previous={row?.previous ?? unavailablePeriod}
                delta={key === 'totalCost' ? row?.delta.referenceCost ?? row?.delta.totalCost ?? null : row?.delta[key] ?? null} />)}
            </tr>;
          })}</tbody>
        </table>
        {!agentNames.length && <div className="empty">尚未检测到可对比的来源。</div>}
      </div>
      <p className="accounting-note">差额为最近一期减去前一期。历史待核对、来源异常、待更新或未再读到记录时只显示已有记录。{byStart.length > 0 && byStart.join('、') + ' 按会话开始日归属。'}</p>
    </> : <div className="empty" role="status">{failed ? '暂时无法读取周期对比，请稍后重试。' : '正在读取周期对比…'}</div>}
  </section>;
}
