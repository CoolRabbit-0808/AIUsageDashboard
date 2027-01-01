import { useEffect, useRef, useState } from 'react';
import { agentName } from '../../backend/app/agents.js';
import { followCheck } from './check-client';
import type { Calendar } from './floating-data';
import { Icon } from './icons';
import type { CodexHistoryCheck, SelfCheckReport } from './types';
import './self-check.css';

const stages: Record<string, string> = {
  database: '检查本地数据库', collecting: '核对各来源的日期、模型和会话',
  'checking-history': '核对 Codex 历史与归档会话',
  'retrying-history': 'Codex 历史未对上，正在重新读取',
  retrying: '部分来源未通过核对，正在重新采集', reconnecting: '连接暂时中断，正在重新获取进度',
};
const errors: Record<string, string> = {
  'database-error': '数据库无法读取或未通过检查。已停止本次采集，请保留用量库以便恢复。',
  offline: '暂时无法连接本机服务。可重新连接，查询这次自检的结果。',
  superseded: '服务已重启或其他窗口开启了新一轮自检，请重新检查。',
  failed: '本次检查未能完成，请稍后重试。',
};
const advice: Record<string, string> = {
  absent: '请确认来源仍能访问原本的历史记录。', decreased: '请核对近期归档或迁移的记录。',
  unreadable: '请确认该来源的文件完整且可以访问。', process: '请从完整的程序目录启动。', version: '请使用便携版随附的采集器。', clock: '请确认 Windows 日期和时间。',
};
const time = (value: string, timeZone?: string) => new Intl.DateTimeFormat('zh-CN', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(Date.parse(value));

function HistoryResult({ history }: { history: CodexHistoryCheck }) {
  if (history.outcome === 'protected') {
    return <p>复查仍未通过。请确认 Codex 能读取原会话和归档目录，再运行自检。</p>;
  }
  const added = history.addedTokens.toLocaleString('en-US');
  if (history.outcome === 'retained') return <>
    <dl className="history-amounts" aria-label="Codex 历史核对（全部日期）">
      <div><dt>保留用量（末次核对）</dt><dd>{history.retainedTokens.toLocaleString('en-US')} <span>Token</span></dd></div>
      <div><dt>本次净增（全部日期）</dt><dd>{added} <span>Token</span></dd></div>
    </dl>
    <p>净增是自检前后的总量差，两项无需相加。原会话重新出现时会自动核对，避免重复计数。</p>
  </>;
  return <p>{history.outcome === 'restored' ? '此前缺失的会话已重新读到，历史核对通过。' : '历史会话核对通过。'}
    {history.addedTokens ? `全部日期合计净增 ${added} Token。` : '本次没有新增用量。'}</p>;
}

export function SelfCheck({ reload, onBusy, disabled, calendar }: { reload: () => Promise<void>; onBusy: (busy: boolean) => void; disabled: boolean; calendar: Calendar }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const job = useRef<AbortController | null>(null);
  const latest = useRef(reload);
  latest.current = reload;
  const [report, setReport] = useState<SelfCheckReport>({ status: 'idle' });
  const [seconds, setSeconds] = useState(0);
  const running = report.status === 'running';
  useEffect(() => () => job.current?.abort(), []);
  useEffect(() => {
    if (!running) return;
    const start = Date.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  function start() {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    const id = report.status === 'offline' && report.id ? report.id : crypto.randomUUID();
    setSeconds(0);
    setReport({ status: 'running', phase: 'database' });
    onBusy(true);
    if (!dialog.current?.open) dialog.current?.showModal();
    void followCheck(id, controller.signal, setReport, report.status === 'offline' && report.accepted).finally(() => {
      if (controller.signal.aborted) return;
      job.current = null;
      onBusy(false);
      void latest.current();
    });
  }
  const complete = report.status === 'complete' ? report : null;
  const missing = complete?.sources.every(row => row.status === 'missing');
  const problems = complete?.sources.some(row => !['ok','partial','absent'].includes(row.status));
  const absent = complete?.sources.some(row => row.status === 'absent');
  const silent = complete?.sources.every(row => ['absent', 'missing'].includes(row.status));
  const partial = complete?.sources.some(row => row.status === 'partial');
  return <>
    <button className="check-button" aria-label="自检与修复" title="核对全部历史，保留缺失会话的已知用量并同步新记录" disabled={disabled || running} onClick={start}><Icon name="check" />{running ? '自检中…' : '自检与修复'}</button>
    <dialog className="check-dialog" ref={dialog} aria-label="自检与修复" onCancel={event => { if (running) event.preventDefault(); }}>
      <div className="check-title"><Icon name="check" size={21} />自检与修复
        <button aria-label="关闭自检" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
      </div>
      {report.status === 'running' ? <div className="check-working" role="status">
        <progress aria-label="检查进行中" /><strong>{stages[report.phase ?? 'database']} · {seconds} 秒</strong>
        <p>检查全部日期。若发现缺失会话，会保留已知用量并同步能核实的新记录。</p>
        <p>收起此对话框后自检会继续运行，可在按钮旁查看结果。</p>
      </div> : complete ? <section aria-label="自检结果">
        <h2 role="status">{missing ? '暂未检测到本机用量' : problems ? '仍有来源需要处理' : partial ? '用量已同步，部分历史待核对' : silent ? '本次没有读到用量，原有记录已保留' : absent ? '用量已更新，部分来源未再读到记录' : '全部来源均已更新'}</h2>
        <p>数据库检查通过 · {calendar.name} {time(complete.checkedAt, calendar.timezone)}{complete.retried && ' · 已重试'}</p>
        <ul>{complete.sources.map(row => <li key={row.agent}>
          <div><b>{agentName(row.agent)}</b><strong className={row.status}>{row.recovered ? '已恢复更新 · ' : ''}{row.label}</strong></div>
          {row.reason && <p>{row.reason}{row.history?.outcome !== 'protected' && advice[row.reasonCode ?? '']}</p>}
          {row.history && <HistoryResult history={row.history} />}
          {row.lastSuccess && <small>最近核对通过 {time(row.lastSuccess, calendar.timezone)}</small>}
        </li>)}</ul>
      </section> : <p role="alert">{errors[report.status]}</p>}
      <div className="check-footer">
        {!running && !complete && <button onClick={start}>{report.status === 'offline' ? '重新连接' : '重试'}</button>}
        <button onClick={() => dialog.current?.close()}>{running ? '后台运行' : '关闭结果'}</button>
      </div>
    </dialog>
    {report.status !== 'idle' && <button className="report-link" onClick={() => dialog.current?.showModal()}>{running ? '进度' : '结果'}</button>}
  </>;
}
