import React, { useEffect, useState } from 'react';
import { sourceAge } from './floating-data';
import type { Calendar } from './floating-data';
import type { SourceDetail } from './types';

const time = (value: string, timeZone?: string) => new Intl.DateTimeFormat('zh-CN', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}).format(Date.parse(value));

export function useSourceDetails(fast: boolean) {
  const [details, setDetails] = useState<SourceDetail[]>([]);
  const [failed, setFailed] = useState(false);
  const [checkedAt, setCheckedAt] = useState(0);
  const collecting = details.some(row => row.status === 'collecting');
  useEffect(() => {
    let pending: AbortController | undefined;
    const load = async () => {
      if (pending) return;
      const request = new AbortController();
      pending = request;
      try {
        const response = await fetch('/api/source-details', { signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]) });
        if (!response.ok) throw new Error('Source details unavailable');
        const data = await response.json() as SourceDetail[];
        if (request.signal.aborted) return;
        setDetails(data);
        setCheckedAt(Date.now());
        setFailed(false);
      } catch {
        if (!request.signal.aborted) setFailed(true);
      } finally {
        pending = undefined;
      }
    };
    const visible = () => { if (document.visibilityState === 'visible') void load(); };
    void load();
    const timer = window.setInterval(load, fast || collecting ? 3000 : 20000);
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', visible);
      pending?.abort();
    };
  }, [fast, collecting]);
  return { details, failed, checkedAt };
}

// Nothing can be collected until this is installed, so both windows say it up front.
export const missingRuntime = (details: SourceDetail[]) => details.find(row => row.reasonCode === 'runtime')?.reason;

export function AgentSourceDetails({ agent, name, detail, failed, now, calendar }: {
  agent: string; name: string; detail?: SourceDetail; failed: boolean; now: number; calendar: Calendar;
}) {
  const [copyResult, setCopyResult] = useState<{ id: string; ok: boolean } | null>(null);
  const currentResult = copyResult?.id === detail?.summaryId ? copyResult : null;
  const lastSuccess = detail?.lastSuccess ?? null;
  const label = failed ? '状态读取失败' : detail?.label ?? '正在读取状态';
  const diagnostic = !failed && detail?.summary && detail?.summaryId ? { text: detail.summary, id: detail.summaryId } : null;

  async function copy() {
    if (!diagnostic) return;
    try {
      if (window.desktop) await window.desktop.copySourceSummary(agent, diagnostic.id);
      else await navigator.clipboard.writeText(diagnostic.text);
      setCopyResult({ id: diagnostic.id, ok: true });
    } catch {
      setCopyResult({ id: diagnostic.id, ok: false });
    }
  }

  return <section className="agent-source" aria-label={name + ' 来源状态'}>
    <div className="agent-source-heading">
      <strong className={failed ? 'source-problem' : detail?.status ?? ''}>{label}</strong>
    </div>
    <div className="agent-source-time">
      {lastSuccess ? <time title={calendar.name + ' ' + time(lastSuccess, calendar.timezone)} dateTime={lastSuccess}>{sourceAge(lastSuccess, now)}</time> : '—'}
    </div>
    {diagnostic && <details className="source-diagnostic">
      <summary aria-label={name + ' 查看原因'}>详情</summary>
      <p>{detail?.reason}</p>
      {lastSuccess && <p>最近核对通过 {time(lastSuccess, calendar.timezone)} · {calendar.name}</p>}
      <button type="button" onClick={() => void copy()}>复制脱敏摘要</button>
      {currentResult && <p role="status">{currentResult.ok ? '已复制' : '未能复制，可手动选取下方摘要。'}</p>}
      {currentResult?.ok === false && <textarea readOnly value={diagnostic.text} aria-label="脱敏诊断摘要" rows={5} />}
    </details>}
  </section>;
}
