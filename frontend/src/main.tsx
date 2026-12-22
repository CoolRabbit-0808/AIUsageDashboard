import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Area, Bar, ComposedChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Dashboard, Health, Metrics } from './types';
import { agentInfo, agentName as label, AGENTS, NEWER_CCUSAGE_VERSION, sortAgents } from '../../backend/app/agents.js';
import { dateIn, localTimezone } from '../../backend/app/metrics.js';
import { agentColors, calendarOf, detectedAgents, emptySourceNotice, floatingAgent, needsRefresh, readAgentDashboardFilters, recentlyAbsent } from './floating-data';
import type { AgentDashboardFilters } from './floating-data';
import { PeriodComparison } from './period-comparison';
import { SelfCheck } from './self-check';
import { Icon, Logo } from './icons';
import { missingRuntime, useSourceDetails } from './source-details';
import { referenceDashboard } from './pricing';
import './styles.css';

type Colors = Record<string, string>;
const exact = (n: number | null) => n === null ? '不可精确归属' : new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 }).format(n);
const compact = (n: number | null) => n === null ? '—' : Math.abs(n) >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : Math.abs(n) >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : exact(n);
const usd = (n: number) => n > 0 && n < .01 ? '< $0.01' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(n);
const percent = (n: number | null) => n === null ? '—' : `${(n * 100).toFixed(1)}%`;
function dateOffset(date: string, days: number) { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
function timestamp(s: string | null, timeZone?: string) { return s ? new Intl.DateTimeFormat('zh-CN', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(s)) : '尚未采集'; }
const metricOptions = [ ['totalTokens', '原始总量'], ['freshTokens', '新鲜用量'], ['inputTokens', '输入'], ['outputTokens', '输出'], ['cacheReadTokens', '缓存读取'], ['cacheCreationTokens', '缓存创建'], ['totalCost', '费用（USD）'] ] as const;
type MetricKey = typeof metricOptions[number][0];
type ChartPoint = { date: string; values: Record<string, number | null>; estimated: Record<string, boolean>; costUnknown: Record<string, boolean> };
function chartPoints(data: Dashboard | null, metric: MetricKey, since: string, until: string, gaps: Set<string>, absent: Set<string>): ChartPoint[] {
  if (!data?.daily.length) return [];
  const days = new Map(data.daily.map(day => [day.date, day]));
  const observedDates = [...days.keys()].sort();
  const first = since || observedDates[0]; const last = until || observedDates.at(-1)!;
  const span = Math.round((Date.parse(`${last}T12:00:00Z`) - Date.parse(`${first}T12:00:00Z`)) / 86400000) + 1;
  const dates = span > 0 && span <= 3660 ? Array.from({ length: span }, (_, i) => dateOffset(first, i)) : observedDates;
  return dates.map(date => {
    const day = days.get(date);
    const values: Record<string, number | null> = {}; const costUnknown: Record<string, boolean> = {};
    const estimated: Record<string, boolean> = {};
    for (const key of ['combined', ...data.agents.map(a => a.agent)]) {
      const row = key === 'combined' ? day : day?.agents.find(a => a.agent === key);
      const unknown = !!row && (row.pricingUncertain || row.unpricedModels.length > 0);
      // A failed source can only show dates present in its saved snapshot.
      if (!row) values[key] = (key === 'combined' ? gaps.size > 0 : gaps.has(key) || absent.has(key)) ? null : 0;
      else values[key] = metric === 'totalCost' && unknown && row.totalCost === 0 ? null : row[metric];
      costUnknown[key] = unknown;
      estimated[key] = !!row?.reference;
    }
    return { date, values, costUnknown, estimated };
  });
}
function Cost({ row, badge = true }: { row: Metrics; badge?: boolean }) {
  const incomplete = row.pricingUncertain || row.unpricedModels.length > 0;
  const note = row.reference
    ? ' · 其中 ' + exact(row.reference.officialUsd) + ' USD 按 OpenAI 官网估算（' + row.reference.models.join('、') + '）'
    : ' · ccusage 估算或记录值';
  return <span className={incomplete ? 'cost uncertain' : 'cost'}
    title={exact(row.totalCost) + ' USD' + note + (incomplete ? ' · 定价不完整' : '')}>
    {incomplete && row.totalCost === 0 ? '未知' : usd(row.totalCost)}
    {incomplete && row.totalCost > 0 && <small> + 未知</small>}
    {badge && row.reference && <small className="official-price"> · 含官网估算</small>}
  </span>;
}
function Token({ value }: { value: number | null }) { return <span className="number" title={exact(value)}>{compact(value)}</span>; }
function ChartTip({ active, payload, metric, series, colors }: { active?: boolean; payload?: readonly { payload?: ChartPoint }[]; metric: MetricKey; series: string[]; colors: Colors }) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  return <div style={{ background: '#18253a', border: '1px solid #34425b', borderRadius: 10, color: '#edf3fa', padding: '12px 15px', fontSize: 11 }}><strong>{point.date}</strong>{series.map(key => {
    const value = point.values[key]; const unknown = point.costUnknown[key];
    const text = value === null ? metric === 'totalCost' && unknown ? '未知（缺少定价）' : '不可精确归属' : metric === 'totalCost' ? `${exact(value)} USD${point.estimated[key] ? ' · 含官网估算' : ''}${unknown ? ' + 未知' : ''}` : exact(value);
    return <div key={key} style={{ color: colors[key], marginTop: 8 }}>{key === 'combined' ? '合计' : label(key)}：{text}</div>;
  })}</div>;
}

function DailyLedger({ daily, colors, calendar }: { daily: Dashboard['daily']; colors: Colors; calendar: string }) {
  const [expanded, setExpanded] = useState(false);
  // Only rows in the filtered snapshot are known dates. Don't fabricate empty days.
  const recent = [...daily].sort((a, b) => b.date.localeCompare(a.date));
  if (!recent.length) return null;
  return <section className="panel ledger" id="ledger" aria-label="每日明细">
    <div className="section-heading">
      <div><h2>每日明细</h2><p>仅列有记录的日期，按{calendar}划分，倒序排列</p></div>
      <span className="count">{recent.length} 天</span>
    </div>
    <div className="table-scroll" tabIndex={0} aria-label="按日期查看已知用量">
      <table>
        <thead><tr><th>日期</th><th>已知用量最高来源</th><th>原始 Token</th><th>新鲜 Token</th><th>缓存占比</th><th>参考费用 · USD</th></tr></thead>
        <tbody>{(expanded ? recent : recent.slice(0, 7)).map(day => {
          const max = Math.max(0, ...day.agents.map(item => item.totalTokens ?? 0));
          const leaders = day.totalTokens ? day.agents.filter(row => row.totalTokens === max) : [];
          return <tr key={day.date}>
            <td><time dateTime={day.date}>{day.date}</time></td>
            <td>{leaders.length ? leaders.map(row => <span key={row.agent} className="ledger-agent">
              <i style={{ background: colors[row.agent] }} />{label(row.agent)}
            </span>) : '—'}</td>
            <td><Token value={day.totalTokens} /></td>
            <td><Token value={day.freshTokens} /></td>
            <td>{percent(day.cacheShare)}</td>
            <td><Cost row={day} /></td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    {recent.length > 7 && <button className="load-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '只看最近 7 条' : '查看全部 ' + recent.length + ' 个日期'} <Icon name="down" size={14} />
    </button>}
  </section>;
}

function UsageChart({ points, series, bars, metric, colors }: { points: ChartPoint[]; series: string[]; bars: boolean; metric: MetricKey; colors: Colors }) {
  return <div className="chart" aria-label={bars ? '按日堆叠柱状图' : '按日折线图'}>
    <ResponsiveContainer width="100%" height="100%">
      <ComposedChart data={points} margin={{ top: 10, right: 18, left: 4, bottom: 0 }} barCategoryGap="16%">
        <defs>{series.map((key, i) => <linearGradient key={key} id={'area' + i} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={colors[key]} stopOpacity={0.32} />
          <stop offset="100%" stopColor={colors[key]} stopOpacity={0.02} />
        </linearGradient>)}</defs>
        <CartesianGrid stroke="#dce8ff19" vertical={false} />
        <XAxis dataKey="date" tickFormatter={date => date.slice(5).replace('-', '/')} stroke="#acbcd0" axisLine={false} tickLine={false} minTickGap={35} />
        <YAxis width={68} tickFormatter={n => metric === 'totalCost' ? '$' + compact(n) : compact(n)} stroke="#acbcd0" axisLine={false} tickLine={false} />
        <Tooltip filterNull={false} cursor={bars ? { fill: '#eef4ff0b' } : { stroke: '#a4b7cc' }} content={<ChartTip metric={metric} series={series} colors={colors} />} />
        {series.map((key, i) => {
          const name = key === 'combined' ? '合计' : label(key);
          const read = (point: ChartPoint) => point.values[key];
          return bars
            ? <Bar key={key} dataKey={read} stackId="usage" name={name} fill={colors[key]} maxBarSize={64} isAnimationActive={false} />
            : <Area key={key} type="linear" dataKey={read} name={name} stroke={colors[key]} fill={'url(#area' + i + ')'}
               fillOpacity={1} strokeWidth={2} dot={points.length <= 31 || points.some(point => read(point) === null) ? { r: 2, fill: colors[key] } : false}
               connectNulls={false} isAnimationActive={false} />;
        })}
      </ComposedChart>
    </ResponsiveContainer>
  </div>;
}

function App({ initialFilters }: { initialFilters: AgentDashboardFilters | null }) {
  const [preset, setPreset] = useState(initialFilters ? 'custom' : '30');
  const [since, setSince] = useState(() => initialFilters?.since ?? dateOffset(dateIn(localTimezone()), -29));
  const [until, setUntil] = useState(() => initialFilters?.until ?? dateIn(localTimezone()));
  const [agent, setAgent] = useState(initialFilters?.agent ?? ''); const [model, setModel] = useState('');
  const [snapshot, setSnapshot] = useState<Dashboard | null>(null); const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState(''); const [loading, setLoading] = useState(true); const [refreshing, setRefreshing] = useState(false);
  const [bars, setBars] = useState(true);
  const [metric, setMetric] = useState<MetricKey>('totalTokens'); const [byAgent, setByAgent] = useState(true);
  const [modelSort, setModelSort] = useState<'totalTokens' | 'totalCost'>('totalTokens');
  const [sessionSort, setSessionSort] = useState<'totalTokens' | 'totalCost'>('totalTokens'); const [sessionLimit, setSessionLimit] = useState(12);
  const successRef = useRef<string | null>(null); const requestRef = useRef(0);
  const calendar = calendarOf(health), { timezone } = calendar;
  const invalidDates = !!(since && until && since > until);
  const data = snapshot
    && (snapshot.filters.since ?? '') === since && (snapshot.filters.until ?? '') === until
    && (snapshot.filters.agent ?? '') === agent && (snapshot.filters.model ?? '') === model ? snapshot : null;
  const load = useCallback(async () => {
    if (invalidDates) { setLoading(false); return; }
    const request = ++requestRef.current; setLoading(true);
    const params = new URLSearchParams(); if (since) params.set('since', since); if (until) params.set('until', until); if (agent) params.set('agent', agent); if (model) params.set('model', model);
    try {
      const response = await fetch(`/api/dashboard?${params}`); if (!response.ok) throw new Error(`无法读取用量（HTTP ${response.status}）`);
      const result = referenceDashboard(await response.json() as Dashboard); if (request !== requestRef.current) return;
      setSnapshot(result); setHealth(result.health); successRef.current = result.health.lastSuccess; setError('');
    } catch (e) { if (request === requestRef.current) setError(e instanceof Error ? e.message : '无法连接本地服务'); }
    finally { if (request === requestRef.current) setLoading(false); }
  }, [since, until, agent, model, invalidDates]);
  useEffect(() => {
    void load();
    return () => { ++requestRef.current; };
  }, [load]);
  useEffect(() => {
    if (preset === 'all' || preset === 'custom') return;
    const updateDates = () => { const today = dateIn(timezone); setUntil(today); setSince(dateOffset(today, 1 - Number(preset))); };
    updateDates();
    const timer = window.setInterval(updateDates, 30000);
    window.addEventListener('focus', updateDates);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', updateDates); };
  }, [preset, timezone]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setInterval(async () => {
      try {
        const response = await fetch('/api/health', { signal: controller.signal });
        if (!response.ok) throw new Error(`无法读取服务状态（HTTP ${response.status}）`);
        const status = await response.json() as Health;
        if (controller.signal.aborted) return;
        setHealth(status);
        if (status.lastSuccess !== successRef.current) void load();
      } catch { if (!controller.signal.aborted) setError('无法连接本地服务'); }
    }, health?.collecting || refreshing ? 2500 : 30000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [health?.collecting, refreshing, load]);
  async function refresh() {
    setRefreshing(true); setError('');
    try { const r = await fetch('/api/refresh', { method: 'POST', headers: { 'X-Dashboard-Request': '1' } }); if (!r.ok) throw new Error(`刷新失败（HTTP ${r.status}）`); const h = await fetch('/api/health'); if (h.ok) setHealth(await h.json()); }
    catch (e) { setError(e instanceof Error ? e.message : '刷新失败'); }
    finally { setRefreshing(false); }
  }
  function choosePreset(value: string) { setPreset(value); if (value === 'custom') return; const today = dateIn(timezone); setUntil(value === 'all' ? '' : today); setSince(value === 'all' ? '' : dateOffset(today, 1 - Number(value))); }
  const detected = detectedAgents(health ?? data?.health);
  const colors: Colors = { ...agentColors(detected), combined: '#56b6c2' };
  const card = agentInfo(agent) && data ? floatingAgent(agent, data, health) : null;
  const unavailable = card?.status === 'missing' || card?.status === 'unavailable';
  const sources = [...(data?.health.sources ?? []), ...(health?.sources ?? [])].filter(row => !agent || row.agent === agent);
  const activeIssues = new Set(sources.filter(row => needsRefresh(row)).map(row => row.agent));
  const gaps = new Set([...activeIssues, ...sources.filter(row => row.status === 'partial').map(row => row.agent)]);
  const absent = new Set(sources.filter(row => row.status === 'absent').map(row => row.agent));
  const silent = [...new Set(sources.filter(row => recentlyAbsent(row)).map(row => row.agent))];
  const noSnapshot = gaps.size > 0 && !data?.daily.length;
  const emptyNotice = emptySourceNotice(data, health);
  const summary = emptyNotice || unavailable || noSnapshot ? undefined : data?.summary;
  const availableAgents = sortAgents(snapshot?.options.agents ?? []);
  const chartAgents = data?.agents.map(a => a.agent) ?? [];
  const chart = chartPoints(data, metric, since, until, gaps, absent);
  const modelSize = (row: Metrics) => modelSort === 'totalTokens' ? row.totalTokens ?? row.componentTokens : row.totalCost;
  const models = [...(data?.models || [])].sort((a, b) => modelSize(b) - modelSize(a));
  const overcounted = (data?.agents ?? []).filter(row => agentInfo(row.agent)?.overcounted && row.totalTokens);
  const byStart = (data?.agents ?? []).filter(row => agentInfo(row.agent)?.byStart).map(row => label(row.agent));
  const undetected = AGENTS.filter(row => !detected.includes(row.id)).map(row => row.name);
  const newer = detected.filter(agent => agentInfo(agent)?.newer);
  const sessions = [...(data?.sessions || [])].sort((a, b) => (b[sessionSort] ?? -1) - (a[sessionSort] ?? -1));
  const sortedAgents = [...(data?.agents || [])].sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1));
  const topDays = (data?.daily ?? []).filter(day => day.totalTokens != null).sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1)).slice(0, 3);
  const incomplete = !!summary && (summary.pricingUncertain || summary.unpricedModels.length > 0);
  const [checking, setChecking] = useState(false);
  const busy = refreshing || health?.collecting || checking;
  const details = useSourceDetails(!!busy);
  const setup = missingRuntime(details.details);
  const reset = () => { setAgent(''); setModel(''); choosePreset('30'); };
  return <main className="app">
    <header className="page-header" id="overview">
      <div className="wordmark"><Logo /><h1>AI Usage Dashboard</h1></div>
      <div className="header-actions"><span className="local-badge"><Icon name="lock" size={14} /> 仅本机</span>
        <button className="refresh-button" onClick={() => void refresh()} disabled={!!busy}><Icon name="refresh" />{busy && !checking ? '正在采集…' : '刷新用量'}</button>
        <SelfCheck reload={load} onBusy={setChecking} disabled={refreshing} calendar={calendar} />
      </div>
    </header>
    <nav aria-label="看板分区">
      <div className="nav-links"><a href="#metrics">概览</a>
        {summary && <a href="#trend">趋势</a>}
        {!!data?.daily.length && <a href="#ledger">每日明细</a>}
        <a href="#comparison">周期对比</a>{summary && <a href="#models">模型</a>}
        {data && <a href="#sessions">会话</a>}<a href="#sources">来源状态</a>
      </div>
      <small>最近更新 {timestamp(health?.lastSuccess || null, timezone)} · {calendar.name}</small>
    </nav>
    <section id="metrics" className="filters panel" aria-label="全局筛选"><div className="preset-group">{[['1', '今天'], ['7', '7 天'], ['30', '30 天'], ['90', '90 天'], ['all', '全部'], ['custom', '自定义']].map(([value, name]) => <button key={value} aria-pressed={preset === value} className={preset === value ? 'active' : ''} onClick={() => choosePreset(value)}>{name}</button>)}</div><div className="filter-controls"><label>来源<select value={agent} onChange={e => { setAgent(e.target.value); setModel(''); }}><option value="">全部来源</option>{agent && !availableAgents.includes(agent) && <option value={agent}>{label(agent)}</option>}{availableAgents.map(a => <option key={a} value={a}>{label(a)}</option>)}</select></label><label>模型<select value={model} onChange={e => setModel(e.target.value)}><option value="">全部模型</option>{snapshot?.options.models.map(m => <option key={m}>{m}</option>)}</select></label>{(agent || model || preset !== '30') && <button className="reset" onClick={reset} title="返回全部来源、全部模型、近 30 天">重置</button>}</div>{preset === 'custom' && <div className="date-controls"><label>开始日期<input type="date" value={since} onChange={e => setSince(e.target.value)} /></label><span>至</span><label>结束日期<input type="date" value={until} onChange={e => setUntil(e.target.value)} /></label></div>}</section>
    <div className="range-caption"><span>{since || snapshot?.options.minDate || '最早记录'} — {until || snapshot?.options.maxDate || '最新记录'} <span className="muted"> · {calendar.name}，含首尾两天</span></span>{loading && <span className="muted">正在读取…</span>}</div>
    {calendar.note && <p className="history-note" role="note">{calendar.note}</p>}
    {invalidDates && <div className="notice error" role="alert">开始日期不能晚于结束日期。</div>}
    {error && <div className="notice error" role="alert">{error}。请确认本地服务已启动。<button onClick={() => void load()}>重试</button>{data && <span> 当前保留上次读取的数据。</span>}</div>}
    {!data && !error && !invalidDates && <div className="empty panel">正在加载本地用量…</div>}
    {setup && <div className="notice error" role="alert">{setup}</div>}
    {emptyNotice && <div className="notice warning" role="status">{emptyNotice}</div>}
    {!emptyNotice && unavailable && <div className="notice warning" role="status">
      <strong>{label(agent)} · {card.absent ? '未再读到记录' : card.sourcePartial && !card.sourceFailed ? '历史待核对' : card.status === 'missing' ? '尚未检测到记录' : '来源暂不可用'}</strong>
      <span>{card.status === 'missing' ? '还没有可读取的本机用量记录。' : '当前日期范围没有可用的已保存用量。'}</span>
    </div>}
    {!unavailable && activeIssues.size > 0 && <a href="#sources" className="notice warning">{[...activeIssues].map(label).join('、')} · 采集异常或待更新，当前仅显示已保存数据。查看来源状态 ↘</a>}
    {!unavailable && !activeIssues.size && gaps.size > 0 && <a href="#sources" className="history-note">{[...gaps].map(label).join('、')} · 历史待核对，{noSnapshot ? '所选范围未见记录。' : '已计入可核实的用量。'}查看详情 ↘</a>}
    {!unavailable && silent.length > 0 && <a href="#sources" className="history-note">{silent.map(label).join('、')} · 最近未再读到记录，当前仅显示已保存数据。查看详情 ↘</a>}
    {overcounted.map(row => <div key={row.agent} className="notice warning" role="note"><strong>{label(row.agent)} · 数值偏高</strong><span>{agentInfo(row.agent)?.note}</span></div>)}
    {data && summary && <>
      <section className="kpis" aria-label="核心指标">
        <Kpi title="原始总 Token" value={<Token value={summary.totalTokens} />} detail="含缓存读取与创建" prominent tooltip="原始 totalTokens，不重新用组件相加替代。与新鲜输入输出分开理解。" />
        <Kpi title="新鲜 Token" value={<Token value={summary.freshTokens} />} detail="输入 + 输出" prominent tooltip="freshTokens = inputTokens + outputTokens。来源口径存在差异，Hermes 历史输入字段不能保证均排除缓存。" />
        <Kpi title="缓存占比" value={percent(summary.cacheShare)} detail={`${compact(summary.cacheTokens)} 缓存 Token`} tooltip="（缓存读取 + 缓存创建）÷ 原始总量。Hermes 历史源数据可能存在组件重叠。" />
        <Kpi title="参考费用 · USD" value={<Cost row={summary} badge={false} />}
          detail={summary.reference ? '其中 ' + usd(summary.reference.officialUsd) + ' 按官网估算' + (incomplete ? ' · 仍有缺价' : '')
            : incomplete ? '含未知定价，仅显示已知部分' : '估算或记录值，不等于订阅账单'}
          tooltip="优先使用来源费用。缺价时按 OpenAI 官网标准短上下文和 30 分钟缓存写入单价估算，仅供参考。" />
        <Kpi title="输入 Token" value={<Token value={summary.inputTokens} />} detail="来源报告的输入量" />
        <Kpi title="输出 Token" value={<Token value={summary.outputTokens} />} detail="Codex 推理已包含在输出内" />
        <Kpi title="缓存读取" value={<Token value={summary.cacheReadTokens} />} detail="复用已有缓存内容" />
        <Kpi title="缓存创建" value={<Token value={summary.cacheCreationTokens} />} detail="写入新的缓存内容" />
      </section>
      <section className="panel trend" id="trend">
        <div className="section-heading">
          <div><h2>用量趋势</h2><p>{calendar.name}{byStart.length > 0 && ' · ' + byStart.join('、') + ' 按会话开始日统计'}{gaps.size > 0 && ' · 待核对来源无记录时留空'}</p></div>
          <div className="chart-controls">
            <div className="segmented">
              <button aria-pressed={bars} onClick={() => setBars(true)}><Icon name="bars" size={14} />柱状</button>
              <button aria-pressed={!bars} onClick={() => setBars(false)}><Icon name="line" size={14} />折线</button>
            </div>
            <div className="segmented">
              <button aria-pressed={byAgent} onClick={() => setByAgent(true)}>按来源</button>
              <button aria-pressed={!byAgent} onClick={() => setByAgent(false)}>合计</button>
            </div>
            <select aria-label="趋势指标" value={metric} onChange={e => setMetric(e.target.value as MetricKey)}>
              {metricOptions.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select>
          </div>
        </div>
        {chart.length ? <>
          <UsageChart points={chart} series={byAgent ? chartAgents : ['combined']} bars={bars} metric={metric} colors={colors} />
          <div className="chart-key">{(byAgent ? data.agents : [{ ...summary, agent: 'combined' }]).map(row =>
            <div key={row.agent}>
              <i style={{background: colors[row.agent]}} />{row.agent === 'combined' ? '合计' : label(row.agent)}
              <strong>{metric === 'totalCost' ? <Cost row={row} /> : <Token value={row[metric]} />}</strong>
              {byAgent && metric !== 'totalCost' && summary[metric] && row[metric] != null
                ? <span>{percent(row[metric] / summary[metric])}</span> : null}
            </div>)}
          </div>
        </> : <div className="empty">所选范围内暂无用量。试试其他日期或点击刷新。</div>}
        <div className="trend-footer"><span>原始用量峰值</span>{topDays.map((day, i) => <span key={day.date}>
          <b>0{i + 1}</b> {day.date.slice(5)} <strong><Token value={day.totalTokens} /></strong></span>)}
          {metric === 'totalCost' && incomplete && <span className="uncertain">费用仅含可确定部分</span>}
        </div>
      </section>
      <DailyLedger daily={data.daily} colors={colors} calendar={calendar.name} />
      <div className="split"><section className="panel"><div className="section-heading"><div><h2>来源分布</h2><p>按原始 Token 排序</p></div><span className="count">{sortedAgents.length} 个来源</span></div><div className="agent-list">{sortedAgents.map(a => <div className="agent-item" key={a.agent}><div className="agent-title"><span><i style={{ background: colors[a.agent] }} />{label(a.agent)}</span><strong><Token value={a.totalTokens} /><small>{a.share === null ? '占比未知' : percent(a.share)}</small></strong></div>{a.share !== null && <div className="bar-track"><div style={{ width: `${Math.min(100, Math.max(0, a.share * 100))}%`, background: colors[a.agent] }} /></div>}<div className="agent-details"><span>新鲜 <Token value={a.freshTokens} /></span><span>缓存 <Token value={a.cacheTokens} /></span><Cost row={a} /></div></div>)}{!sortedAgents.length && <div className="empty">暂无 Agent 用量</div>}</div></section>
      <section className="panel"><div className="section-heading"><div><h2>Token 组成</h2><p>分别保留各来源报告的组件</p></div></div><Composition summary={summary} /><p className="accounting-note">新鲜 = 输入 + 输出。Hermes 的原始总量另含推理；缓存与新鲜量不应互相替代。此组件视图不代表账单计费比例。</p></section></div>
      </>}
    <div id="comparison"><PeriodComparison calendar={calendar.name} agentLabel={label} refreshKey={`${health?.status}|${health?.lastAttempt}|${health?.lastSuccess}`} /></div>
    {data && summary && <>
      <section className="panel" id="models"><div className="section-heading"><div><h2>模型明细 <span className="heading-count">{models.length}</span></h2><p>按来源保留归属 · 悬停数值查看精确值</p></div><select aria-label="模型排序" value={modelSort} onChange={e => setModelSort(e.target.value as typeof modelSort)}><option value="totalTokens">按原始用量排序</option><option value="totalCost">按费用排序</option></select></div><div className="table-scroll"><table><thead><tr><th>模型 / 来源</th><th>原始总量</th><th>新鲜</th><th>缓存读取</th><th>缓存创建</th><th>费用 · USD</th><th>定价状态</th></tr></thead><tbody>{models.map(m => <tr key={`${m.agent}:${m.model}`}><td className="model-cell"><strong>{m.model}</strong><small>{label(m.agent)}{m.isFallback ? ' · 回退模型' : ''}</small></td><td>{m.totalTokens === null
          ? <span title="同一天多个模型共有的推理等额外量无法拆分，此处为四类已知用量之和">≥ <Token value={m.componentTokens} /></span> : <Token value={m.totalTokens} />}</td><td><Token value={m.freshTokens} /></td><td><Token value={m.cacheReadTokens} /></td><td><Token value={m.cacheCreationTokens} /></td><td><Cost row={m} badge={false} /></td>
        <td>{m.reference && <span className="tag official-tag" title={'基准模型 ' + m.reference.models.join('、') + ' · 补算 ' + exact(m.reference.officialUsd) + ' USD'}>
          {m.totalCost > m.reference.officialUsd ? '含官网估算' : '官网估算'}
        </span>}{m.pricingUncertain || m.unpricedModels.length
          ? <span className="tag warning-tag">未知 / 不完整</span>
          : !m.reference && <span className="tag">已估算 / 已记录</span>}</td></tr>)}</tbody></table>{!models.length && <div className="empty">所选范围内暂无模型用量</div>}</div>
        {summary.reference && <div className="price-note">
          <strong>官网估算</strong> 采用 OpenAI API 标准短上下文价，缓存写入按 30 分钟计。价表核对日期为 {data.priceDate}。
          <br />Hermes 的 -900k 别名按基础模型计算。实际请求长度、速度档和缓存时长可能不同，估算仅供参考，不代表订阅账单。
        </div>}
      </section>
    </>}
    {data && <section className="panel sessions" id="sessions"><div className="section-heading"><div><h2>会话用量 <span className="heading-count">{sessions.length}</span></h2><p>完整会话历史 · 不随日期筛选裁剪</p></div><select aria-label="会话排序" value={sessionSort} onChange={e => setSessionSort(e.target.value as typeof sessionSort)}><option value="totalTokens">按原始用量排序</option><option value="totalCost">按费用排序</option></select></div><div className="session-note">模型筛选展示关联会话的完整用量。部分来源未提供最后活动时间。
      {health?.sources.some(s => s.historyGaps?.sessionHold && (!agent || agent === s.agent)) && <div>Claude 逐条累计量有变动。列表展示已与日用量核对的会话，原快照独立保留，不重复相加。</div>}
      {health?.sources.some(s => s.historyGaps?.modelChanges && (!agent || agent === s.agent)) && <div>Hermes 列出最近报告的模型名。改名会话的历史归属保留，新增量归入「未分配（模型变更）」。</div>}</div><div className="table-scroll"><table><thead><tr><th>来源 / 会话</th><th>最后活动 · {calendar.name}</th><th>输入</th><th>输出</th><th>缓存读 / 写</th><th>原始总量</th><th>费用 · USD</th></tr></thead><tbody>{sessions.slice(0, sessionLimit).map(s => <tr key={`${s.agent}:${s.id}`}><td className="session-cell"><strong>{label(s.agent)}</strong><code title={s.id}>{s.id}</code><small title={s.models.join(', ')}>{s.models.join(' · ')}</small></td><td>{s.lastActivity ? timestamp(s.lastActivity, timezone) : <span className="muted">未提供</span>}</td><td><Token value={s.inputTokens} /></td><td><Token value={s.outputTokens} /></td><td><Token value={s.cacheReadTokens} /><span className="muted"> / </span><Token value={s.cacheCreationTokens} /></td><td><Token value={s.totalTokens} /></td><td><Cost row={s} /></td></tr>)}</tbody></table>{!sessions.length && <div className="empty">暂无符合条件的会话</div>}</div>{sessions.length > sessionLimit && <button className="load-more" onClick={() => setSessionLimit(v => v + 30)}>再显示 30 个会话 · 已显示 {sessionLimit} / {sessions.length}</button>}</section>}
    {health && <section className="health panel" id="sources"><div className="section-heading"><div><h2>来源状态</h2><p>ccusage {health.version || '—'}{newer.length > 0 && `（${newer.map(label).join('、')} 使用 ${NEWER_CCUSAGE_VERSION}）`} · {health.timezone}</p></div><span className="muted">最近尝试 {timestamp(health.lastAttempt, timezone)}</span></div>
      {details.failed && <p className="health-message">暂时无法读取最新来源状态。</p>}
      <div className="source-grid">{details.details.map(s => <div key={s.agent} className="source"><strong>{label(s.agent)} <span className={`source-status ${s.status}`}>{s.label}</span></strong>
        <p>最近核对通过 {timestamp(s.lastSuccess, timezone)}</p>{s.reason && <p>{s.reason}</p>}</div>)}</div>
      {undetected.length > 0 && <p className="accounting-note">自动识别 {AGENTS.length} 种 Agent。尚未发现 {undetected.join('、')} 的用量，使用后会在下次采集时出现，无需设置。</p>}</section>}
    <footer><a href="#overview">返回顶部 ↑</a><span>本地采集 · SQLite 保存 · 无外部分析服务</span></footer>
  </main>;
}
function Kpi({ title, value, detail, prominent, tooltip }: { title: string; value: React.ReactNode; detail: string; prominent?: boolean; tooltip?: string }) { return <article className={`kpi panel ${prominent ? 'prominent' : ''}`} title={tooltip}><h3>{title}{tooltip && <span className="info">i</span>}</h3><div className="kpi-value">{value}</div><p>{detail}</p></article>; }
function Composition({ summary }: { summary: Metrics }) {
  const parts = [{ label: '输入', value: summary.inputTokens, color: '#32c6b0' }, { label: '输出', value: summary.outputTokens, color: '#729dfb' }, { label: '缓存读取', value: summary.cacheReadTokens, color: '#526991' }, { label: '缓存创建', value: summary.cacheCreationTokens, color: '#d7ad66' }, { label: '额外量 / 推理差额', value: summary.extraTokens, color: '#c491e8' }];
  const unavailable = parts.some(p => p.value === null);
  const denominator = parts.reduce((s, p) => s + (p.value === null ? 0 : Math.max(0, p.value)), 0);
  return <>{unavailable ? <p className="accounting-note">部分组件无法精确归属，因此不绘制完整组成比例；下方保留已知值。</p> : <div className="composition-bar" aria-label="Token 组件占比">{parts.filter(p => p.value !== null && p.value > 0).map(p => <div key={p.label} title={`${p.label}: ${exact(p.value)}`} style={{ flexGrow: p.value!, background: p.color }} />)}</div>}<div className="composition-list">{parts.map(p => <div key={p.label}><span><i style={{ background: p.color }} />{p.label}</span><strong>{p.value === null ? <span className="muted">不可归属</span> : <Token value={p.value} />}</strong><small>{!unavailable && denominator && p.value !== null ? percent(p.value / denominator) : '—'}</small></div>)}</div></>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App initialFilters={readAgentDashboardFilters(window.location.search)} /></React.StrictMode>);
