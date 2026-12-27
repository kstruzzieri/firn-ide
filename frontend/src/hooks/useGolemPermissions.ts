import { useEffect, useRef } from 'react';
import { isInOpenRepository } from '../golem/projection';
import { useGolemStore } from '../stores/golemStore';

// Main owns both windows' reads. A detached window never has to queue an
// automatic check in front of Send or wait for an action acknowledgement.
export function useGolemPermissions(visible: boolean) {
  const wasVisible = useRef(visible);
  const needed = useGolemStore((s) => {
    if (!visible) return false;
    if (!s.sandbox) return true;
    const selected = s.selectedConversationId && s.conversations[s.selectedConversationId];
    return (
      !s.permissions &&
      s.bridgePhase === 'ready' &&
      !!selected &&
      isInOpenRepository(s.hydratedIdentity, s.repoKey, selected)
    );
  });
  useEffect(() => {
    const opened = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (needed || (opened && useGolemStore.getState().permissions === 'unavailable')) {
      useGolemStore.getState().checkPermissions(false, opened);
    }
  }, [needed, visible]);
}
