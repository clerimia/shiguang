import { describe, expect, it } from "vitest";
import * as agent from "../src/agent/machine-policy";
import { assertMaintenanceConfirm, assertOwnerBrowserInput } from "../src/lib/machine-policy";

describe("主人设备操作校验", () => {
  it("Agent 与设置路由共用同一套校验", () => {
    expect(agent.assertMaintenanceConfirm).toBe(assertMaintenanceConfirm);
    expect(agent.assertOwnerBrowserInput).toBe(assertOwnerBrowserInput);
  });

  it("仅卸载要求精确确认目标设备", () => {
    assertMaintenanceConfirm("home", { action: "update" });
    assertMaintenanceConfirm("home", { action: "uninstall", confirm: "home" });
    for (const confirm of [undefined, "other"]) {
      expect(() => assertMaintenanceConfirm("home", { action: "uninstall", confirm })).toThrow(
        expect.objectContaining({
          status: 400,
          code: "BAD_REQUEST",
          message: "请确认卸载目标设备",
        }),
      );
    }
  });

  it("只允许公开网页，交还控制权须走专用入口", () => {
    assertOwnerBrowserInput({ action: "open", spaceId: 2, url: "https://example.org/" });
    expect(() => assertOwnerBrowserInput({ action: "resume" })).toThrow("请显式交还控制权");
    for (const url of ["http://127.0.0.1/", "https://user@example.org/", "file:///tmp"]) {
      expect(() => assertOwnerBrowserInput({ action: "navigate", url })).toThrow(
        "需要有效的公开网页地址",
      );
    }
  });
});
