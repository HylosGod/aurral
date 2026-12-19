import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import http from "node:http";

import { startEmbedHost, youtubeWrapperFor } from "../../desktop/src/embedHost.ts";
import {
  directYoutubeEmbedSrc,
  wrappedYoutubeEmbedSrc,
} from "../../frontend/src/utils/youtubeEmbed.ts";

const VIDEO = "M7lc1UVf-VE";
const ORIGIN = "http://127.0.0.1:5555";

test("the wrapper gives YouTube an http origin and only forwards numeric player params", () => {
  const html = youtubeWrapperFor(
    `/youtube/${VIDEO}?start=42&rel=0&autoplay=1&origin=https://evil.test`,
    ORIGIN,
  );
  assert.ok(html);
  const src = new URL(/src="([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&"));

  assert.equal(src.origin, "https://www.youtube-nocookie.com");
  assert.equal(src.pathname, `/embed/${VIDEO}`);
  assert.equal(src.searchParams.get("origin"), ORIGIN);
  assert.equal(src.searchParams.get("start"), "42");
  assert.equal(src.searchParams.get("rel"), "0");
  assert.equal(src.searchParams.get("autoplay"), "1");
  assert.equal(src.searchParams.get("playsinline"), "1");
  assert.match(html, /allowfullscreen/);
});

test("the wrapper serves nothing but a well-formed video id", () => {
  for (const pathname of [
    "/",
    "/youtube/",
    "/youtube/short",
    `/youtube/${VIDEO}/extra`,
    '/youtube/"><script>x',
    "/other",
  ]) {
    assert.equal(youtubeWrapperFor(pathname, ORIGIN), null, pathname);
  }
});

test("the live host answers only its own Host header", async (t) => {
  const host = await startEmbedHost();
  t.onTestFinished(() => host.close());
  assert.match(host.origin, /^http:\/\/127\.0\.0\.1:\d+$/);

  const get = (pathname: string, hostHeader = new URL(host.origin).host) =>
    new Promise<{ body: string; status: number }>((resolve, reject) => {
      const request = http.get(
        `${host.origin}${pathname}`,
        { headers: { host: hostHeader } },
        (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve({ body, status: response.statusCode ?? 0 }));
        },
      );
      request.on("error", reject);
    });

  const ok = await get(`/youtube/${VIDEO}`);
  assert.equal(ok.status, 200);
  assert.match(ok.body, new RegExp(`origin=${encodeURIComponent(host.origin)}`));
  assert.equal((await get("/youtube/nope")).status, 404);
  assert.equal((await get(`/youtube/${VIDEO}`, "evil.test")).status, 404);
});

test("the frontend builds a direct URL for browsers and a wrapper URL for the desktop shell", () => {
  const embed = `https://www.youtube-nocookie.com/embed/${VIDEO}`;

  const direct = new URL(directYoutubeEmbedSrc(embed));
  assert.equal(direct.origin, "https://www.youtube-nocookie.com");
  assert.equal(direct.searchParams.get("autoplay"), "1");
  assert.equal(direct.searchParams.get("rel"), "0");

  const wrapped = new URL(wrappedYoutubeEmbedSrc(embed, ORIGIN));
  assert.equal(wrapped.origin, ORIGIN);
  assert.equal(wrapped.pathname, `/youtube/${VIDEO}`);
  assert.equal(wrapped.searchParams.get("autoplay"), "1");
  assert.equal(wrapped.searchParams.get("rel"), "0");

  assert.equal(
    wrappedYoutubeEmbedSrc(embed, "aurral://app"),
    directYoutubeEmbedSrc(embed),
    "a non-http host origin falls back to the direct embed",
  );
});
