import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Dashboard, Health, Metrics, SourceDetail } from './types';
import { agentInfo, agentName, AGENTS } from '../../backend/app/agents.js';
import { dateIn } from '../../backend/app/metrics.js';
import { addedColors, calendarOf, detectedAgents, floatingAgent, floatingRange, floatingTrend, matchingSnapshot, monitorShare, monitorSummary } from './floating-data';
import type { AgentDashboardFilters, Calendar, DatePreset, DateRange, UsageSnapshot } from './floating-data';
import { AgentSourceDetails, missingRuntime, useSourceDetails } from './source-details';
import { AgentIcon, Icon, Logo } from './icons';
import { SelfCheck } from './self-check';
import { referenceDashboard } from './pricing';
import './floating.css';
import './floating-cards.css';

type DesktopState = { pinned: boolean; toTray: boolean; docked: boolean };
type Action = 'show-dashboard' | 'minimize' | 'toggle-pin';
declare global {
  interface Window {
    desktop?: {
      getState: () => Promise<DesktopState>;
      command: (action: Action) => Promise<void>;
      openAgentDashboard: (filters: AgentDashboardFilters) => Promise<void>;
      copySourceSummary: (agent: string, summaryId: string) => Promise<void>;
      onState: (callback: (state: DesktopState) => void) => () => void;
    };
  }
}
const exact = (n: number | null) => n === null ? '尚无可靠数据' : new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 }).format(n);
const compact = (n: number | null) => n === null ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : exact(n);
const dollars = (n: number) => n > 0 && n < 0.01 ? '< $0.01' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
function clock(value: string | null, timeZone?: string) {
  return value ? new Intl.DateTimeFormat('zh-CN', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value)) : '尚未采集';
}
function Token({ value }: { value: number | null }) { return <span title={exact(value)} aria-label={exact(value)}>{compact(value)}</span>; }

function AgentTrend({ days }: { days: ReturnType<typeof floatingTrend> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const chart = canvas.current;
    const ctx = chart?.getContext('2d');
    if (!chart || !ctx) return;
    const { width, height } = chart;
    const padding = 5;
    const max = Math.max(1, ...days.map(day => day.value ?? 0));
    const points = days.map(({ value }, index) => value === null ? null : {
      x: padding + (width - 2 * padding) * index / (days.length - 1),
      y: height - padding - (height - 2 * padding) * value / max,
    });

    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = ctx.fillStyle = getComputedStyle(chart).getPropertyValue('--accent').trim();
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    points.forEach((point, index) => {
      if (!point) return;
      if (points[index - 1]) ctx.lineTo(point.x, point.y);
      else ctx.moveTo(point.x, point.y);
    });
    ctx.stroke();
    for (const point of points) {
      if (!point) continue;
      ctx.beginPath();
      ctx.arc(point.x, point.y, 3, 0, 2 * Math.PI);
      ctx.fill();
    }
  }, [days]);

  const description = `每日原始 Token（独立刻度）。${days.map(day => `${day.date}：${exact(day.value)}`).join('；')}`;
  return <div className="card-trend">
    {days.some(day => day.value !== null)
      ? <canvas ref={canvas} width={200} height={60} role="img" aria-label={description} title={description} />
      : <span className="trend-empty" title="暂无可绘制数据">—</span>}
  </div>;
}

// The stylesheet colours the first three sources. Others bring their own accent.
const accent = (color?: string) => ({ '--accent': color } as React.CSSProperties);

function Cost({ cost, uncertain, fallback, official }: { cost: number | null; uncertain: boolean; fallback?: boolean; official?: number }) {
  const value = cost == null ? '—' : uncertain && cost === 0 ? '未知' : dollars(cost) + (uncertain ? ' + 未知' : '');
  return <span className={uncertain ? 'uncertain' : ''} title={cost == null ? '暂无可靠费用数据'
    : 'USD 估算或记录值 ' + exact(cost) + (uncertain ? ' · 定价不完整' : '') + (fallback ? ' · 含回退估算' : '')
      + (official ? ' · 其中按 OpenAI 官网估算 ' + exact(official) + ' USD（标准短上下文，30 分钟写入）' : '')}>
    {value}{!!official && <span className="fallback"> · 官网估算</span>}{fallback && <span className="fallback"> · 回退估算</span>}
  </span>;
}

function UsageBar({ value, total }: { value: number | null; total: number | null }) {
  const share = monitorShare(value, total);
  const description = share == null ? '暂无可比占比' : '占已知原始用量 ' + (share * 100).toFixed(2) + '%';
  return <div className={'usage-track' + (share == null ? ' no-share' : '')} role="img" aria-label={description} title={description}>
    {share != null && <span style={{ width: share * 100 + '%' }} />}
  </div>;
}

function Components({ row, agent }: { row: Metrics; agent: string }) {
  return <div className="breakdown">
    <dl>
      <div><dt>新鲜 Token</dt><dd>{exact(row.freshTokens)}</dd></div>
      <div><dt>缓存占比</dt><dd>{row.cacheShare == null ? '—' : (row.cacheShare * 100).toFixed(1) + '%'}</dd></div>
      <div><dt>输入</dt><dd>{exact(row.inputTokens)}</dd></div>
      <div><dt>输出</dt><dd>{exact(row.outputTokens)}</dd></div>
      <div><dt>缓存读取</dt><dd>{exact(row.cacheReadTokens)}</dd></div>
      <div><dt>缓存创建</dt><dd>{exact(row.cacheCreationTokens)}</dd></div>
      <div><dt>额外量</dt><dd>{row.extraTokens == null ? '无法归属' : exact(row.extraTokens)}</dd></div>
    </dl>
    <p className={agentInfo(agent)?.overcounted ? 'uncertain' : ''}>{agentInfo(agent)?.note ?? '新鲜用量为输入与输出之和。'}</p>
    {row.reference && <p>其中 {dollars(row.reference.officialUsd)} 按 OpenAI 官网估算，采用标准短上下文和 30 分钟缓存写入价。仅供参考。</p>}
    {row.unpricedModels.length > 0 && <p className="uncertain">缺少定价 · {row.unpricedModels.join('、')}</p>}
  </div>;
}

function AgentCard({ agent, color, data, range, loading, error, onOpen, source, sourceFailed, now, calendar, total }: {
  agent: string; color: string; data: Dashboard | null; range: DateRange | null; loading: boolean; error: string;
  onOpen: (filters: AgentDashboardFilters) => Promise<void>;
  source?: SourceDetail; sourceFailed: boolean; now: number; calendar: Calendar; total: number | null;
}) {
  const card = floatingAgent(agent, data), row = card.metrics, name = agentName(agent);
  const days = floatingTrend(agent, data, range);
  const filters = range && { agent, ...range };
  const incomplete = !!row && (row.pricingUncertain || row.unpricedModels.length > 0);
  const note = card.sourceFailed ? row ? '上次记录' : '来源暂不可用'
    : card.sourcePartial ? row ? '' : '本期未见记录'
    : card.status === 'missing' ? data?.health.collecting ? '正在采集' : '未检测到' : card.status === 'empty' ? '本期无记录' : !data ? loading ? '读取中…' : error ? '读取失败' : '请选择日期' : '';
  return <article className={`agent-card ${agent}`} style={accent(color)} aria-label={name + ' 用量'}>
    <details className="usage-detail">
      <summary aria-label={name + ' 用量明细'}>
        <span className="agent-name"><AgentIcon agent={agent} />{name}<Icon name="down" size={14} /></span>
        {days.length > 0 && <AgentTrend days={days} />}
        <span className="agent-amount">
          <b>{row?.totalTokens == null ? '—' : exact(row.totalTokens)}</b>
          <small>{note && <span>{note}{row && ' · '}</span>}{!!row?.totalTokens && agentInfo(agent)?.overcounted && <span className="uncertain">数值偏高 · </span>}{row && <Cost cost={row.totalCost} uncertain={incomplete} official={row.reference?.officialUsd} fallback={row.isFallback} />}</small>
        </span>
        <UsageBar value={row?.totalTokens ?? null} total={total} />
      </summary>
      {row ? <Components row={row} agent={agent} /> : <p className="no-data">{note}，没有可显示的明细。</p>}
    </details>
    <div className="source-line">
      <AgentSourceDetails agent={agent} name={name} detail={source} failed={sourceFailed} now={now} calendar={calendar} />
      {filters && <a className="agent-card-link" href={`/?${new URLSearchParams(filters)}`} aria-label={`在完整看板查看 ${name} 用量`} draggable={false}
        onClick={event => {
          if (!window.desktop) return;
          event.preventDefault();
          void onOpen(filters);
        }}>看板 <Icon name="arrow" size={12} /></a>}
    </div>
  </article>;
}

function ModelList({ view, colors }: { view: ReturnType<typeof monitorSummary>; colors: Record<string, string> }) {
  return <section className="model-list" aria-label="按模型查看用量">
    {view.models.map(row => {
      const { agent } = row, tokens = row.totalTokens ?? row.componentTokens;
      return <details className={'usage-detail ' + agent} style={accent(colors[agent])} key={JSON.stringify([agent, row.model])}>
        <summary>
          <span className="agent-name"><AgentIcon agent={agent} /><span title={row.model}>{row.model}</span></span>
          <span className="agent-amount">
            <b title={row.totalTokens == null ? '同一天多个模型共有的推理等额外量无法拆分，此处为四类已知用量之和' : undefined}>{row.totalTokens == null && '≥ '}{exact(tokens)}</b>
            <small><Cost cost={row.totalCost} uncertain={row.pricingUncertain || !!row.unpricedModels.length} official={row.reference?.officialUsd} fallback={row.isFallback} /></small>
          </span>
          <UsageBar value={tokens} total={view.tokens} />
          <small>{agentName(agent)} · 展开明细</small>
        </summary>
        <Components row={row} agent={agent} />
      </details>;
    })}
    {!view.models.length && <p className="no-data">所选日期没有可显示的模型记录。</p>}
  </section>;
}

function Floating() {
  const [preset, setPreset] = useState<DatePreset>('today');
  const [customDate, setCustomDate] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [state, setState] = useState<DesktopState>({ pinned: false, toTray: false, docked: false });
  const [showModels, setShowModels] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [nativeError, setNativeError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(Date.now());
  const sequence = useRef(0);
  const calendar = calendarOf(health), { timezone } = calendar;
  const today = dateIn(timezone, new Date(now));
  const range = floatingRange(preset, customDate ?? today, today);
  const data = matchingSnapshot(snapshot, range);

  const load = useCallback(async () => {
    const current = ++sequence.current, at = new Date();
    setNow(at.getTime());
    const day = dateIn(timezone, at), wanted = floatingRange(preset, customDate ?? day, day);
    if (!wanted) { setLoading(false); setError(''); return; }
    setLoading(true);
    try {
      const params = new URLSearchParams(wanted);
      const response = await fetch(`/api/dashboard?${params}`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('读取失败');
      const result = referenceDashboard(await response.json() as Dashboard);
      if (current !== sequence.current) return;
      setSnapshot({ range: wanted, data: result }); setHealth(result.health); setError('');
    } catch {
      if (current === sequence.current) setError('无法读取所选期间。相同期间的已保存数据仍会显示，其他期间的数据不会混入。');
    } finally { if (current === sequence.current) setLoading(false); }
  }, [preset, customDate, timezone]);

  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
    void load();
    const visible = () => { if (document.visibilityState === 'visible') void load(); };
    window.addEventListener('focus', load); document.addEventListener('visibilitychange', visible);
    return () => { ++sequence.current; window.removeEventListener('focus', load); document.removeEventListener('visibilitychange', visible); };
  }, [load]);
  useEffect(() => {
    const timer = window.setInterval(() => void load(), health?.collecting || refreshing ? 3000 : 20000);
    return () => window.clearInterval(timer);
  }, [load, health?.collecting, refreshing]);
  useEffect(() => {
    const bridge = window.desktop;
    if (!bridge) return;
    let active = true, received = false;
    const unsubscribe = bridge.onState(value => { received = true; if (active) setState(value); });
    void bridge.getState().then(value => { if (active && !received) setState(value); }).catch(() => { if (active) setNativeError('窗口状态暂不可用。'); });
    return () => { active = false; unsubscribe(); };
  }, []);
  async function command(action: Action) {
    if (!window.desktop) return;
    try { await window.desktop.command(action); setNativeError(''); }
    catch { setNativeError('窗口操作失败，请重试。'); }
  }
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]') ||
        event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      void command('minimize');
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  async function openAgentDashboard(filters: AgentDashboardFilters) {
    try { await window.desktop?.openAgentDashboard(filters); setNativeError(''); }
    catch { setNativeError('无法打开完整看板，请再次点击卡片。'); }
  }
  async function refresh() {
    setRefreshing(true);
    try {
      const response = await fetch('/api/refresh', { method: 'POST', headers: { 'X-Dashboard-Request': '1' }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('采集失败');
      const status = await fetch('/api/health', { signal: AbortSignal.timeout(15000) });
      if (status.ok) setHealth(await status.json() as Health);
      await load();
    } catch { setError('未能启动采集；当前显示的是已保存数据。'); }
    finally { setRefreshing(false); }
  }
  const busy = refreshing || health?.collecting || checking;
  const sourceDetails = useSourceDetails(Boolean(busy));
  const setup = missingRuntime(sourceDetails.details);
  const stale = !!health?.lastSuccess && now - Date.parse(health.lastSuccess) > 15 * 60_000;
  const unhealthy = health?.status === 'error' || health?.status === 'warning';
  const historyOnly = health?.status === 'warning' && health.sources.some(source => source.status === 'partial')
    && health.sources.every(source => ['ok', 'partial', 'absent'].includes(source.status));
  const native = !!window.desktop;
  // A finished scan that found nothing is not a pending first collection.
  const nothingFound = health?.status === 'empty' && !!health.lastAttempt;
  const view = monitorSummary(data);
  const agents = detectedAgents(health), colors = addedColors(agents);
  // With many sources, the unused ones fold away. Judge by the last loaded period
  // while another loads, so the list does not jump.
  const unused = (agent: string) => { const card = floatingAgent(agent, data ?? snapshot?.data ?? null); return card.status === 'empty' || card.retired && !card.metrics; };
  const quiet = agents.length > 4 ? agents.filter(unused) : [];
  const card = (agent: string) => <AgentCard key={agent} agent={agent} color={colors[agent]} data={data} total={view.tokens} range={range}
    loading={loading || Boolean(range && !data && !error)} error={error} onOpen={openAgentDashboard}
    source={sourceDetails.details.find(row => row.agent === agent)} sourceFailed={sourceDetails.failed} now={Math.max(now, sourceDetails.checkedAt)} calendar={calendar} />;
  const minimizeLabel = state.toTray ? '收至系统托盘' : '最小化到任务栏';
  const pinLabel = state.docked ? (state.pinned ? '取消固定，恢复自动隐藏' : '固定展开，停止自动隐藏')
    : (state.pinned ? '取消置顶' : '窗口置顶');
  const period = range && (range.since === range.until ? range.since : range.since + ' — ' + range.until);
  const switchView = (models: boolean) => {
    setShowModels(models);
    if (panel.current) panel.current.scrollTop = 0;
  };
  return <><main className="floating-app">
    <header className="titlebar">
      <div className="brand" title={state.docked ? '向下拖离顶部可解除停靠' : '拖到屏幕顶部可停靠，右键查看更多操作'}><Logo /><strong>AI Usage Dashboard</strong></div>
      <div className="window-actions">
        <button className="refresh" aria-label="刷新用量" title="刷新用量" disabled={!!busy} onClick={() => void refresh()}><Icon name="refresh" /></button>
        {native && <>
          <button className="pin" title={pinLabel} aria-label={pinLabel} aria-pressed={state.pinned}
            onClick={() => void command('toggle-pin')}><Icon name="pin" /></button>
          <button title={minimizeLabel + ' · 右键可切换'} aria-label={minimizeLabel} onClick={() => void command('minimize')}><Icon name="hide" size={18} /></button>
        </>}
      </div>
    </header>
    <section className="date-controls" aria-label="共用的日期筛选">
      <div className="presets">{([['today','今天'],['3','近 3 天'],['7','近 7 天'],['30','近 30 天'],['custom','自选']] as const).map(([value,label]) =>
        <button key={value} aria-pressed={preset === value} onClick={() => setPreset(value)}>{value === 'custom' && <Icon name="calendar" size={13} />}{label}</button>)}</div>
    </section>
    <div className="widget-content" ref={panel}>
      <div className="range-line">
        {preset === 'custom' ? <label className="custom-date" title={calendar.note}>日期<input aria-label="自选单日" type="date" max={today} value={customDate ?? today} onChange={event => setCustomDate(event.target.value)} />{calendar.name}</label>
          : <span title={calendar.note}>{period} · {calendar.name}</span>}
        {loading ? <small>读取中…</small> : <span>{busy ? '正在检查更新…' : '更新于 ' + clock(health?.lastSuccess ?? null, timezone)}</span>}
      </div>
      {!range && <p className="notice">请选择今天或之前的有效日期。</p>}
      {(error || nativeError) && <div className="notice failure" role="alert">{error || nativeError}{error && <button onClick={() => void load()}>重试</button>}</div>}
      {(stale || unhealthy && !historyOnly || !health?.lastSuccess && !!health && !busy && !nothingFound) && <div className="notice" role="status">{setup ?? (stale ? '超过 15 分钟未更新，以下为已保存数据。' : unhealthy ? '部分来源无法更新，请查看来源状态或自检。' : '正在等待首次成功采集。')}</div>}
      <section className="monitor-total" aria-label="全部来源的期间合计">
        <div className="total-caption">{view.limited ? '已知原始用量' : '原始总用量'} <span>· TOKENS</span></div>
        <div className="total-value" dir="ltr">{view.tokens == null ? '—' : exact(view.tokens)}</div>
        <div className="summary-sub">
          <span>新鲜 <b title="输入 + 输出"><Token value={view.fresh} /></b></span>
          <span>参考费用 <Cost cost={view.cost} uncertain={view.uncertain} official={view.officialUsd} fallback={view.fallback} /></span>
          {view.overcounted.length > 0 && <span className="uncertain">含 {view.overcounted.map(agentName).join('、')} 的偏高计数</span>}
        </div>
      </section>
      <div className="list-heading"><span>{showModels ? '模型' : '来源'} · 已知用量占比</span><span>原始 Token / USD</span></div>
      {showModels ? <ModelList view={view} colors={colors} /> : <section className="agent-grid" aria-label="各来源用量">
        {agents.filter(agent => !quiet.includes(agent)).map(card)}
        {quiet.length > 0 && <details className="quiet-sources">
          <summary>本期无记录 · {quiet.length} 个来源 <Icon name="down" size={12} /></summary>
          {quiet.map(card)}
        </details>}
        {nothingFound && !agents.length && <p className="no-data">还没有检测到用量。可自动识别 {AGENTS.map(agent => agent.name).join('、')}，使用后会在下次采集时出现，无需设置。</p>}
      </section>}
    </div>
    <footer className="widget-toolbar">
      <div className="view-switch" aria-label="切换显示">
        <button aria-pressed={!showModels} onClick={() => switchView(false)}><Icon name="grid" size={14} />来源</button>
        <button aria-pressed={showModels} onClick={() => switchView(true)}><Icon name="layers" size={15} />模型</button>
      </div>
      <SelfCheck reload={load} onBusy={setChecking} disabled={refreshing} calendar={calendar} />
      {native ? <button className="open-dashboard" onClick={() => void command('show-dashboard')}>完整看板 <Icon name="arrow" size={15} /></button>
        : <a className="open-dashboard" href="/">完整看板 <Icon name="arrow" size={15} /></a>}
    </footer>
  </main>
    {native && <button className="dock-tab" aria-label="展开 AI Usage 用量监视器" tabIndex={-1}>
      <Logo /><strong>AI Usage</strong><Icon name="down" size={13} />
    </button>}
  </>;
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><Floating /></React.StrictMode>);
