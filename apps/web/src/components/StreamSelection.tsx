import { createParts } from "@ui-sdk/react/primitive";
import { streamSelection } from "@/primitives/stream-selection";

const parts = createParts(streamSelection, {
  root: "div",
  check: "button",
  toolbar: "div",
  "select-all": "button",
  clear: "button",
});

export const StreamSelection = parts.Root;
export const StreamSelectionCheck = parts.Check;
export const StreamSelectionToolbar = parts.Toolbar;
export const StreamSelectionSelectAll = parts.SelectAll;
export const StreamSelectionClear = parts.Clear;
