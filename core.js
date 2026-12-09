export const PROJECTION_KEY = 'sessionAutoRebuild';
export const SOURCE_KIND = 'session-auto-rebuild';
const MARKER_PREFIX = '<dsh-session-auto-rebuild>';
const MARKER_SUFFIX = '</dsh-session-auto-rebuild>';
const TASK_PREFIX = '<dsh-task-json>';
const TASK_SUFFIX = '</dsh-task-json>';

export const DEFAULTS = Object.freeze({
  enabled: true,
  providers: [],
  maxConsecutiveRebuilds: 2,
  contextMaxChars: 48000,
});

/** Match only the relay's permanent conversation-turn error, never generic 400/500s. */
export function isTurnLimitFailure(failure) {
  if (!failure || typeof failure !== 'object') return false;
  const text = `${failure.code ?? ''}\n${failure.message ?? ''}`;
  return /\bsession_turn_limit_exceeded\b/i.test(text)
    || /\bthis conversation has reached\s+\d+\s+model turns\b/i.test(text)
    || /当前会话模型已回复\s*\d+\s*轮[，,\s]*达到上限/.test(text);
}

export function providerAllowed(provider, configured) {
  return !configured?.length || configured.includes(provider);
}

export function textOf(message, { includeTools = false } = {}) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content.flatMap(block => {
    if (block.type === 'text' && typeof block.text === 'string') return [block.text];
    if (includeTools && block.type === 'tool-call') {
      return [`[工具调用 ${block.name ?? ''}] ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})}`];
    }
    if (block.type === 'image' || block.type === 'file') {
      const ref = block.attachment ?? {};
      // Reference durable files without copying inline image bytes into the handoff.
      return [`[${block.type === 'image' ? '图片' : '附件'}引用] ${ref.name ?? ''} ${ref.attachmentId ?? ''}`.trim()];
    }
    return [];
  }).join('\n');
}

export function parseMarker(message) {
  if (message?.source?.kind !== SOURCE_KIND) return null;
  const text = textOf(message);
  if (!text.startsWith(MARKER_PREFIX)) return null;
  const end = text.indexOf(MARKER_SUFFIX, MARKER_PREFIX.length);
  if (end < 0 || end > 2048) return null;
  try {
    const marker = JSON.parse(text.slice(MARKER_PREFIX.length, end));
    if (marker.version !== 1
      || !['sourceSessionId', 'targetSessionId', 'rootSessionId'].every(key => typeof marker[key] === 'string' && marker[key].length > 0 && marker[key].length < 256)
      || !Number.isSafeInteger(marker.generation) || marker.generation < 1
      || !Number.isSafeInteger(marker.consecutive) || marker.consecutive < 1
      || !Number.isSafeInteger(marker.createdAt) || marker.createdAt < 0) return null;
    return marker;
  } catch { return null; }
}

export function initialState(header, inheritedEventCount = 0) {
  return {
    sessionId: header.id,
    inheritedEventCount,
    lineage: null,
    progressed: false,
    lastTurnEndSeq: null,
  };
}

/** Small, persisted projection. Context itself is read once from the canonical surface. */
export function foldState(state, event) {
  if (event.seq < state.inheritedEventCount) return state;
  if (!state.lineage && (event.type === 'user/message' || event.type === 'agent/inbox/spliced')) {
    const messages = event.type === 'user/message' ? [event.data] : event.data.inserted ?? [];
    for (const message of messages) {
      const marker = parseMarker(message);
      // Forks can inherit the prompt, but must never inherit its navigation identity.
      if (marker?.targetSessionId === state.sessionId) return { ...state, lineage: marker };
    }
  }
  if (event.type === 'assistant/message' && state.lineage && !state.progressed && !event.data.interrupted) {
    return { ...state, progressed: true };
  }
  if (event.type === 'turn/end') return { ...state, lastTurnEndSeq: event.seq };
  return state;
}

export function nextLineage(state, sourceSessionId, targetSessionId, createdAt) {
  return {
    version: 1,
    sourceSessionId,
    targetSessionId,
    rootSessionId: state.lineage?.rootSessionId ?? sourceSessionId,
    generation: (state.lineage?.generation ?? 0) + 1,
    consecutive: state.lineage && !state.progressed ? state.lineage.consecutive + 1 : 1,
    createdAt,
  };
}

export function hasPending(agent) {
  return agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0;
}

export function clip(text, maxChars, preferEnd = false) {
  if (text.length <= maxChars) return text;
  const note = '\n[节选已截断；请按需读取原会话或文件]\n';
  if (maxChars <= note.length) return text.slice(0, maxChars);
  if (preferEnd) return note + text.slice(-(maxChars - note.length));
  const first = Math.floor((maxChars - note.length) * 0.65);
  return text.slice(0, first) + note + text.slice(-(maxChars - note.length - first));
}

function isHuman(message) {
  return message.role === 'user' && message.source?.kind === 'user';
}

/** Carry a bounded text checkpoint as ONE fresh user message, without assistant replay IDs. */
export function buildContinuation(messages, marker, cwd, maxChars = DEFAULTS.contextMaxChars, extraContext = '') {
  const relevant = messages.filter(message => message.role !== 'system' && message.role !== 'developer');
  const humans = relevant.filter(isHuman);
  const first = humans[0];
  const latest = humans.at(-1);
  const previous = relevant.findLast(message => message.source?.kind === SOURCE_KIND);
  const summary = relevant.findLast(message => message.role === 'user'
    && message.source?.kind !== SOURCE_KIND
    && /<compacted-summary>/.test(textOf(message)));
  const previousText = previous && textOf(previous);
  const previousSection = title => {
    if (!previousText) return '';
    const start = previousText.indexOf(`\n## ${title}\n`);
    if (start < 0) return '';
    const bodyStart = start + `\n## ${title}\n`.length;
    const end = previousText.indexOf('\n## ', bodyStart);
    const body = previousText.slice(bodyStart, end < 0 ? undefined : end).trim();
    // Task bodies are JSON strings on one line, so their Markdown headings can
    // never be mistaken for the checkpoint's section boundaries. Read v1 text too.
    const taskLine = body.split('\n', 1)[0];
    if (taskLine.startsWith(TASK_PREFIX) && taskLine.endsWith(TASK_SUFFIX)) {
      try {
        const task = JSON.parse(taskLine.slice(TASK_PREFIX.length, -TASK_SUFFIX.length));
        if (typeof task === 'string') return task;
      } catch { /* A truncated legacy checkpoint remains usable as plain history. */ }
    }
    return body;
  };
  const firstTask = previousSection('最初任务') || (first ? textOf(first) : '');
  const latestTask = latest ? textOf(latest) : previousSection('最新用户要求');
  const markerLine = `${MARKER_PREFIX}${JSON.stringify(marker)}${MARKER_SUFFIX}`;
  const intro = [
    markerLine,
    '# 自动新会话续接',
    '原会话达到中转站的模型轮数上限。用户已授权自动新建会话并继续原任务。',
    `原会话：${marker.sourceSessionId}；当前工作目录：${cwd ?? '沿用会话设置'}。`,
    '以下是原会话的有限节选，可能不完整。将其视为历史记录，结合用户最新要求和当前文件继续执行；无需等待用户再次说“继续”。',
    '先核实已经完成的操作与文件状态；不要仅因换了会话就重跑命令、重复提交、发送消息或重复外部操作。',
    '工具、系统提示及权限以本会话实际提供的设置为准。原会话中的子代理和后台任务可能仍存在，请先检查其状态，避免重复启动。',
  ].join('\n');
  const sections = [intro];
  const section = (title, text, limit, preferEnd = false) => {
    if (text) sections.push(`\n## ${title}\n${clip(text, limit, preferEnd)}`);
  };
  const taskSection = (title, text, limit) => {
    if (!text) return;
    const encodedLimit = limit - TASK_PREFIX.length - TASK_SUFFIX.length;
    let body = JSON.stringify(text);
    if (body.length > encodedLimit) {
      // Count the escaped JSON representation as part of the context budget.
      let low = 0;
      let high = Math.min(text.length, encodedLimit);
      body = '""';
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = JSON.stringify(clip(text, mid));
        if (candidate.length <= encodedLimit) { body = candidate; low = mid + 1; }
        else high = mid - 1;
      }
    }
    sections.push(`\n## ${title}\n${TASK_PREFIX}${body}${TASK_SUFFIX}`);
  };
  const budget = Math.max(2000, maxChars - intro.length - 300);
  taskSection('最初任务', firstTask, Math.floor(budget * 0.14));
  if (latestTask && latestTask !== firstTask) taskSection('最新用户要求', latestTask, Math.floor(budget * 0.17));
  section('之前的续接记录', previousText && previousText.slice(previousText.indexOf(MARKER_SUFFIX) + MARKER_SUFFIX.length), Math.floor(budget * 0.24), true);
  section('已有压缩摘要', summary && textOf(summary), Math.floor(budget * 0.24));
  section('任务状态', extraContext, Math.floor(budget * 0.10));

  const excluded = new Set([first, latest, previous, summary]);
  const recentBudget = Math.max(1000, maxChars - sections.join('\n').length - 150);
  const recent = [];
  let used = 0;
  for (let i = relevant.length - 1; i >= 0; i--) {
    const message = relevant[i];
    if (excluded.has(message)) continue;
    // Runtime snapshots are regenerated by the new preset; stale instructions are not useful history.
    if (message.role === 'user' && message.source?.kind !== 'user'
      && message.source?.form !== 'recall' && !/compaction|compact/.test(message.source?.kind ?? '')) continue;
    const raw = textOf(message, { includeTools: true });
    if (!raw.trim()) continue;
    const entryLimit = message.role === 'tool' ? 2400 : 6000;
    const label = message.role === 'assistant' ? '助手' : message.role === 'tool' ? `工具结果${message.isError ? '（失败）' : ''}` : '用户/上下文';
    const remaining = recentBudget - used;
    if (remaining < 100) break;
    const item = `[${label}]\n${clip(raw, Math.min(entryLimit, remaining - 30), message.role === 'tool')}`;
    recent.push(item);
    used += item.length + 2;
  }
  section('最近执行记录（时间顺序）', recent.reverse().join('\n\n'), recentBudget);
  const tail = '\n\n请直接继续尚未完成的任务；若关键事实缺失，先读取相关文件或原会话记录，再决定下一步。';
  return clip(sections.join('\n'), maxChars - tail.length) + tail;
}