'use client';

import { createContext, useContext } from 'react';

/** Null outside <AlertsProvider>: every consumer must tolerate that. */
export const AlertsContext = createContext(null);

export function useAlerts() {
  return useContext(AlertsContext);
}
