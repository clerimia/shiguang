import { useRef } from "react";
import type { CompositionEvent, KeyboardEvent } from "react";

export const useImeComposition = () => {
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);

  const compositionProps = {
    onCompositionStart: (_event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = true;
    },
    onCompositionEnd: (_event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      compositionEndedAtRef.current = Date.now();
    },
  };

  const isImeKeyEvent = (event: KeyboardEvent<HTMLTextAreaElement>) =>
    composingRef.current ||
    event.nativeEvent.isComposing ||
    Date.now() - compositionEndedAtRef.current < 150;

  return { compositionProps, isImeKeyEvent };
};
