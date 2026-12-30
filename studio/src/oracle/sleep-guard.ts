import { isRecord } from '../core/input.js';

// The ordinary idle timer sees each poll as activity. Require repeated sleeps
// or identical read-only polls over a long interval, never elapsed time alone.
const minimumWaitMs = 15 * 60_000;
const shell = /^(?:\/\S+\/)?(?:ba|z)?sh -l?c (['"])(.*)\1$/;
const sleep = /^(?:\/bin\/)?sleep\s+\d+(?:\.\d+)?[smh]?$/;
const view = /^node[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))[ \t]+(?:issue[ \t]+(?:view|list)|pr[ \t]+(?:view|list|checks))(?:[ \t]+[\w-]+)*$/;

function forgePoll(script: string) {
  const match = view.exec(script);
  if (!match) return false;
  const cli = match[1] ?? match[2] ?? match[3];
  return cli === '$FORGE_CLI' || /^(?:[^$`;&|<>]*\/)?forge-cli\.mjs$/.test(cli);
}

export function sleepGuard() {
  const workers = new Set<string>();
  const observed = new Set<unknown>();
  let since: number | undefined;
  let waits = 0;
  let polling: { command: string; since: number; count: number } | undefined;
  function reset() {
    observed.clear();
    since = undefined;
    polling = undefined;
    waits = 0;
  }
  function stalled(event: Record<string, unknown>) {
    const { item, type } = event;
    if ((type !== 'item.started' && type !== 'item.completed') || !isRecord(item) || item.type === 'reasoning') return false;
    if ((item.type === 'subagent_activity' || item.type === 'sub_agent_activity') && typeof item.agent_thread_id === 'string') {
      if (item.kind === 'completed' || item.kind === 'interrupted') workers.delete(item.agent_thread_id);
      else workers.add(item.agent_thread_id);
    }
    if (item.type === 'collab_tool_call') {
      if (Array.isArray(item.receiver_thread_ids)) {
        for (const id of item.receiver_thread_ids) if (typeof id === 'string') workers.add(id);
      }
      if (isRecord(item.agents_states)) {
        for (const [id, state] of Object.entries(item.agents_states)) {
          if (isRecord(state) && ['completed', 'errored', 'interrupted', 'shutdown', 'notFound'].includes(String(state.status))) {
            workers.delete(id);
          } else workers.add(id);
        }
      }
    }
    // Some harnesses report delegation without an agent ID or completion state.
    // In that case there is no reliable evidence that the worker has finished.
    const tool = item.type === 'tool_call' ? item.name ?? item.tool : item.type;
    const lower = String(tool).toLowerCase();
    if (['agent', 'task', 'spawn_agent'].includes(lower)) workers.add('unknown');
    const command = item.type === 'command_execution' && typeof item.command === 'string' ? item.command.trim() : '';
    const script = shell.exec(command)?.[2] ?? command;
    const waiting = lower === 'sleep' || lower === 'sleep_tool' || lower === 'clock.sleep' || sleep.test(script);
    if (workers.size || (!waiting && !forgePoll(script))) { reset(); return false; }
    // Count one call even when both its start and completion are visible.
    if (item.id === undefined ? type === 'item.started' : observed.has(item.id)) return false;
    if (item.id !== undefined) observed.add(item.id);
    const now = performance.now();
    if (!waiting) {
      if (polling?.command !== script) polling = { command: script, since: now, count: 0 };
      return ++polling.count >= 8 && now - polling.since >= minimumWaitMs;
    }
    since ??= now;
    return ++waits >= 4 && now - since >= minimumWaitMs;
  }
  return { stalled, reset };
}
