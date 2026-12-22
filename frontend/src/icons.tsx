import { agentInfo, agentName } from '../../backend/app/agents.js';
const strokes = {
  pin: 'M14 3l7 7-3 1-4 4v4l-9-9h4l4-4zM9 15l-6 6',
  hide: 'M5 12h14',
  refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  check: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6',
  arrow: 'M6 18 18 6M7 6h11v11',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5zM12 14v3',
  close: 'M6 6l12 12M6 18 18 6',
  calendar: 'M3 5h18v16H3zM7 3v4M17 3v4M3 10h18M8 14h2M14 14h2M8 17h2',
  down: 'M5 9l7 7 7-7',
  bars: 'M5 20v-7M12 20V4M19 20V9',
  line: 'M3 17l6-8 5 4 7-9',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  layers: 'M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
};
export function Icon({ name, size = 16 }: { name: keyof typeof strokes; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={strokes[name]} /></svg>;
}
export function Logo() {
  return <svg width="32" height="30" viewBox="0 0 32 30" fill="currentColor" aria-hidden>
    <path d="M2 3h18v4.5H9.6l6.4 7.1v.9l-6.4 7H20V27H2v-4L9.3 15 2 7z" />
    <circle cx="26.5" cy="24" r="3.1" fill="#8dc7ff" />
  </svg>;
}
const agentPaths: Record<string, string> = {
  codex: 'M8 5 2 12l6 7M16 5l6 7-6 7M14 4l-4 16',
  hermes: 'M3 4l9 5 9-5-3 6-6 4-6-4zM6 14l6 4 6-4M10 21h4',
};
export function AgentIcon({ agent }: { agent: string }) {
  return <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {agentPaths[agent] ? <path d={agentPaths[agent]} />
      : <><rect x="2" y="2" width="20" height="20" rx="6" strokeWidth="1.8" />
        <text x="12" y="15.8" textAnchor="middle" fontSize="10.5" fontWeight="700" fill="currentColor" stroke="none">{agentInfo(agent)?.mark ?? agentName(agent).slice(0, 2)}</text></>}
  </svg>;
}
