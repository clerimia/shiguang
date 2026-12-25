import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StreamSelection,
  StreamSelectionCheck,
  StreamSelectionClear,
  StreamSelectionSelectAll,
  StreamSelectionToolbar,
} from "../components/StreamSelection";

describe("StreamSelection primitive", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    container.remove();
    queryClient.clear();
  });

  it("toggles selection, supports shift range selection, select all, and clear", async () => {
    let selected: string[] = [];
    const render = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <StreamSelection
              items={["a", "b", "c", "d"]}
              value={selected}
              onValueChange={(next) => {
                selected = next;
                void render();
              }}
            >
              {["a", "b", "c", "d"].map((id) => (
                <StreamSelectionCheck key={id} value={id} data-id={id}>
                  {id}
                </StreamSelectionCheck>
              ))}
              <StreamSelectionToolbar data-toolbar>
                <StreamSelectionSelectAll>全选</StreamSelectionSelectAll>
                <StreamSelectionClear>清空</StreamSelectionClear>
              </StreamSelectionToolbar>
            </StreamSelection>
          </QueryClientProvider>,
        );
      });
    };

    await render();
    expect(container.querySelector("[data-toolbar]")).toBeNull();

    const btn = (id: string) => container.querySelector<HTMLButtonElement>(`[data-id="${id}"]`)!;

    await act(async () => {
      btn("a").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(selected).toEqual(["a"]);
    expect(container.querySelector("[data-toolbar]")).toBeTruthy();

    await act(async () => {
      btn("c").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(selected).toEqual(["a", "b", "c"]);

    const selectAll = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("全选"),
    )!;
    await act(async () => {
      selectAll.click();
    });
    expect(selected).toEqual(["a", "b", "c", "d"]);

    const clear = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("清空"),
    )!;
    await act(async () => {
      clear.click();
    });
    expect(selected).toEqual([]);
  });
});
