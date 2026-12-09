import { createParts } from "@ui-sdk/react/primitive";
import { corridorSelection } from "@/primitives/corridor-selection";

const parts = createParts(corridorSelection, {
  root: "div",
  check: "button",
  toolbar: "div",
  "select-all": "button",
  clear: "button",
});

export const CorridorSelection = parts.Root;
export const CorridorSelectionCheck = parts.Check;
export const CorridorSelectionToolbar = parts.Toolbar;
export const CorridorSelectionSelectAll = parts.SelectAll;
export const CorridorSelectionClear = parts.Clear;
