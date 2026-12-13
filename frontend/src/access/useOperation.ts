import { useLayoutEffect, useRef, useState } from "react";

// A dismissed dialog or cancelled operation must never publish a late result.
export function useOperation() {
  const current = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState("");
  useLayoutEffect(
    () => () => {
      current.current?.abort();
      current.current = null;
    },
    [],
  );
  function cancel() {
    current.current?.abort();
    current.current = null;
    setBusy("");
  }
  async function run<T>(
    label: string,
    task: (signal: AbortSignal) => Promise<T>,
    accept: (result: T) => void,
    reject: () => void,
  ) {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(label);
    try {
      const result = await task(controller.signal);
      if (!controller.signal.aborted) accept(result);
    } catch {
      if (!controller.signal.aborted) reject();
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy("");
      }
    }
  }
  return { busy, run, cancel };
}
