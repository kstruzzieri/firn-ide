import { AlertCircleIcon, CheckIcon, LoaderIcon, PlayIcon, StopIcon } from '../icons';
import styles from './RunStateGlyph.module.css';

// #697: a still glyph per run state, in place of the pulsing dots. The running
// arc is never spun. Each is named, because a run tab's own name is only its label.
const RUN_STATE_GLYPHS = {
  running: [LoaderIcon, 'Running'],
  success: [CheckIcon, 'Passed'],
  failed: [AlertCircleIcon, 'Failed'],
  stopping: [StopIcon, 'Stopping'],
  stopped: [StopIcon, 'Stopped'],
  idle: [StopIcon, 'Idle'],
} as const;

export interface RunStateGlyphProps {
  state: string;
  /** 'tabs' keeps green on passed tabs (Output/Terminal); 'quiet' uses
   *  monochrome passed/idle glyphs for the Run Profiles 1A list & detail view. */
  tone?: 'tabs' | 'quiet';
  /** In 'quiet' mode, draw an idle/dormant profile as a hollow play triangle. */
  idleAsPlay?: boolean;
  className?: string;
}

/** Canonical still run-state glyph shared by Run Output tabs, Terminal run tabs, and Run Profiles. */
export function RunStateGlyph({
  state,
  tone = 'tabs',
  idleAsPlay = false,
  className,
}: RunStateGlyphProps) {
  // A saved run's state is a free-form backend string: an unknown one draws as idle.
  const known = Object.hasOwn(RUN_STATE_GLYPHS, state)
    ? (state as keyof typeof RUN_STATE_GLYPHS)
    : 'idle';
  const [DefaultIcon, label] = RUN_STATE_GLYPHS[known];
  const Icon = known === 'idle' && idleAsPlay ? PlayIcon : DefaultIcon;
  const classes = [styles.runState, tone === 'quiet' ? styles.quiet : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  return <Icon role="img" aria-label={label} data-state={known} className={classes} />;
}
