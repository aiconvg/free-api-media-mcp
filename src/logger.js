// 轻量日志：统一走 stderr（stdio 传输下 stdout 只能承载 MCP 协议）。
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function enabled(level) {
  const cfg = String(process.env.LOG_LEVEL || 'info').toLowerCase();
  return (LEVELS[level] || 20) >= (LEVELS[cfg] || 20);
}

export function log(level, msg, data = undefined) {
  const entry = { ts: new Date().toISOString(), level, msg };
  if (data) entry.data = data;
  process.stderr.write(JSON.stringify(entry) + '\n');
}

export const logger = {
  debug: (msg, data) => { if (enabled('debug')) log('debug', msg, data); },
  info: (msg, data) => { if (enabled('info')) log('info', msg, data); },
  warn: (msg, data) => { if (enabled('warn')) log('warn', msg, data); },
  error: (msg, data) => { if (enabled('error')) log('error', msg, data); },
};
