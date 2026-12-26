import { useLayoutEffect, useRef, useState } from 'react';
import type { SandboxState } from '../../types/golem';
import type { GolemView } from '../../types/golemWindow';
import styles from './GolemPanel.module.css';

const hostMessage: Record<SandboxState, string> = {
  checking: 'Checking host sandbox…',
  retrying: 'Checking host sandbox again…',
  seatbelt: 'Host sandbox available (Seatbelt).',
  bwrap: 'Host sandbox available (bwrap).',
  'missing-bwrap': 'Host sandbox unavailable. bwrap is missing. Install bubblewrap and retry.',
  'namespace-check-failed':
    'Host sandbox unavailable. The bwrap namespace check failed. Ask your administrator to check whether unprivileged user namespaces are allowed.',
  'bwrap-failed':
    'Host sandbox unavailable. Check the bubblewrap installation and permissions, then retry.',
  'seatbelt-failed':
    'Host sandbox unavailable. The Seatbelt check failed. Ask your administrator to check access to sandbox-exec, then retry.',
  windows: 'Host sandbox unavailable on Windows. Use Inspect here or check on macOS or Linux.',
  unsupported:
    'Host sandbox unavailable on this platform. Use Inspect here or check on macOS or Linux.',
  unknown: 'Host sandbox availability unknown. Check access to the temporary folder and retry.',
};

interface Props {
  view: GolemView;
  bound: boolean;
  visible: boolean;
  frozen: boolean;
  retry(): void;
}

export function GolemPermissions({ view, bound, visible, frozen, retry }: Props) {
  const { permissions, sandbox } = view;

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
            {permissions === 'unavailable'
              ? 'Workspace permissions unavailable.'
              : 'Reading workspace permissions…'}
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
      {sandbox && !available && sandbox !== 'checking' && (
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
