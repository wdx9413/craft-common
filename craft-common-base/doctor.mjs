import { taskSignals } from './src/trace.ts';
import fs from 'node:fs';
import path from 'node:path';

const adapters = {
  claude: ['.claude-plugin', 'hooks/hooks.json'],
  codex: ['.codex-plugin', 'hooks/codex-hooks.json'],
  antigravity: ['.antigravity-plugin', 'hooks.json'],
};

export function inspect(root, host) {
  const adapter = Object.hasOwn(adapters, host) && adapters[host];
  if (!adapter) return { host, status: 'unsupported' };
  const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  try {
    const { name, version } = read(`${adapter[0]}/plugin.json`);
    const hooks = fs.existsSync(path.join(root, adapter[1])) ? read(adapter[1]) : {};
    const events = [...new Set(Object.values(hooks).flatMap((group) => Object.keys(group)))];
    const missing = [...JSON.stringify(hooks).matchAll(/bin\/[\w-]+\.mjs/g)]
      .map((match) => match[0]).filter((file) => !fs.existsSync(path.join(root, file)));
    const prompt = host === 'antigravity' ? 'PreInvocation' : 'UserPromptSubmit';
    const required = {
      'craft-datasec': ['PreToolUse', 'PostToolUse', prompt, 'PostToolUseFailure'],
      'craft-slim': ['PreToolUse'],
      'craft-super-code': ['PreToolUse', 'SessionStart'],
      'craft-context': [prompt],
    }[name] ?? [];
    const binaries = fs.readdirSync(path.join(root, 'bin')).filter((file) => file.endsWith('.mjs'));
    const inaccessible = binaries.filter((file) => {
      try { fs.accessSync(path.join(root, 'bin', file), fs.constants.R_OK | fs.constants.X_OK); return false; } catch { return true; }
    });
    const gaps = required.filter((event) => !events.includes(event));
    if (name === 'craft-datasec' && events.includes('PostToolUseFailure')) gaps.push('failure-output-replacement');
    let status = gaps.length || inaccessible.length ? 'degraded' : 'configured';
    if (missing.length || !version || !name || binaries.length < 2) status = 'failed';
    return { host, name, version, events, missing, gaps, inaccessible, status, execution: 'unknown', trust: 'unknown' };
  } catch (error) {
    return { host, status: 'failed', error: error.code ?? 'invalid manifest' };
  }
}

const [requested, ...roots] = process.argv.slice(2);
const fallback = process.env.CLAUDE_PLUGIN_ROOT ? 'claude' : 'unknown';
const host = requested || (process.env.CODEX_HOME ? 'codex' : fallback);
const reports = (roots.length ? roots : [path.resolve(import.meta.dirname, '..')])
  .flatMap((root) => (host === 'all' ? Object.keys(adapters) : [host]).map((id) => inspect(root, id)));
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
