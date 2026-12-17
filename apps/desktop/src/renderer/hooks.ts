import { useEffect, useState, useSyncExternalStore } from "react";
import type { ListModel, ListState } from "./load.js";

/** Ages tick from the local clock once a second; ticking sends no request (M15 section 6.2). */
export function useNow(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function useListState(model: ListModel): ListState {
  return useSyncExternalStore(
    (notify) => model.subscribe(notify),
    () => model.current,
    () => model.current, // getServerSnapshot: renderToStaticMarkup tests
  );
}
