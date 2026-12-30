import type { VisualState } from '../../types/runOutput';

export function runActionLabel(name: string, visualState: VisualState, selected = false): string {
  switch (visualState) {
    case 'running':
      return selected ? `Stop selected profile: ${name}` : `Stop ${name}`;
    case 'stopping':
      return `Stopping ${name}`;
    case 'failed':
      return `Restart failed profile: ${name}`;
    case 'stopped':
      return `Restart stopped profile: ${name}`;
    case 'success':
      return selected ? `Run selected profile: ${name}` : `Run ${name}, last run passed`;
    default:
      return selected ? `Run selected profile: ${name}` : `Run ${name}`;
  }
}
