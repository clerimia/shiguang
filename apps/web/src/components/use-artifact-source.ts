import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

// Keep drafts in memory, scoped to the history entry rather than the public URL or history.state.
export function useArtifactSource<T>(initial: T) {
  const { key, pathname } = useLocation();
  const client = useQueryClient();
  const [saved] = useState(() =>
    client.getQueryData<{ draft: T; top: number }>(["artifact-source", pathname, key]),
  );
  const [draft, setDraft] = useState(saved?.draft ?? initial);
  const latest = useRef(draft);
  useLayoutEffect(() => {
    latest.current = draft;
  }, [draft]);
  const scrollRef = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return;
      element.scrollTop = saved?.top ?? 0;
      return () => {
        client.setQueryData(["artifact-source", pathname, key], {
          draft: latest.current,
          top: element.scrollTop,
        });
      };
    },
    [client, key, pathname, saved],
  );
  return { draft, setDraft, scrollRef };
}
