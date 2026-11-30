import { useSyncExternalStore } from 'react';
import { getUnits, UNITS_EVENT } from '../utils/units.js';

function subscribe(cb) {
  window.addEventListener(UNITS_EVENT, cb);
  return () => window.removeEventListener(UNITS_EVENT, cb);
}

/** 'metric' | 'imperial', re-rendering the caller when the player switches. */
export function useUnits() {
  return useSyncExternalStore(subscribe, getUnits, getUnits);
}
