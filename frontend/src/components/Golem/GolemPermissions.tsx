import { useLayoutEffect, useRef, useState } from 'react';
import { isSandboxRetryable } from '../../golem/projection';
import type { InspectPermissions, SandboxState } from '../../types/golem';
import type { GolemView } from '../../types/golemWindow';
import styles from './GolemPanel.module.css';

const hostMessage: Record<SandboxState, string> = {
  checking: 'Checking host sandbox…',
  retrying: 'Checking host sandbox again…',
  seatbelt: 'Host sandbox available (Seatbelt).',
  bwrap: 'Host sandbox available (bwrap).',
  'missing-bwrap':
    'Host sandbox unavailable. /usr/bin/bwrap is missing. Install bubblewrap and retry.',
  'namespace-check-failed':
    'Host sandbox unavailable. The bwrap namespace check failed. Ask your administrator to check whether unprivileged user namespaces are allowed.',
  'bwrap-failed':
    'Host sandbox unavailable. Check the bubblewrap installation and permissions, then retry.',
  'seatbelt-failed':
    'Host sandbox unavailable. The Seatbelt check failed. Ask your administrator to check access to sandbox-exec, then retry.',
  windows: 'Host sandbox unavailable on Windows. Use Inspect here or check on macOS or Linux.',
  unsupported:
    'Host sandbox unavailable on this platform. Use Inspect here or check on macOS or Linux.',
  'timed-out': 'Host sandbox check timed out. Retry the check.',
  'temp-unavailable':
    'Host sandbox availability unknown. Check access to the temporary folder and retry.',
  unknown: 'Host sandbox availability unknown. Retry the check.',
};

interface Props {
  view: GolemView;
  bound: boolean;
  visible: boolean;
  frozen: boolean;
  retry(): void;
}

export function GolemPermissions({ view, bound, visible, frozen, retry }: Props) {
  const { sandbox } = view;

  // A status change or a chat switch reads the same workspace again. Keep its
  // last permissions on screen meanwhile so the transcript does not jump. A
  // failed read, or another workspace, starts from nothing.
  const selected = view.selectedConversationId
    ? view.conversations[view.selectedConversationId]
    : undefined;
  const workspaceKey =
    view.hydratedIdentity && selected
      ? `${view.hydratedIdentity.repoEpoch}:${selected.identity.workspaceId}`
      : null;
  const [last, setLast] = useState<{ key: string | null; value: InspectPermissions } | null>(null);
  if (typeof view.permissions === 'object') {
    if (last?.value !== view.permissions || last.key !== workspaceKey) {
      setLast({ key: workspaceKey, value: view.permissions });
    }
  } else if (last && view.permissions === 'unavailable') {
    setLast(null);
  }
  const reading = view.permissions === undefined || view.permissions === 'loading';
  const permissions = reading && last && last.key === workspaceKey ? last.value : view.permissions;

  const group = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  const retryFocused = useRef(false);
  const available = sandbox === 'seatbelt' || sandbox === 'bwrap';
  const busy = frozen || sandbox === 'retrying';
  // Keep the live region mounted across recovery so screen readers still
  // announce success if focus moved to chat, then drop it on the next chat,
  // workspace or visibility change so layout rebuilds do not re-read it.
  const contextKey = view.hydratedIdentity
    ? `${view.hydratedIdentity.repoEpoch}:${view.hydratedIdentity.workspaceId}:${view.selectedConversationId ?? ''}`
    : `unbound:${view.selectedConversationId ?? ''}`;
  const [failureContext, setFailureContext] = useState<string | null>(null);
  if (sandbox && !available && sandbox !== 'checking') {
    if (failureContext !== contextKey) {
      setFailureContext(contextKey);
    }
  } else if (available && failureContext !== null && (!visible || failureContext !== contextKey)) {
    setFailureContext(null);
  }
  const announce = Boolean(
    visible && sandbox && sandbox !== 'checking' && (!available || failureContext !== null)
  );
  // If the successful check removes the focused button, leave focus on
  // the result. Never pull it back from someone already typing in chat.
  useLayoutEffect(() => {
    if (available && retryFocused.current && visible) status.current?.focus();
    if (available) retryFocused.current = false;
  }, [available, visible]);

  return (
    <div
      ref={group}
      className={styles.permissions}
      role="group"
      aria-label="Golem permissions"
      tabIndex={bound ? 0 : undefined}
    >
      {bound &&
        (typeof permissions === 'object' ? (
          <>
            <div>
              <strong>{permissions.mode === 'inspect' && 'Inspect'}</strong>
              {' · '}
              <bdi>{permissions.workspace}</bdi>
            </div>
            <div>Read tools {permissions.tools.join(', ') || 'none'}</div>
            <div>
              Runtime {permissions.runtime} · Network {permissions.network} · Verification{' '}
              {permissions.verification}
            </div>
            <div>
              Read-only toolchain roots{' '}
              {permissions.readOnlyRoots.length === 0
                ? 'none'
                : permissions.readOnlyRoots.map((root) => <bdi key={root}>{root}</bdi>)}
            </div>
          </>
        ) : (
          <div>
            {permissions === 'unavailable' ? (
              <>
                Workspace permissions unavailable.
                <button
                  type="button"
                  className={styles.secondaryButton}
                  aria-disabled={frozen}
                  onClick={(event) => {
                    if (frozen) return;
                    // The button goes away as the read starts. Keep keyboard
                    // focus in the group, and leave a mouse user's focus alone.
                    if (document.activeElement === event.currentTarget) group.current?.focus();
                    retry();
                  }}
                >
                  Retry workspace permissions
                </button>
              </>
            ) : (
              'Reading workspace permissions…'
            )}
          </div>
        ))}
      <span
        ref={status}
        tabIndex={-1}
        aria-live={announce ? 'polite' : undefined}
        aria-atomic="true"
      >
        {sandbox ? hostMessage[sandbox] : 'Host sandbox not checked yet.'}
      </span>
      {isSandboxRetryable(sandbox) && (
        <button
          type="button"
          className={styles.secondaryButton}
          aria-disabled={busy}
          onFocus={() => {
            retryFocused.current = true;
          }}
          onBlur={() => {
            retryFocused.current = false;
          }}
          onClick={() => {
            if (!busy) retry();
          }}
        >
          Retry sandbox check
        </button>
      )}
    </div>
  );
}
