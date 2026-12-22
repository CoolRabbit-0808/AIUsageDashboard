import type { SelfCheckReport } from './types.ts';

// A lost POST acknowledgement may still mean the check started. Reuse its
// ID on retry, and never present a different run's result as our own.
export async function followCheck(id: string, signal: AbortSignal, update: (report: SelfCheckReport) => void,
  accepted = false, request = fetch, pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))) {
  let misses = 0;
  while (!signal.aborted) {
    try {
      const response = await request('/api/self-check', {
        method: accepted ? 'GET' : 'POST',
        headers: accepted ? {} : { 'X-Dashboard-Request': '1', 'X-Check-Id': id },
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error('Check status unavailable');
      const report = await response.json() as SelfCheckReport;
      if (signal.aborted) return;
      if (!report.id || (accepted && report.id !== id)) { update({ status: 'superseded' }); return; }
      id = report.id;
      accepted = true;
      misses = 0;
      update(report);
      if (report.status !== 'running') return;
    } catch {
      if (signal.aborted) return;
      if (++misses >= 4) { update({ status: 'offline', id, accepted }); return; }
      update({ status: 'running', phase: 'reconnecting', id });
    }
    await pause(misses ? 600 * 2 ** (misses - 1) : 700);
  }
}
