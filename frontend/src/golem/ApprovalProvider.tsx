import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { ApprovalContext, ApprovalSession } from './approvalSession';
import type { ApprovalTransport } from './approvals';

export type { ApprovalTransport } from './approvals';

/** Only isolated test entry points supply a transport. */
export function ApprovalProvider({
  transport,
  children,
}: {
  transport: ApprovalTransport;
  children: ReactNode;
}) {
  const session = useMemo(() => new ApprovalSession(transport), [transport]);
  const state = useSyncExternalStore(session.subscribe, session.get);
  useEffect(() => session.connect(), [session]);
  return (
    <ApprovalContext.Provider value={{ session, ...state }}>{children}</ApprovalContext.Provider>
  );
}
