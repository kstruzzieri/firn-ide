import type { RunProfile } from '../types/runProfile';
import type { RunOutput } from '../types/runOutput';
import { useIDEStore } from '../stores/ideStore';
import { useGolemStore } from '../stores/golemStore';
import { useDraftStore } from '../golem/draftStore';
import { isBoundTo } from '../golem/projection';
import { FocusGolemWindow } from '../wails/bindings';

const MAX_TAIL_LINES = 25;
const MAX_PROMPT_CHARS = 2400;

/**
 * Format a concise diagnostic prompt for Golem containing the failed profile's
 * command, working directory, exit code, and trailing output.
 */
export function buildFailurePrompt(
  profile: Pick<RunProfile, 'name' | 'command' | 'workingDir'>,
  runOutput: Pick<RunOutput, 'exitCode' | 'entries'> | undefined
): string {
  const exitCode = runOutput?.exitCode ?? 1;
  const tail = (runOutput?.entries ?? []).slice(-MAX_TAIL_LINES);
  const stderrFirst = tail.filter((e) => e.stream === 'stderr');
  const excerptEntries = stderrFirst.length > 0 ? stderrFirst.slice(-15) : tail.slice(-15);
  const excerpt = excerptEntries.map((e) => e.text).join('\n');

  const lines = [
    `Help diagnose why the run profile "${profile.name}" failed (exit ${exitCode}).`,
    profile.command ? `Command: \`${profile.command}\`` : null,
    profile.workingDir ? `Working directory: \`${profile.workingDir}\`` : null,
    excerpt ? `\nRecent output:\n\`\`\`\n${excerpt}\n\`\`\`` : null,
  ].filter(Boolean);

  const prompt = lines.join('\n');
  return prompt.length > MAX_PROMPT_CHARS ? `${prompt.slice(0, MAX_PROMPT_CHARS - 1)}…` : prompt;
}

export type AskGolemResult =
  | { status: 'seeded'; conversationId: string }
  | { status: 'undocked' }
  | { status: 'unavailable' };

/**
 * Seed Golem's composer draft with failure context and reveal the Golem panel
 * without auto-sending (keeping the user in the loop and honoring #271's
 * docked/undocked draft ownership boundary).
 */
export async function askGolemAboutFailure(
  profile: Pick<RunProfile, 'name' | 'command' | 'workingDir'>,
  runOutput: Pick<RunOutput, 'exitCode' | 'entries'> | undefined
): Promise<AskGolemResult> {
  const prompt = buildFailurePrompt(profile, runOutput);
  const golem = useGolemStore.getState();
  const ide = useIDEStore.getState();

  if (golem.windowState.phase === 'ready') {
    // Keep the IDE focused until the write completes. A WebView may lack
    // clipboard access altogether or reject the write after a permission check.
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      ide.showToast('Could not copy failure context. Dock Golem and try again.', 'error');
      return { status: 'unavailable' };
    }
    try {
      await FocusGolemWindow();
    } catch {
      ide.showToast(
        'Copied failure context but could not focus Golem. Switch to its window and paste.',
        'error'
      );
      return { status: 'unavailable' };
    }
    ide.showToast(
      `Copied "${profile.name}" failure context — paste into the undocked Golem window.`,
      'info'
    );
    return { status: 'undocked' };
  }

  if (golem.hostFrozen || golem.windowState.phase !== 'closed') {
    ide.showToast('Golem is moving between windows. Try again in a moment.', 'info');
    return { status: 'unavailable' };
  }

  ide.revealCenterPanel('golem');

  // Both identities still describe the previous workspace until the new status arrives.
  if (
    golem.bridgePhase !== 'ready' ||
    golem.hydratedIdentity?.workspaceId !== ide.activeWorkspaceId
  ) {
    ide.showToast(
      'Golem is not connected to the current workspace yet. Try again in a moment.',
      'info'
    );
    return { status: 'unavailable' };
  }

  const convId = golem.selectedConversationId;
  const conversation = convId && golem.conversations[convId];
  if (!conversation || !isBoundTo(golem.hydratedIdentity, conversation.identity)) {
    ide.showToast('Select a Golem chat in the current workspace and try again.', 'info');
    return { status: 'unavailable' };
  }

  const { drafts, setDraft } = useDraftStore.getState();
  const draft = drafts[convId] ?? '';
  if (!draft.includes(prompt)) {
    setDraft(convId, draft ? `${draft}\n\n${prompt}` : prompt);
  }
  golem.requestComposerFocus();
  return { status: 'seeded', conversationId: convId };
}
