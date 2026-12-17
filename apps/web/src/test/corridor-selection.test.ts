import { mount } from "@ui-sdk/core/testing";
import { describe, expect, it } from "vitest";
import { corridorSelection } from "../primitives/corridor-selection";

describe("corridorSelection", () => {
  it("selects multiple independent check parts without overwriting each other", async () => {
    const view = mount(
      corridorSelection,
      { items: ["a", "b", "c"] },
      `<root>
        <check value="a">A</check>
        <check value="b">B</check>
        <check value="c">C</check>
        <toolbar>
          <select-all>全选</select-all>
          <clear>清空</clear>
        </toolbar>
      </root>`,
    );

    try {
      const checkA = view.part("check", "a")!;
      const checkB = view.part("check", "b")!;
      expect(checkA).toBeTruthy();
      expect(checkB).toBeTruthy();

      await view.click(checkA);
      expect(view.state.value).toEqual(["a"]);
      expect(checkA.getAttribute("aria-checked")).toBe("true");
      expect(checkB.getAttribute("aria-checked")).toBe("false");

      await view.click(checkB);
      expect(view.state.value).toEqual(["a", "b"]);
      expect(checkA.getAttribute("aria-checked")).toBe("true");
      expect(checkB.getAttribute("aria-checked")).toBe("true");

      await view.click(checkA);
      expect(view.state.value).toEqual(["b"]);
      expect(checkA.getAttribute("aria-checked")).toBe("false");
      expect(checkB.getAttribute("aria-checked")).toBe("true");

      await view.click(view.part("select-all")!);
      expect(view.state.value).toEqual(["a", "b", "c"]);

      await view.click(view.part("clear")!);
      expect(view.state.value).toEqual([]);
    } finally {
      view.unmount();
    }
  });
});
