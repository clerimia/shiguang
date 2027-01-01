/* global File, FormData, Response, URL, queueMicrotask */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { describe, expect, it, vi } from "vitest";

describe("sw.js Share Target handler (P3-01 / TST-04)", () => {
  it("stores shared text, URL, and local PNG in shiguang_share_target and redirects 303 to /stream?shared=1", async () => {
    const swPath = path.resolve(process.cwd(), "public/sw.js");
    const swSource = fs.readFileSync(swPath, "utf8");
    const handlers = new Map();
    const storedPayloads = [];
    const openedDbs = [];

    const fakeStore = {
      put(value) {
        storedPayloads.push(value);
        return {};
      },
    };
    const fakeTx = {
      objectStore: () => fakeStore,
      set oncomplete(fn) {
        queueMicrotask(fn);
      },
      onerror: null,
    };
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => fakeStore,
      transaction: () => fakeTx,
      close: () => undefined,
    };
    const fakeIndexedDb = {
      open: (name) => {
        openedDbs.push(name);
        const req = { result: fakeDb };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const fakeSelf = {
      location: { origin: "http://127.0.0.1:5173" },
      addEventListener: (name, fn) => handlers.set(name, fn),
      skipWaiting: () => undefined,
      clients: { claim: () => Promise.resolve() },
    };
    const fakeRedirect = (location, status) =>
      new Response(null, { status, headers: { location } });

    const registerSw = new Function("self", "indexedDB", "Response", "fetch", swSource);
    registerSw(fakeSelf, fakeIndexedDb, { redirect: fakeRedirect }, vi.fn());

    const form = new FormData();
    form.append("title", "分享标题");
    form.append("text", "分享正文内容");
    form.append("url", "https://example.com/shared");
    form.append(
      "files",
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], "shared.png", { type: "image/png" }),
    );

    let capturedResponse;
    handlers.get("fetch")?.({
      request: {
        url: new URL("http://127.0.0.1:5173/stream/share-target").href,
        method: "POST",
        formData: async () => form,
      },
      respondWith: (promise) => {
        capturedResponse = promise;
      },
    });

    const swRes = await capturedResponse;
    expect(swRes.status).toBe(303);
    expect(swRes.headers.get("location")).toBe("/stream?shared=1");
    expect(openedDbs).toEqual(["shiguang_share_target"]);
    expect(storedPayloads).toHaveLength(1);
    expect(storedPayloads[0]).toMatchObject({
      title: "分享标题",
      text: "分享正文内容",
      url: "https://example.com/shared",
    });
    expect(storedPayloads[0].files).toHaveLength(1);
  });
});
