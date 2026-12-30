import type { SVGProps } from 'react';
import type { VisualState } from '../../types/runOutput';
import { AlertCircleIcon, CheckIcon, LoaderIcon, PlayIcon, RestartIcon, StopIcon } from '../icons';
import styles from './RunStateGlyph.module.css';

function HourglassIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M5 3h14v3L5 18v3h14v-3L5 6Z" />
    </svg>
  );
}

/** The button names the action. Keep the failure cross inside the restart arrow. */
export function RunActionIcon({ state }: { state: VisualState }) {
  switch (state) {
    case 'failed':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="23 4 23 10 17 10" />
          <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          <path d="M9 9l6 6m0-6-6 6" />
        </svg>
      );
    case 'stopped':
      return <RestartIcon aria-hidden="true" />;
    case 'stopping':
      return <HourglassIcon aria-hidden="true" />;
    case 'running':
      return <StopIcon aria-hidden="true" />;
    default:
      return <PlayIcon aria-hidden="true" />;
  }
}

// #697: a still glyph per run state, in place of the pulsing dots. The running
// arc is never spun. Each is named, because a run tab's own name is only its label.
const RUN_STATE_GLYPHS = {
  running: [LoaderIcon, 'Running'],
  success: [CheckIcon, 'Passed'],
  failed: [AlertCircleIcon, 'Failed'],
  stopping: [HourglassIcon, 'Stopping'],
  stopped: [StopIcon, 'Stopped'],
  idle: [PlayIcon, 'Idle'],
} as const;

export interface RunStateGlyphProps {
  state: string;
  /** 'tabs' keeps green on passed tabs (Output/Terminal); 'quiet' uses
   *  monochrome passed/idle glyphs for the Run Profiles 1A list & detail view. */
  tone?: 'tabs' | 'quiet';
  className?: string;
}

/** Canonical still run-state glyph shared by Run Output tabs, Terminal run tabs, and Run Profiles. */
export function RunStateGlyph({ state, tone = 'tabs', className }: RunStateGlyphProps) {
  // A saved run's state is a free-form backend string: an unknown one draws as idle.
  const known = Object.hasOwn(RUN_STATE_GLYPHS, state)
    ? (state as keyof typeof RUN_STATE_GLYPHS)
    : 'idle';
  const [Icon, label] = RUN_STATE_GLYPHS[known];
  const classes = [styles.runState, tone === 'quiet' ? styles.quiet : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  return <Icon role="img" aria-label={label} data-state={known} className={classes} />;
}
