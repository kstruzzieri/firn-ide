import { useCallback, useEffect, useState } from 'react';
import { useLiveAnnouncement } from '../../hooks/useLiveAnnouncement';

type Message = { text: string; provider?: string };
const EMPTY = { text: '' };

/**
 * A batch is born at completion, never when an observation is rendered.
 * Keep it independent of notice visibility. Start spacing only after WebKit's
 * focus/repeat gap has elapsed and the active message has actually appeared.
 */
export function useActionAnnouncements(
  ordinary: { text: string; queued?: boolean },
  pending: ReadonlySet<string>
) {
  const [queue, setQueue] = useState<Message[]>([]);
  const enqueue = useCallback(
    (messages: Message[], obsolete?: ReadonlySet<string>) =>
      setQueue((current) => [
        ...current.filter((item) => !item.provider || !obsolete?.has(item.provider)),
        ...messages,
      ]),
    []
  );
  const clearQueue = useCallback(() => setQueue([]), []);
  const visible = queue.filter(
    (item) => item.provider === undefined || !pending.has(item.provider)
  );
  if (visible.length !== queue.length) setQueue(visible);
  const active = visible[0];
  const liveAnnouncement = useLiveAnnouncement(
    active ?? (ordinary.queued ? EMPTY : ordinary),
    !!active
  );
  useEffect(() => {
    if (!active || !liveAnnouncement) return;
    const timer = window.setTimeout(
      () => setQueue((current) => (current[0] === active ? current.slice(1) : current)),
      1100
    );
    return () => window.clearTimeout(timer);
  }, [active, liveAnnouncement]);
  return { liveAnnouncement, enqueue, clearQueue };
}
