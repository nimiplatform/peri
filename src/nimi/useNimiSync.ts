import { useEffect, useSyncExternalStore } from "react";
import { nimiPeriSync, type NimiSyncSnapshot } from "./storage-sync";

const subscribe = (listener: () => void): (() => void) =>
  nimiPeriSync.subscribe(listener);
const getSnapshot = (): NimiSyncSnapshot => nimiPeriSync.getSnapshot();

export function useNimiSync(): NimiSyncSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useStartNimiSync(): void {
  useEffect(() => {
    nimiPeriSync.start();
  }, []);
}
