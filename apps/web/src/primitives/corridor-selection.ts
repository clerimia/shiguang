import {
  createChange,
  createSelection,
  definePrimitive,
  type ChangeDetails,
} from "@ui-sdk/core";

export type CorridorSelectionReason = "item-press" | "clear" | "select-all" | "imperative";

export interface CorridorSelectionOptions {
  value?: string[];
  defaultValue?: string[];
  items?: string[];
  onValueChange?: (value: string[], details: ChangeDetails<CorridorSelectionReason>) => void;
}

/**
 * 回廊条目的多选与 Shift 范围选择行为原语（基于 @ui-sdk/core）。
 */
export const corridorSelection = definePrimitive({
  name: "corridor-selection",
  options: {
    value: "list",
    defaultValue: "list",
    items: "list",
    onValueChange: "callback",
  },
  controlled: ["value"],
  state: (options: CorridorSelectionOptions) => ({
    value: options.value ?? options.defaultValue ?? [],
  }),
  sync: (options: CorridorSelectionOptions) =>
    options.value === undefined ? {} : { value: options.value },
  api: (context) => {
    const change = createChange(context);
    const model = createSelection(context, {
      key: "value",
      set: (next, details) => change("value", next, details),
      order: () => context.options().items ?? [],
      multiple: () => true,
    });

    return {
      isSelected: (id: string) => model.isSelected(id),
      count: () => context.store.get().value.length,
      total: () => (context.options().items ?? []).length,
      allSelected: () => {
        const items = context.options().items ?? [];
        return items.length > 0 && items.every((id) => model.isSelected(id));
      },
      toggleItem: (id: string, event?: Event) => {
        const shift = event instanceof MouseEvent && event.shiftKey;
        if (shift && model.anchor()) {
          model.extend(id, { reason: "item-press", event, additive: true });
          return;
        }
        model.toggle(id, { reason: "item-press", event });
      },
      selectAll: (event?: Event) => {
        const items = context.options().items ?? [];
        if (items.length === 0) return;
        const all = items.every((id) => model.isSelected(id));
        change("value", all ? [] : [...items], { reason: "select-all", event });
        model.setAnchor(all ? null : (items.at(-1) ?? null));
      },
      clear: (event?: Event) => {
        if (context.store.get().value.length === 0) return;
        change("value", [], { reason: "clear", event });
        model.setAnchor(null);
      },
    };
  },
  slots: (slot) => ({
    root: slot<object, { selecting: boolean; count: number }>({
      state: (state) => ({
        selecting: state.value.length > 0,
        count: state.value.length,
      }),
      attrs: (state) => ({
        "data-selecting": state.value.length > 0 ? "" : undefined,
      }),
      on: {
        keydown: (event, { api }) => {
          if (event.key === "Escape" && api.count() > 0) {
            api.clear(event);
          }
        },
      },
    }),
    check: slot<{ itemId: string }, { selected: boolean }>({
      props: { itemId: "string" },
      role: "checkbox",
      focus: "native",
      state: (_state, { props, api }) => ({
        selected: api.isSelected(props.itemId),
      }),
      attrs: (_state, { props, api }) => {
        const selected = api.isSelected(props.itemId);
        return {
          type: "button",
          role: "checkbox",
          "aria-checked": selected ? "true" : "false",
          "data-selected": selected ? "true" : "false",
        };
      },
      press: ({ api, props }, event) => {
        api.toggleItem(props.itemId, event);
      },
    }),
    toolbar: slot<object, { count: number; total: number; allSelected: boolean }>({
      present: (state) => state.value.length > 0,
      state: (state, { api }) => ({
        count: state.value.length,
        total: api.total(),
        allSelected: api.allSelected(),
      }),
    }),
    "select-all": slot<object, { allSelected: boolean }>({
      role: "button",
      focus: "native",
      present: (_state, { api }) => !api.allSelected() && api.total() > 1,
      state: (_state, { api }) => ({ allSelected: api.allSelected() }),
      attrs: () => ({ type: "button" }),
      press: ({ api }, event) => api.selectAll(event),
    }),
    clear: slot<object, object>({
      role: "button",
      focus: "native",
      attrs: () => ({ type: "button" }),
      press: ({ api }, event) => api.clear(event),
    }),
  }),
});
