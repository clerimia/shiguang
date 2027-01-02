import { createExecutionContext, env, reset } from "cloudflare:test";
import {
  artifactShareStateSchema,
  createArtifactShareResponseSchema,
  revokeArtifactShareResponseSchema,
} from "@shiguang/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;
const enabled: Env = { ...bindings, PUBLIC_SHARE_ENABLED: "true" };
const origin = "https://localhost";
const request = (path: string, init: RequestInit = {}, target = enabled) =>
  worker.fetch(new Request(origin + path, init), target, createExecutionContext());

function expectPrivate(response: Response) {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
}

async function expectMissing(response: Response) {
  expect(response.status).toBe(404);
  expectPrivate(response);
  expect(await response.text()).toBe("");
}

const create = { version: 1, expected_share_epoch: 0 };
const owner = async () => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  const cookie = `${SESSION_COOKIE}=${token}`;
  const api = (path: string, method = "GET", body?: unknown, target = enabled) =>
    request(
      path,
      {
        method,
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      target,
    );
  const published = await api("/api/artifacts", "POST", {
    title: "<第一版>",
    type: "web",
    content_text: '<script>alert("x")</script>',
    summary: "private summary",
  });
  expect(published.status).toBe(201);
  const { artifact } = await published.json<{ artifact: { id: string } }>();
  const path = `/api/artifacts/${artifact.id}/share`;
  return { api, path, token, cookie, id: artifact.id };
};

beforeEach(async () => {
  await reset();
});

describe("artifact sharing over HTTP", () => {
  it("pins the confirmed revision, rotates download bindings, and invalidates revoked and deleted links", async () => {
    const { api, path, id, cookie } = await owner();
    const state = async () => artifactShareStateSchema.parse(await (await api(path)).json());
    expect(await state()).toEqual({ share_epoch: 0, share: null });
    const created = await api(path, "POST", create);
    expect(created.status).toBe(201);
    expectPrivate(created);
    const { url, share } = createArtifactShareResponseSchema.parse(await created.json());
    expect(await state()).toEqual({ share_epoch: 1, share });
    const revision = await api("/api/artifacts", "POST", {
      artifact_id: id,
      base_version: 1,
      expected_current_version: 1,
      title: "private v2",
      type: "document",
      content_text: "new content",
    });
    expect(revision.status).toBe(200);
    const page = await request(url);
    expect(page.status).toBe(200);
    expectPrivate(page);
    const html = await page.text();
    expect(html).toContain("&lt;第一版&gt;");
    expect(html).toContain("web");
    expect(html).toContain('src="/artifact-preview.html"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    for (const privateField of [
      id,
      "private v2",
      "new content",
      "private summary",
      '<script>alert("x")</script>',
      "allow-same-origin",
      "/api/",
    ])
      expect(html).not.toContain(privateField);
    const download = `${url}/download/${share.binding_id}`;
    expect(html).toContain(download);
    const file = await request(download);
    expectPrivate(file);
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(file.headers.get("content-disposition")).toMatch(/^attachment;.*-v1/);
    expect(await file.text()).toBe('<script>alert("x")</script>');

    const update = { version: 2, binding_id: share.binding_id };
    expect((await api(path, "PUT", update, bindings)).status).toBe(403);
    await expectMissing(await request(url, {}, bindings));
    await expectMissing(await request(download, {}, bindings));
    const updated = await api(path, "PUT", update);
    expectPrivate(updated);
    const next = artifactShareStateSchema.parse(await updated.json());
    expect(next.share_epoch).toBe(2);
    expect(next.share?.version).toBe(2);
    expect(next.share?.binding_id).not.toBe(share.binding_id);
    await expectMissing(await request(download));
    expect(await (await request(url)).text()).toContain("private v2");
    const currentDownload = `${url}/download/${next.share!.binding_id}`;
    expect(await (await request(currentDownload)).text()).toBe("new content");
    const revoke = (binding: string, target = enabled) =>
      request(
        path,
        { method: "DELETE", headers: { cookie, origin, "if-match": `"${binding}"` } },
        target,
      );
    expect((await api(path, "PUT", update)).status).toBe(409);
    expect((await revoke(share.binding_id)).status).toBe(409);
    const revoked = await revoke(next.share!.binding_id, bindings);
    expectPrivate(revoked);
    expect(revokeArtifactShareResponseSchema.parse(await revoked.json())).toEqual({
      ok: true,
      share_epoch: 3,
      share: null,
    });
    await expectMissing(await request(url));
    await expectMissing(await request(currentDownload));
    expect((await revoke(next.share!.binding_id)).status).toBe(409);
    expect((await api(path, "POST", create)).status).toBe(409);
    const fresh = createArtifactShareResponseSchema.parse(
      await (await api(path, "POST", { ...create, expected_share_epoch: 3 })).json(),
    );
    expect(fresh.url).not.toBe(url);
    await expectMissing(await request(url));
    expect((await request(fresh.url)).status).toBe(200);
    expect((await api(`/api/artifacts/${id}`, "DELETE")).status).toBe(200);
    await expectMissing(await request(fresh.url));
    await expectMissing(await request(`${fresh.url}/download/${fresh.share.binding_id}`));
    expect((await api(path)).status).toBe(404);
    expect((await api(path, "POST", create)).status).toBe(404);
  });

  it("requires a valid owner cookie even alongside a valid bearer and guards every write against CSRF", async () => {
    const { path, token, cookie } = await owner();
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      for (const invalid of [
        "",
        `${SESSION_COOKIE}=invalid`,
        `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 2)}`,
      ]) {
        const denied = await request(
          path,
          { method, headers: { cookie: invalid, origin, authorization: `Bearer ${token}` } },
          enabled,
        );
        expect(denied.status).toBe(401);
        expectPrivate(denied);
      }
      const csrfCopies: HeadersInit[] = [
        ...(method === "GET" ? [] : [{ cookie }]),
        { cookie, "sec-fetch-site": "cross-site" },
        { cookie, origin: "https://other.invalid" },
        { cookie, origin, "sec-fetch-site": "same-site" },
      ];
      for (const headers of csrfCopies) {
        const denied = await request(path, { method, headers }, enabled);
        expect(denied.status).toBe(403);
        expectPrivate(denied);
      }
    }
  });

  it("defaults to closed, including link issuance and unmatched Worker paths", async () => {
    const { api, path } = await owner();
    const denied = await api(path, "POST", create, bindings);
    expect(denied.status).toBe(403);
    expectPrivate(denied);
    expect(await denied.text()).not.toContain("/share/");
    for (const suffix of ["", `/${"a".repeat(43)}`, "/invalid/unexpected"]) {
      await expectMissing(await request(`/share${suffix}`));
    }
  });
});
