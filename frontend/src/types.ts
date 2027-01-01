export interface Metrics {
  reference?: { totalCost: number; officialUsd: number; pricingUncertain: boolean; unpricedModels: string[]; models: string[] };
  inputTokens: number; outputTokens: number; cacheReadTokens: number;
  cacheCreationTokens: number; totalTokens: number | null; componentTokens: number;
  freshTokens: number; cacheTokens: number; cacheShare: number | null; extraTokens: number | null;
  totalCost: number; unpricedModels: string[]; pricingUncertain: boolean; isFallback: boolean;
}
export interface Health {
  status: 'ok' | 'warning' | 'error' | 'collecting' | 'empty';
  lastSuccess: string | null; lastAttempt: string | null; message: string;
  version: string; timezone: string; timezoneIssue?: 'history' | 'source'; collecting: boolean;
  sources: { agent: string; status: string; message: string; lastSuccess: string | null; historyGaps?: { sessionHold?: boolean; modelChanges?: number } }[];
}
export interface SourceDetail {
  agent: string;
  status: 'pending' | 'collecting' | 'ok' | 'missing' | 'stale' | 'error' | 'partial' | 'absent';
  label: string;
  lastSuccess: string | null;
  reason: string | null; reasonCode: string | null;
  summary: string | null;
  summaryId: string | null;
}
export type CodexHistoryCheck =
  | { outcome: 'protected' }
  | { outcome: 'retained'; retainedTokens: number; addedTokens: number }
  | { outcome: 'restored' | 'verified'; addedTokens: number };
export type SelfCheckReport =
  | { status: 'idle' | 'running' | 'database-error' | 'failed' | 'offline' | 'superseded'; id?: string; phase?: string; accepted?: boolean }
  | { status: 'complete'; id: string; checkedAt: string; retried: boolean;
      sources: (Pick<SourceDetail, 'agent' | 'status' | 'label' | 'lastSuccess' | 'reason' | 'reasonCode'> & {
        recovered: boolean; history?: CodexHistoryCheck;
      })[] };
export interface Dashboard {
  priceDate: string;
  summary: Metrics;
  daily: (Metrics & { date: string; agents: (Metrics & { agent: string })[] })[];
  agents: (Metrics & { agent: string; share: number | null })[];
  models: (Metrics & { agent: string; model: string })[];
  sessions: (Metrics & { agent: string; id: string; lastActivity: string | null; startDate: string | null; models: string[] })[];
  options: { agents: string[]; models: string[]; minDate: string; maxDate: string };
  health: Health;
  filters: { since?: string; until?: string; agent?: string; model?: string };
}

export type ComparisonStatus = 'ok' | 'partial' | 'abnormal' | 'stale' | 'missing' | 'absent';
export interface ComparisonPeriod {
  hasRecords: boolean;
  metrics: Metrics | null;
}
export interface PeriodComparisonData {
  today: string;
  timezone: string;
  current: { since: string; until: string };
  previous: { since: string; until: string };
  agents: {
    agent: string;
    status: ComparisonStatus;
    lastSuccess: string | null;
    current: ComparisonPeriod;
    previous: ComparisonPeriod;
    delta: { referenceCost?: number; totalTokens: number | null; freshTokens: number | null; totalCost: number | null };
  }[];
}
