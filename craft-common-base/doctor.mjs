import { CRAFT_TRACE_SCHEMA, resolveTraceReadDirs, taskHash, taskSignals } from './src/trace.ts';
import { safePath } from './src/workflow.ts';
import fs from 'node:fs';
import path from 'node:path';

const adapters = {
  claude: ['.claude-plugin', 'hooks/hooks.json'],
  codex: ['.codex-plugin', 'hooks/codex-hooks.json'],
  antigravity: ['.antigravity-plugin', 'hooks.json'],
};

const day = 86400000;
const maxTraceBytes = 4 * 1024 * 1024;
const outcomes = new Set(['ok', 'fail', 'error', 'skipped', 'denied', 'asked', 'tripped', 'duplicate', 'stale']);

function traceTail(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Expected regular trace file');
    const start = Math.max(0, stat.size - maxTraceBytes);
    const buffer = Buffer.alloc(stat.size - start);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, bytes).split('\n');
    if (start) lines.shift();
    return { lines, partial: start > 0 || bytes < buffer.length };
  } finally {
    fs.closeSync(fd);
  }
}

function recentHooks() {
  const rows = [];
  if (String(process.env.CRAFT_TRACE).trim().toLowerCase() === 'off') return { rows, disabled: true };
  const repoRoot = process.cwd();
  const dirs = resolveTraceReadDirs({ repoRoot });
  const task = process.env.SC_TASK_ID;
  const expected = task && taskHash(repoRoot, task, process.env.CRAFT_TASK_GROUP);
  const now = Date.now();
  let incomplete = false;
  for (const [index, dir] of dirs.entries()) {
    // Windows also returns ENOENT for a child of a regular file.
    try {
      if (!fs.statSync(dir).isDirectory()) throw new Error('Expected trace directory');
    } catch (error) {
      if (error.code !== 'ENOENT') incomplete = true;
      continue;
    }
    const prefix = index ? 'trace' : 'events';
    for (const time of [now, now - day]) {
      const date = new Date(time).toISOString().slice(0, 10);
      const file = path.join(dir, prefix + '-' + date + '.jsonl');
      try {
        const { lines, partial } = traceTail(file);
        incomplete ||= partial;
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line);
            if (expected && row.metrics?.task_hash !== expected) continue;
            const at = Date.parse(row.at);
            if (row.schema === CRAFT_TRACE_SCHEMA && row.repo === path.basename(repoRoot) &&
              at >= now - day && at <= now && outcomes.has(row.outcome)) {
              rows.push({ plugin: row.plugin, host: row.host, cmd: row.cmd, outcome: row.outcome, at: new Date(at).toISOString() });
            }
          } catch { incomplete = true; }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') incomplete = true;
      }
    }
  }
  return { rows, incomplete };
}

function runtimeEvidence(host, name, events, evidence) {
  if (host === 'antigravity' || !events.length) return;
  const { rows, incomplete, disabled } = evidence();
  const latest = new Map();
  for (const row of rows) {
    if (row.host !== host || row.plugin !== name) continue;
    const event = name === 'craft-context' && row.cmd === 'hook-recall' ? 'UserPromptSubmit' : row.cmd;
    if (!events.includes(event) || latest.get(event)?.at >= row.at) continue;
    latest.set(event, { event, at: row.at, outcome: row.outcome });
  }
  let source = latest.size ? 'trace' : 'no-match';
  if (incomplete) source = 'incomplete';
  if (disabled) source = 'disabled';
  const review = host === 'codex'
    ? 'Codex 未信任的 Hook 不会执行。请在 /hooks 核对当前命令、内容哈希和信任状态。'
    : '请在 Claude Code 中核对已启用插件和 /hooks 中的实际命令。';
  return {
    source,
    latest: [...latest.values()],
    unobserved: events.filter(event => !latest.has(event)),
    scope: process.env.SC_TASK_ID ? '近 24 小时同名目录且任务哈希一致' : '近 24 小时仅按目录名匹配工作区',
    caution: '本地记录可能来自手动调用或其他版本，不能证明宿主已执行或已拦截。',
    limitation: incomplete ? '记录不完整。每份日志只读取末尾 4 MiB，跳过无法读取或解析的记录。' : undefined,
    nextStep: review + '在隔离会话使用无敏感信息的测试提示和只读命令 pwd，核对宿主事件和实际结果，再从相同工作目录复查时间。',
  };
}

export function inspect(root, host, evidence = recentHooks) {
  const adapter = Object.hasOwn(adapters, host) && adapters[host];
  if (!adapter) return { host, status: 'unsupported' };
  const read = (file) => JSON.parse(fs.readFileSync(safePath(root, file.replaceAll('\\', '/')), 'utf8'));
  try {
    const { name, version, hooks: hookFile, cli } = read(`${adapter[0]}/plugin.json`);
    const hooks = hookFile !== undefined || fs.existsSync(path.join(root, adapter[1])) ? read(hookFile ?? adapter[1]) : {};
    const events = [...new Set(Object.values(hooks).flatMap((group) => Object.keys(group)))];
    const references = JSON.stringify([hooks, cli]).replaceAll('\\\\', '/').match(/\bbin\/[\w.-]+\.mjs\b/gu);
    const missing = [...new Set(references)].filter((file) => !fs.existsSync(path.join(root, file)));
    const prompt = host === 'antigravity' ? 'PreInvocation' : 'UserPromptSubmit';
    const required = {
      'craft-datasec': ['PreToolUse', 'PostToolUse', prompt, 'PostToolUseFailure'],
      'craft-slim': ['PreToolUse'],
      'craft-super-code': ['PreToolUse', 'SessionStart'],
      'craft-context': [prompt],
    }[name] ?? [];
    const binaries = fs.readdirSync(path.join(root, 'bin')).filter((file) => file.endsWith('.mjs'));
    const inaccessible = binaries.filter((file) => {
      try {
        const target = path.join(root, 'bin', file);
        if (!fs.statSync(target).isFile()) return true;
        fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK);
        return false;
      } catch { return true; }
    });
    const gaps = required.filter((event) => !events.includes(event));
    if (name === 'craft-datasec' && events.includes('PostToolUseFailure')) gaps.push('failure-output-replacement');
    let status = gaps.length || inaccessible.length ? 'degraded' : 'configured';
    if (missing.length || !version || !name || binaries.length < 2) status = 'failed';
    const runtime = runtimeEvidence(host, name, events, evidence);
    return { host, name, version, events, missing, gaps, inaccessible, status, execution: 'unknown', trust: 'unknown', runtime };
  } catch (error) {
    return { host, status: 'failed', error: error.code ?? 'invalid manifest' };
  }
}

const [requested, ...roots] = process.argv.slice(2);
const fallback = process.env.CLAUDE_PLUGIN_ROOT ? 'claude' : 'unknown';
const host = requested || (process.env.CODEX_HOME ? 'codex' : fallback);
let snapshot;
function sharedEvidence() {
  snapshot ??= recentHooks();
  return snapshot;
}
const reports = (roots.length ? roots : [path.resolve(import.meta.dirname, '..')])
  .flatMap((root) => (host === 'all' ? Object.keys(adapters) : [host]).map((id) => inspect(root, id, sharedEvidence)));
const conflicts = [];
const sharedEvents = [];
for (const id of Object.keys(adapters)) {
  const group = reports.filter((item) => item.host === id && item.status !== 'failed');
  const versions = new Set(group.map((item) => item.version));
  const names = new Set();
  const handlers = new Map();
  for (const item of group) {
    if (names.has(item.name)) conflicts.push({ host: id, issue: 'duplicate-plugin', name: item.name });
    names.add(item.name);
    for (const event of item.events) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(item.name);
    }
  }
  if (versions.size > 1) conflicts.push({ host: id, issue: 'mixed-versions', versions: [...versions] });
  for (const [event, plugins] of handlers) {
    if (plugins.size > 1) sharedEvents.push({ host: id, event, plugins: [...plugins], order: 'unknown' });
  }
  for (const item of group) {
    if (conflicts.some((c) => c.host === id && (!c.name || c.name === item.name))) {
      item.status = 'degraded';
      item.gaps.push('plugin-conflict');
    }
  }
}
const task = process.env.SC_TASK_ID;
const collaboration = task ? taskSignals(process.cwd(), task) : undefined;
const slimRewriteDisabled = process.env.CRAFT_DATASEC_BLOCK_SHELL === '1' ||
  (process.env.CRAFT_SHELL_REWRITER !== undefined && process.env.CRAFT_SHELL_REWRITER !== 'craft-slim') ||
  String(process.env.CRAFT_SLIM).trim().toLowerCase() === 'off';
console.log(JSON.stringify({ node: process.version, reports, conflicts, sharedEvents, collaboration, slimRewriteDisabled }, null, 2));
if (reports.some((item) => item.status === 'failed')) process.exitCode = 1;
