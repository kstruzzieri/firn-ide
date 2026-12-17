import styles from './Terminal.module.css';
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { focusRelativeTabStop } from './tabStops';
import { acquireTerminal, fitToContainer } from './terminalRegistry';

interface TerminalContentProps {
  sessionId: string;
  isVisible: boolean;
  tabId: string;
  panelId: string;
}

export function TerminalContent({ sessionId, isVisible, tabId, panelId }: TerminalContentProps) {
  const containerDiv = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerDiv.current;
    if (!container) return;
    acquireTerminal(sessionId, container);
    const resizeObserver = new ResizeObserver(() => fitToContainer(sessionId));
    resizeObserver.observe(container);
    // The xterm and the backend PTY both outlive this unmount (panel collapse);
    // closing the session is what ends them.
    return () => resizeObserver.disconnect();
  }, [sessionId]);

  // Refit when visibility changes (tab switch)
  useEffect(() => {
    if (!isVisible) return;
    // Delay fit slightly so the container has its correct dimensions
    requestAnimationFrame(() => fitToContainer(sessionId));
  }, [isVisible, sessionId]);

  // The shell takes Tab and Shift+Tab, so Control with either leaves (#429).
  // Captured, so xterm never sees the key. An input method that is composing
  // keeps its own.
  const handleKeyDownCapture = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || !event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    focusRelativeTabStop(event.target as HTMLElement, event.shiftKey);
  };

  return (
    <div
      ref={containerDiv}
      onKeyDownCapture={handleKeyDownCapture}
      id={panelId}
      className={styles.terminalContent}
      role="tabpanel"
      aria-labelledby={tabId}
      style={{ display: isVisible ? 'block' : 'none' }}
    />
  );
}
