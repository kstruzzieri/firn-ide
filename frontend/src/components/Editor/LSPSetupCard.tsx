import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LSPServerStatus } from '../../stores/lspStore';
import { useIDEStore, useWorkspace } from '../../stores/ideStore';
import { describeSetup } from './lspSetupNotice';
import { AlertCircleIcon, AlertTriangleIcon } from '../icons';
import {
  LSPRetryProvision,
  LSPSetInterpreter,
  LSPClearInterpreter,
  LSPDoctor,
} from '../../wails/bindings';
import styles from './LSPSetupCard.module.css';

function showActionError(action: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  useIDEStore.getState().showToast(`Failed to ${action}: ${message}`, 'error');
}

export function LSPSetupCard({
  status,
  workspacePath,
}: {
  status: LSPServerStatus | undefined;
  workspacePath: string;
}) {
  const notice = describeSetup(status);
  const openedFolder = useWorkspace()?.path ?? '';
  const targetRoot = status?.projectRoot || workspacePath;
  const [fetched, setFetched] = useState<{
    openedFolder: string;
    targetRoot: string;
    candidates: string[];
  } | null>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  // Bumped by every pick, every folder or target change, and unmount: a refused
  // Set is reported only while its pick is still the latest thing that happened.
  const epochRef = useRef(0);
  const action = status?.action;
  const wantsPicker = action === 'select_interpreter' || action === 'create_venv';

  useEffect(() => {
    let cancelled = false;
    if (wantsPicker && targetRoot) {
      const settle = (candidates: string[]) => {
        if (!cancelled) setFetched({ openedFolder, targetRoot, candidates });
      };
      LSPDoctor(targetRoot).then(
        (r) => settle(r?.candidates ?? []),
        () => settle([])
      );
    }
    return () => {
      cancelled = true;
    };
  }, [wantsPicker, openedFolder, targetRoot]);

  // The placeholder is disabled, so once the picked option is gone the browser
  // would select the first enabled option the next target inserts, showing an
  // interpreter nobody picked for it (and choosing it fires no change).
  // A layout cleanup runs inside the commit that shows the new target, so a
  // rejection settling before that commit's passive effects already sees the
  // bumped epoch.
  useLayoutEffect(
    () => () => {
      epochRef.current += 1;
      if (selectRef.current) selectRef.current.value = '';
    },
    [openedFolder, targetRoot]
  );

  // Only the pair the candidates were fetched for may offer them.
  const candidates =
    fetched?.openedFolder === openedFolder && fetched.targetRoot === targetRoot
      ? fetched.candidates
      : [];

  const showActions = action === 'retry' || wantsPicker || status?.configSource === 'override';

  // The status region is always mounted and unstyled: a region inserted
  // together with its text reaches VoiceOver as created, not changed, and is
  // not spoken.
  return (
    <div role="status" aria-live="polite">
      {notice && (
        <div className={styles.card}>
          {/* Named: colour alone carried the tone before #697. Info has no mark. */}
          {notice.tone === 'error' && (
            <AlertCircleIcon
              className={`${styles.icon} ${styles.errorIcon}`}
              role="img"
              aria-label="Error"
            />
          )}
          {notice.tone === 'warning' && (
            <AlertTriangleIcon
              className={`${styles.icon} ${styles.warningIcon}`}
              role="img"
              aria-label="Warning"
            />
          )}
          <div className={styles.body}>
            <span className={styles.message}>{notice.message}</span>
            <span className={styles.hint}>{notice.hint}</span>
            {showActions && (
              <div className={styles.actions}>
                {action === 'retry' && status && (
                  <button
                    type="button"
                    onClick={() =>
                      LSPRetryProvision(status.family, targetRoot).catch((error) =>
                        showActionError('retry LSP provisioning', error)
                      )
                    }
                  >
                    Retry
                  </button>
                )}
                {wantsPicker && (
                  <select
                    ref={selectRef}
                    aria-label="Select interpreter"
                    defaultValue=""
                    onChange={(e) => {
                      if (!e.target.value) return;
                      const epoch = ++epochRef.current;
                      LSPSetInterpreter(openedFolder, targetRoot, e.target.value).catch((error) => {
                        if (epoch !== epochRef.current) return;
                        showActionError('set the Python interpreter', error);
                        // Reset in place: a remount would drop keyboard focus.
                        if (selectRef.current) selectRef.current.value = '';
                      });
                    }}
                  >
                    <option value="" disabled>
                      Select interpreter...
                    </option>
                    {candidates.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                )}
                {status?.configSource === 'override' && (
                  <button
                    type="button"
                    onClick={() =>
                      LSPClearInterpreter(openedFolder, targetRoot).catch((error) =>
                        showActionError('reset the Python interpreter', error)
                      )
                    }
                  >
                    Reset to auto
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
