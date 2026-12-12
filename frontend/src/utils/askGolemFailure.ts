import type { RunProfile } from '../types/runProfile';
import type { RunOutput } from '../types/runOutput';
import { useIDEStore } from '../stores/ideStore';
import { useGolemStore } from '../stores/golemStore';
import { useDraftStore } from '../golem/draftStore';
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
export function askGolemAboutFailure(
  profile: Pick<RunProfile, 'name' | 'command' | 'workingDir'>,
  runOutput: Pick<RunOutput, 'exitCode' | 'entries'> | undefined
): AskGolemResult {
  const prompt = buildFailurePrompt(profile, runOutput);
  const golem = useGolemStore.getState();
  const ide = useIDEStore.getState();

  if (golem.windowState.mode !== 'docked') {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(prompt).catch(() => {});
    }
    FocusGolemWindow().catch(() => {});
    ide.showToast(
      `Copied "${profile.name}" failure context — paste into the undocked Golem window.`,
      'info'
    );
    return { status: 'undocked' };
  }

  ide.revealCenterPanel('golem');

  const convId = golem.selectedConversationId ?? Object.keys(golem.conversations)[0] ?? null;
  if (!convId) {
    ide.showToast('Golem is not connected to this workspace yet.', 'info');
    return { status: 'unavailable' };
  }

  useDraftStore.getState().setDraft(convId, prompt);
  golem.requestComposerFocus();
  return { status: 'seeded', conversationId: convId };
}
