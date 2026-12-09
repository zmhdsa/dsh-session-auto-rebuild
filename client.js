window.__ModuleLoader__.load({
  id: '@local/dsh-session-auto-rebuild',
  factory() {
    return {
      inject: ['sessions', 'uiWorkspace', 'layout'],
      apply(ctx) {
        const seen = new Set();
        let primed = false;
        let queued = false;
        let disposed = false;
        const markerOf = row => {
          const marker = row?.projectionValues?.sessionAutoRebuild;
          return marker?.version === 1 && marker.targetSessionId === row.id ? marker : null;
        };
        const keyOf = marker => `${marker.sourceSessionId}:${marker.targetSessionId}:${marker.generation}`;
        const reconcile = () => {
          queued = false;
          if (disposed) return;
          const snapshot = ctx.sessions.list.getSnapshot();
          if (snapshot.phase !== 'ready') return;
          const targets = Object.values(snapshot.byId).flatMap(row => {
            const marker = markerOf(row);
            return marker ? [{ row, marker }] : [];
          });
          // Refreshing or enabling the plugin must not replay historical navigation.
          if (!primed) {
            for (const { marker } of targets) seen.add(keyOf(marker));
            primed = true;
            return;
          }
          const fresh = targets.filter(({ marker }) => !seen.has(keyOf(marker)));
          for (const { marker } of fresh) seen.add(keyOf(marker));
          const current = Object.values(snapshot.byId).find(row => (row.retainedBy?.mainView ?? 0) > 0);
          if (!current || ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return;
          let targetId = current.id;
          const visited = new Set([targetId]);
          // A fast second failure may publish old -> new -> newer in one tick.
          // Follow the complete available chain and navigate only once.
          for (let i = 0; i < fresh.length; i++) {
            const candidates = fresh.filter(({ marker }) => marker.sourceSessionId === targetId)
              .sort((a, b) => b.marker.generation - a.marker.generation || b.marker.createdAt - a.marker.createdAt);
            const candidate = candidates.find(({ row }) => !visited.has(row.id));
            if (!candidate) break;
            targetId = candidate.row.id;
            visited.add(targetId);
          }
          if (targetId !== current.id
            && (ctx.sessions.list.getSnapshot().byId[current.id]?.retainedBy?.mainView ?? 0) > 0
            && ctx.layout.panelInfo.getSnapshot().activePanelId === null) {
            // Navigation updates list retention synchronously, hence the microtask boundary.
            ctx.uiWorkspace.openSession(targetId);
          }
        };
        const schedule = () => {
          if (disposed || queued) return;
          queued = true;
          queueMicrotask(reconcile);
        };
        ctx.effect(() => {
          const unsubscribe = ctx.sessions.list.subscribe(schedule);
          schedule();
          return () => { disposed = true; unsubscribe(); };
        });
      },
    };
  },
});