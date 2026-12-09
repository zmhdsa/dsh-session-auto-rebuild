import {
  DEFAULTS, PROJECTION_KEY, SOURCE_KIND, isTurnLimitFailure, providerAllowed,
  initialState, foldState, nextLineage, hasPending, buildContinuation, textOf, parseMarker,
} from './core.js';

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(new Error('Plugin disposed'));
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new Error('Plugin disposed'));
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve(promise).then(
      value => { signal.removeEventListener('abort', aborted); resolve(value); },
      error => { signal.removeEventListener('abort', aborted); reject(error); },
    );
  });
}

export async function installRecovery(ctx, rawConfig, api) {
  const config = { ...DEFAULTS, ...rawConfig };
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  const projection = await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: api.stateSchema,
    init: initialState,
    apply: foldState,
    wire: { viewSchema: api.viewSchema, summary: true, view: state => state.lineage },
  });
  const tasks = new Map();
  const handled = new Map();
  const completed = new Map();
  const originalGoals = new Map();

  const notify = (sessionId, message) => {
    if (!lifetime.signal.aborted) ctx.emit('api-session/error', sessionId, `自动重建：${message}`);
  };
  const valid = (agent, seq) => !lifetime.signal.aborted
    && ctx.agents.get(agent.session.id) === agent
    && projection.stateOf(agent.session).lastTurnEndSeq === seq
    && ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq === null;

  async function rebuild(agent, terminalEvent) {
    const session = agent.session;
    const sessionId = session.id;
    await abortable(agent.whenIdle(), lifetime.signal);
    if (!valid(agent, terminalEvent.seq)) return;
    if (hasPending(agent)) {
      notify(sessionId, '旧会话有新输入，已保留这些输入并暂停本次自动续接。');
      return;
    }
    const previousTarget = completed.get(sessionId);
    if (previousTarget) {
      notify(sessionId, `此会话已经续接到 ${previousTarget}，请进入该续接会话继续。`);
      return;
    }
    const state = projection.stateOf(session);
    const consecutive = state.lineage && !state.progressed ? state.lineage.consecutive + 1 : 1;
    if (consecutive > config.maxConsecutiveRebuilds) {
      notify(sessionId, `新会话仍立即触顶，已达到连续重建上限（${config.maxConsecutiveRebuilds} 次）。请检查中转站是否真的创建了新的上游会话。`);
      return;
    }

    // The maintenance reservation parks newly arriving input until this task settles.
    await agent.runMaintenance(async maintenanceSignal => {
      const canceled = () => lifetime.signal.aborted || maintenanceSignal.aborted;
      if (canceled() || !valid(agent, terminalEvent.seq) || hasPending(agent)) return;
      const selection = agent.model.current();
      const cwd = ctx.workingDirectory.get(session);
      const preset = ctx.agentPresets.presetForSession(session);
      const sandbox = ctx.sandboxPolicy.resolve({ session });
      const approval = ctx.approval.overrideOf(session) ?? ctx.approval.config.policy ?? 'ask';
      const permission = ctx.permissionPresets.current(session);
      const messages = session.deriveMessages();
      const goals = ctx.get('goals');
      const goalRecord = originalGoals.get(sessionId);
      const originalGoal = goalRecord?.turn === terminalEvent.data.turn ? goalRecord.goal : undefined;
      const currentGoal = goals?.get(agent);
      const extra = currentGoal ? JSON.stringify({ goal: currentGoal }, null, 2) : '';

      // Never pass sessionId here: controller.create is then guaranteed to mint a fresh ID.
      const result = await ctx.sessionController.create({
        ...(session.header.cwd ? { cwd: session.header.cwd } : {}),
        ...(preset ? { agentPreset: preset } : {}),
      });
      if (canceled()) return;
      const next = ctx.agents.get(result.sessionId);
      if (!next || next === agent || result.sessionId === sessionId) throw new Error('未能获得新的独立会话');
      if (hasPending(next) || next.status !== 'idle') throw new Error('新会话已经收到其他输入，未自动覆盖或重复启动');
      await next.runMaintenance(async nextSignal => {
        const nextCanceled = () => canceled() || nextSignal.aborted;
        if (nextCanceled()) return;
        const nextCwdBefore = ctx.workingDirectory.get(next.session);
        if (selection) next.model.select(selection);
        if (permission !== 'custom') ctx.permissionPresets.set(next.session, permission);
        api.setSandboxMode(next.session, sandbox.mode);
        api.setApprovalPolicy(next.session, approval);
        for (const root of sandbox.additionalWritableRoots ?? []) {
          const dispose = next.ctx.sandboxPolicy.registerWritableRoot(next.session, root);
          ctx.effect(() => dispose);
        }
        if (cwd !== undefined) await ctx.workingDirectory.set(next, cwd, AbortSignal.any([lifetime.signal, maintenanceSignal, nextSignal]));
        if (nextCanceled() || !valid(agent, terminalEvent.seq) || hasPending(agent)) {
          if (!nextCanceled()) notify(sessionId, '重建期间收到新输入，已保留旧会话输入；新建的空白会话没有启动。');
          return;
        }
        const cwdNotice = `The working directory changed from ${JSON.stringify(nextCwdBefore)} to ${JSON.stringify(cwd)}.`;
        const controlledNotice = item => item.source?.kind === 'working-directory' && textOf(item) === cwdNotice;
        if (next.inbox.nextTurn.length > 0 || next.inbox.nextStep.length > 1
          || next.inbox.nextStep.some(item => !controlledNotice(item))) {
          throw new Error('新会话已经收到其他输入，未自动覆盖或重复启动');
        }

        const lineage = nextLineage(state, sessionId, next.session.id, Date.now());
        const text = buildContinuation(messages, lineage, cwd, config.contextMaxChars, extra);
        // A successor's last task input is the prior checkpoint until a human
        // supplies new input. Keep its original durable attachment blocks intact.
        const lastInput = messages.findLast(message => message.role === 'user'
          && (message.source?.kind === 'user' || parseMarker(message)));
        const attachments = (Array.isArray(lastInput?.content) ? lastInput.content : [])
          .filter(block => block.type === 'image' || block.type === 'file');
        const message = api.createUserMessage({
          content: [{ type: 'text', text }, ...attachments],
          source: {
            kind: SOURCE_KIND,
            form: 'notice',
            summary: `达到会话轮数上限，已自动新建并续接（第 ${lineage.generation} 次）`,
          },
        });
        // All final checks and delivery are synchronous: no input can interleave here.
        next.followup(message);
        completed.set(sessionId, next.session.id);
        originalGoals.delete(sessionId);
        ctx.logger.info(`Continued ${sessionId} in fresh session ${next.session.id} (generation ${lineage.generation})`);

        // Preserve remaining automatic goal rounds without restarting the old goal driver.
        if (goals && originalGoal?.phase === 'active' && originalGoal.activation === 'armed') {
          const latestGoal = goals.get(agent);
          const remaining = originalGoal.maxGoalRounds - originalGoal.roundsStarted;
          if (latestGoal?.id === originalGoal.id && latestGoal.revision === originalGoal.revision
            && latestGoal.phase === 'active' && remaining > 0) {
            try {
              goals.pause(agent, { id: latestGoal.id, revision: latestGoal.revision });
              goals.create(next, { objective: originalGoal.objective, maxGoalRounds: remaining });
            } catch (error) {
              ctx.logger.warn('Session continued, but automatic goal rounds could not be transferred', error);
              notify(next.session.id, '任务上下文已续接，但自动目标续轮未迁移；可在新会话中恢复目标。');
            }
          }
        }
      });
    });
  }

  ctx.on('agent/request-error', async (payload, next) => {
    if (!config.enabled || payload.agent.session.header.origin === 'subagent'
      || !providerAllowed(payload.provider, config.providers) || !isTurnLimitFailure(payload.failure)) return next();
    const goals = ctx.get('goals');
    const goal = goals?.get(payload.agent);
    if (goal) originalGoals.set(payload.agent.session.id, { turn: payload.turn, goal: structuredClone(goal) });
    goals?.disarm(payload.agent);
    // Must precede retryPolicy:always: that executor swallows downstream throws.
    throw api.failureError(payload.failure);
  }, { prepend: true });

  ctx.on('session/event', (session, event) => {
    if (!config.enabled || lifetime.signal.aborted || session.header.origin === 'subagent'
      || event.type !== 'turn/end' || event.data.reason?.kind !== 'error'
      || !isTurnLimitFailure(event.data.reason.error)) return;
    const agent = ctx.agents.get(session.id);
    if (!agent || agent.session !== session) return;
    const provider = session.requestHeader()?.config.provider ?? agent.model.current()?.provider;
    if (!providerAllowed(provider, config.providers)) return;
    if ((handled.get(session.id) ?? -1) >= event.seq || tasks.has(session.id)) return;
    handled.set(session.id, event.seq);
    // Defer out of Session.append/turn-end's synchronous notification stack.
    const task = Promise.resolve().then(() => rebuild(agent, event)).catch(error => {
      if (lifetime.signal.aborted) return;
      ctx.logger.warn(`Automatic session rebuild failed for ${session.id}`, error);
      notify(session.id, error instanceof Error ? error.message : String(error));
    }).finally(() => tasks.delete(session.id));
    tasks.set(session.id, task);
  });

  // Exposed only to deterministic integration tests; the plugin apply returns void.
  return { projection, pending: () => [...tasks.values()] };
}