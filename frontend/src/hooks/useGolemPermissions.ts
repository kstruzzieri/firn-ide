import { useEffect } from 'react';
import { isBoundTo } from '../golem/projection';
import { useGolemStore } from '../stores/golemStore';

// Main owns both windows' reads. A detached window never has to queue an
// automatic check in front of Send or wait for an action acknowledgement.
export function useGolemPermissions(visible: boolean) {
  const needed = useGolemStore((s) => {
    if (!visible) return false;
    if (!s.sandbox) return true;
    const selected = s.selectedConversationId && s.conversations[s.selectedConversationId];
    return (
      !s.permissions &&
      s.bridgePhase === 'ready' &&
      !!selected &&
      isBoundTo(s.hydratedIdentity, selected.identity)
    );
  });
  useEffect(() => {
    if (needed) useGolemStore.getState().checkPermissions(false);
  }, [needed]);
}
