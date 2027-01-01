/* global File, FormData, Response, URL, queueMicrotask */
import fs from "node:fs";
import { URL as NodeURL, fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

describe("sw.js Share Target handler (P3-01 / TST-04)", () => {
  it("stores shared text, URL, and local PNG in shiguang_share_target/incoming and redirects 303 to /stream?shared=1", async () => {
    const swPath = fileURLToPath(new NodeURL("../../public/sw.js", import.meta.url));
    const swSource = fs.readFileSync(swPath, "utf8");
    const handlers = new Map();
    const events = {
      openedDbs: [],
      createdStores: [],
      transactions: [],
      puts: [],
      closed: false,
    };

    const fakeStore = {
      put(value, key) {
        events.puts.push({ value, key });
        return {};
      },
    };
    const fakeTx = {
      objectStore: (name) => {
        events.transactions.at(-1).objectStore = name;
        return fakeStore;
      },
      set oncomplete(fn) {
        queueMicrotask(fn);
      },
      onerror: null,
    };
    const fakeDb = {
      objectStoreNames: { contains: () => false },
      createObjectStore: (name) => {
        events.createdStores.push(name);
        return fakeStore;
      },
      transaction: (name, mode) => {
        events.transactions.push({ name, mode, objectStore: null });
        return fakeTx;
      },
      close: () => {
        events.closed = true;
      },
    };
    const fakeIndexedDb = {
      open: (name, version) => {
        events.openedDbs.push({ name, version });
        const req = { result: fakeDb };
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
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

    const sharedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
    const form = new FormData();
    form.append("title", "分享标题");
    form.append("text", "分享正文内容");
    form.append("url", "https://example.com/shared");
    form.append("files", new File([sharedBytes], "shared.png", { type: "image/png" }));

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
    expect(events.openedDbs).toEqual([{ name: "shiguang_share_target", version: undefined }]);
    expect(events.createdStores).toEqual(["incoming"]);
    expect(events.transactions).toEqual([
      { name: "incoming", mode: "readwrite", objectStore: "incoming" },
    ]);
    expect(events.puts).toHaveLength(1);
    expect(events.puts[0].key).toBe("latest");
    expect(events.puts[0].value).toMatchObject({
      title: "分享标题",
      text: "分享正文内容",
      url: "https://example.com/shared",
    });
    expect(events.puts[0].value.files).toHaveLength(1);
    expect(events.puts[0].value.files[0].name).toBe("shared.png");
    expect(events.puts[0].value.files[0].type).toBe("image/png");
    expect(events.puts[0].value.files[0].size).toBe(sharedBytes.byteLength);
    expect(events.closed).toBe(true);
  });
});
