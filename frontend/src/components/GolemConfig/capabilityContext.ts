import { createContext } from 'react';
import type { CapabilityStoreStatus } from '../../types/golem';
import type { Change } from '../../types/golemConfig';

/** The displayed document owns the store status, including in portaled popups. */
export const CapabilityContext = createContext<{
  store?: CapabilityStoreStatus;
  changes: readonly Change[];
  reviewAccess?: (provider: string) => void;
} | null>(null);
