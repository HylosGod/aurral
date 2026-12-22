// Core metadata providers with faked HTTP, Beets flexible/album fields, and the
// catalog fallback with its fork.db warm cache (known-bad artists from
// metadata/testCases.ts). No live service is ever called.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vite-plus/test";
import { readBeetsLibraryDb } from "../../backend/fork/beets/libraryReader.ts";
import { resolveArtistCatalog } from "../../backend/fork/metadata/fallback.ts";
import {
  loadAlbumTracks,
  saveAlbumTracks,
  albumForkId,
  artistForkId,
} from "../../backend/fork/metadata/fallbackCache.ts";
import { createPacedClient, type FetchFn } from "../../backend/fork/metadata/http.ts";
import { createAcoustidProvider } from "../../backend/fork/metadata/providers/acoustid.ts";
import { createCoverartProvider } from "../../backend/fork/metadata/providers/coverart.ts";
import {
  createDeezerProvider,
  deezerExplicitCode,
} from "../../backend/fork/metadata/providers/deezer.ts";
import { createDiscogsProvider } from "../../backend/fork/metadata/providers/discogs.ts";
import { createLastfmProvider, pickGenres } from "../../backend/fork/metadata/providers/lastfm.ts";
import { createLyricsProvider } from "../../backend/fork/metadata/providers/lyrics.ts";
import { createSpotifyProvider } from "../../backend/fork/metadata/providers/spotify.ts";
import { createYoutubeMusicProvider } from "../../backend/fork/metadata/providers/youtubeMusic.ts";
import { MUSICBRAINZ_PROVIDER_ID } from "../../backend/fork/metadata/providers/musicbrainz.ts";
import { ProviderRegistry } from "../../backend/fork/metadata/registry.ts";
import { FORK_TEST_CASES } from "../../backend/fork/metadata/testCases.ts";
import type { MetadataProvider, ProviderContext } from "../../backend/fork/metadata/types.ts";
import { makeTempDir } from "./beetsFixture.ts";
import { fixtureForkDb } from "./libraryFixture.ts";

const ctx = (
  credentials: Record<string, string> = {},
  options: Record<string, unknown> = {},
): ProviderContext => ({
  settings: { enabled: true, priority: 0, credentials, options },
});

function fakeFetch(routes: [RegExp, (url: string, init?: RequestInit) => unknown][]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn: FetchFn = (url, init) => {
    calls.push({ url, init });
    const route = routes.find(([pattern]) => pattern.test(url));
    if (!route) return Promise.resolve(new Response("not found", { status: 404 }));
    const body = route[1](url, init);
    if (body instanceof Response) return Promise.resolve(body);
    return Promise.resolve(Response.json(body));
  };
  return { fetchFn, calls };
}

test("paced client: caches GETs, dedupes in-flight, retries once on 429, maps 404 to null when asked", async () => {
  let hits = 0;
  let limited = true;
  const { fetchFn } = fakeFetch([
    [/\/cached/, () => ({ n: ++hits })],
    [
      /\/limited/,
      () =>
        limited
          ? ((limited = false), new Response("", { status: 429, headers: { "retry-after": "0" } }))
          : { ok: true },
    ],
  ]);
  const client = createPacedClient({ name: "T", minIntervalMs: 0, fetchFn });
  const [a, b] = await Promise.all([
    client.json("https://x/cached"),
    client.json("https://x/cached"),
  ]);
  assert.deepEqual([a, b], [{ n: 1 }, { n: 1 }]);
  assert.deepEqual(await client.json("https://x/cached"), { n: 1 });
  assert.deepEqual(await client.json("https://x/limited"), { ok: true });
  assert.equal(await client.json("https://x/missing", { emptyOn: [404] }), null);
  await assert.rejects(client.json("https://x/other-missing"), /404/);
});

test("Discogs: token header, artist search, catalog from masters, track lookup", async () => {
  const { fetchFn, calls } = fakeFetch([
    [
      /database\/search\?.*type=artist/,
      () => ({
        results: [{ id: 7, title: "Crime Affiliates (2)", cover_image: "https://img/a.jpg" }],
      }),
    ],
    [
      /artists\/7\/releases/,
      () => ({
        releases: [
          {
            id: 70,
            type: "master",
            title: "Tape",
            artist: "Crime Affiliates",
            year: 2014,
            role: "Main",
          },
        ],
      }),
    ],
  ]);
  const discogs = createDiscogsProvider({ fetchFn });
  await assert.rejects(discogs.searchArtists?.("x", ctx()) ?? Promise.resolve(), /token/);
  const [artist] = (await discogs.searchArtists?.("Crime Affiliates", ctx({ token: "T0K" }))) ?? [];
  assert.equal(artist?.name, "Crime Affiliates");
  assert.equal(new Headers(calls[0]?.init?.headers).get("authorization"), "Discogs token=T0K");
  const albums = artist
    ? ((await discogs.getArtistCatalog?.(artist, ctx({ token: "T0K" }))) ?? [])
    : [];
  assert.equal(albums[0]?.title, "Tape");
  assert.equal(albums[0]?.sources[0]?.providerId, "discogs");
});

test("Spotify: client-credentials token is cached; explicit and ISRC come through", async () => {
  let tokens = 0;
  const { fetchFn } = fakeFetch([
    [
      /accounts\.spotify\.com\/api\/token/,
      () => ({ access_token: `tok${++tokens}`, expires_in: 3600 }),
    ],
    [
      /\/v1\/search\?.*type=track/,
      () => ({
        tracks: {
          items: [
            {
              id: "t1",
              name: "Money",
              explicit: true,
              duration_ms: 200000,
              external_ids: { isrc: "USX1" },
              artists: [{ name: "A" }],
              album: { name: "LP" },
            },
          ],
        },
      }),
    ],
  ]);
  const spotify = createSpotifyProvider({ fetchFn });
  const settings = ctx({ clientId: "id", clientSecret: "secret" });
  const [track] = (await spotify.lookupTrack?.("A", "Money", settings)) ?? [];
  await spotify.lookupTrack?.("A", "Money 2", settings);
  assert.equal(tokens, 1);
  assert.equal(track?.explicit, true);
  assert.equal(track?.isrc, "USX1");
});

test("Deezer: catalog via Aurral's client, explicit codes (3 = edited/clean)", async () => {
  const sent: string[] = [];
  const send = (path: string) => {
    sent.push(path);
    if (path === "/search/artist")
      return Promise.resolve({ data: [{ id: 5, name: "Crime Affiliates" }] });
    if (path === "/artist/5/albums")
      return Promise.resolve({
        data: [
          { id: 50, title: "Tape", record_type: "album", explicit_lyrics: true },
          { id: 51, title: "Comp", record_type: "compile" },
        ],
      });
    if (path === "/search/track")
      return Promise.resolve({
        data: [
          {
            id: 9,
            title: "Money",
            duration: 200,
            explicit_content_lyrics: 3,
            artist: { name: "A" },
          },
        ],
      });
    return Promise.resolve(null);
  };
  const deezer = createDeezerProvider({ send });
  const [artist] = (await deezer.searchArtists?.("Crime Affiliates", ctx())) ?? [];
  const albums = artist ? ((await deezer.getArtistCatalog?.(artist, ctx())) ?? []) : [];
  assert.deepEqual(
    albums.map((album) => [album.title, album.explicit]),
    [["Tape", true]],
  );
  const [track] = (await deezer.lookupTrack?.("A", "Money", ctx())) ?? [];
  assert.equal(track?.explicit, false);
  assert.equal(track?.durationMs, 200_000);
  assert.equal(deezerExplicitCode({ explicit_content_lyrics: 3 }), 2);
  assert.equal(deezerExplicitCode({ explicit_lyrics: true }), 1);
  assert.equal(deezerExplicitCode({}), null);
});

test("Last.fm genres: album tags, then artist tags, whitelist and weights", async () => {
  const { fetchFn } = fakeFetch([
    [/method=album\.gettoptags/, () => ({ toptags: { tag: [] } })],
    [
      /method=artist\.gettoptags/,
      () => ({
        toptags: {
          tag: [
            { name: "Hip Hop", count: 100 },
            { name: "seen live", count: 90 },
            { name: "trap", count: 5 },
          ],
        },
      }),
    ],
  ]);
  const lastfm = createLastfmProvider({ fetchFn, allowed: new Set(["hip hop", "trap"]) });
  assert.deepEqual(await lastfm.getGenres?.("A", "LP", ctx({ apiKey: "k" })), ["hip hop"]);
  assert.deepEqual(
    pickGenres([{ name: "Rap", count: 50 }], { count: 3, minWeight: 10, allowed: null }),
    ["rap"],
  );
});

test("Cover art: Cover Art Archive first, then iTunes; LRCLIB keeps synced and plain apart", async () => {
  const { fetchFn } = fakeFetch([
    [
      /coverartarchive\.org\/release-group\/rg1/,
      () => ({ images: [{ image: "https://caa/front.jpg", front: true }] }),
    ],
    [
      /itunes\.apple\.com\/search/,
      () => ({
        results: [
          { collectionName: "Tape", collectionId: 3, artworkUrl100: "https://it/100x100bb.jpg" },
        ],
      }),
    ],
    [
      /lrclib\.net\/api\/get/,
      () => ({ id: 1, plainLyrics: "plain", syncedLyrics: "[00:01.00] synced" }),
    ],
  ]);
  const coverart = createCoverartProvider({ fetchFn, deezer: () => Promise.resolve(null) });
  const fromCaa = await coverart.getArt?.(
    { title: "LP", artistName: "A", mbid: "rg1", sources: [] },
    ctx(),
  );
  assert.equal(fromCaa?.[0]?.url, "https://caa/front.jpg");
  const fromItunes = await coverart.getArt?.(
    { title: "Tape", artistName: "A", sources: [] },
    ctx(),
  );
  assert.equal(fromItunes?.[0]?.url, "https://it/1200x1200bb.jpg");
  const lyrics = await createLyricsProvider({ fetchFn }).getLyrics?.(
    { title: "T", artistName: "A", durationMs: 200_000, sources: [] },
    ctx(),
  );
  assert.deepEqual([lyrics?.plain, lyrics?.synced], ["plain", "[00:01.00] synced"]);
});

test("AcoustID: fingerprint via an injected fpcalc, POST lookup, score threshold", async () => {
  const { fetchFn, calls } = fakeFetch([
    [
      /api\.acoustid\.org\/v2\/lookup/,
      () => ({
        status: "ok",
        results: [
          {
            id: "a1",
            score: 0.9,
            recordings: [{ id: "rec-1", title: "Money", duration: 200, artists: [{ name: "A" }] }],
          },
          { id: "a2", score: 0.2 },
        ],
      }),
    ],
  ]);
  const acoustid = createAcoustidProvider({
    fetchFn,
    fingerprinter: () => Promise.resolve({ duration: 200.4, fingerprint: "AQAA" }),
  });
  const matches = (await acoustid.fingerprint?.("/m/a.flac", ctx({ apiKey: "key" }))) ?? [];
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.recordingMbid, "rec-1");
  assert.equal(calls[0]?.init?.method, "POST");
  assert.match(String(calls[0]?.init?.body), /duration=200/);
  assert.match(String(calls[0]?.init?.body), /client=key/);
  assert.doesNotMatch(String(calls[0]?.init?.body), /user=/);

  await acoustid.fingerprint?.("/m/a.flac", ctx({ apiKey: "key", userKey: "user-key" }));
  assert.match(String(calls[1]?.init?.body), /user=user-key/);

  const registry = new ProviderRegistry(() => null);
  registry.register(acoustid);
  assert.deepEqual(
    registry.missingCredentials(acoustid, {
      enabled: true,
      priority: 0,
      credentials: { apiKey: "key" },
      options: {},
    }),
    [],
    "the user key is optional",
  );
  assert.deepEqual(
    registry.missingCredentials(acoustid, {
      enabled: true,
      priority: 0,
      credentials: {},
      options: {},
    }),
    ["apiKey"],
  );
});

test("YouTube Music maps song and artist search hits to metadata candidates", async () => {
  const youtube = createYoutubeMusicProvider({
    songSearch: {
      search: async () => [
        {
          id: "video000001",
          title: "Worst",
          artists: ["SAHXL"],
          album: "worst - Single",
          durationSec: 181,
          cover: "https://cover/400x400",
        },
      ],
    },
    artistSearch: {
      search: async () => [{ id: "UC4I8aMvF6G_x6n-1ZWnlq1Q", name: "Sahxl", image: "https://img" }],
    },
    albumSearch: {
      search: async () => [
        {
          id: "album000001",
          title: "Worst",
          artists: ["SAHXL"],
          year: "2024",
          cover: "https://album/cover",
          primaryType: "Single",
        },
      ],
    },
    albumDetails: {
      fetch: async (albumId) => ({
        id: albumId,
        title: "Worst",
        artists: ["SAHXL"],
        year: "2024",
        cover: "https://album/cover",
        primaryType: "Single",
        tracks: [
          {
            title: "Worst",
            artists: ["SAHXL"],
            durationSec: 181,
            trackNumber: 1,
            discNumber: null,
          },
        ],
      }),
    },
    artistCatalog: {
      fetch: async () => [
        {
          id: "album000002",
          title: "NEVERMIND",
          artists: ["Sahxl"],
          year: "2025",
          cover: "https://album/nevermind",
          primaryType: "Album",
        },
      ],
    },
  });

  const [track] = (await youtube.lookupTrack?.("SAHXL", "worst", ctx())) ?? [];
  assert.equal(track?.title, "Worst");
  assert.equal(track?.artistName, "SAHXL");
  assert.equal(track?.albumTitle, "worst - Single");
  assert.equal(track?.durationMs, 181_000);
  assert.equal(track?.sources[0]?.providerId, "youtubeMusic");
  assert.match(String(track?.sources[0]?.url), /music\.youtube\.com\/watch\?v=video000001/);

  const [artist] = (await youtube.searchArtists?.("Sahxl", ctx())) ?? [];
  assert.ok(artist);
  assert.equal(artist.name, "Sahxl");
  assert.equal(artist.imageUrl, "https://img");
  assert.equal(artist.sources[0]?.providerId, "youtubeMusic");

  const catalog = (await youtube.getArtistCatalog?.(artist, ctx())) ?? [];
  assert.deepEqual(
    catalog.map((album) => [album.title, album.artistName, album.primaryType]),
    [["NEVERMIND", "Sahxl", "Album"]],
  );

  const album = await youtube.lookupAlbum?.("SAHXL", "Worst", ctx());
  assert.ok(album);
  assert.equal(album.title, "Worst");
  assert.equal(album.coverUrl, "https://album/cover");
  assert.deepEqual(
    album.tracks?.map((entry) => [entry.title, entry.trackNumber, entry.durationMs]),
    [["Worst", 1, 181_000]],
  );

  const art = (await youtube.getArt?.(album, ctx())) ?? [];
  assert.deepEqual(
    art.map((entry) => [entry.kind, entry.url]),
    [["front", "https://album/cover"]],
  );
});

test("Beets reader keeps flexible attributes and album-level fields", () => {
  const dir = makeTempDir("fork-flex-");
  const dbPath = join(dir, "library.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, path BLOB NOT NULL, album_id INTEGER, title TEXT, artist TEXT, album TEXT, mb_trackid TEXT, isrc TEXT, trackdisambig TEXT);
    CREATE TABLE item_attributes (id INTEGER PRIMARY KEY, entity_id INTEGER, key TEXT, value TEXT);
    CREATE TABLE albums (id INTEGER PRIMARY KEY, albumtype TEXT, label TEXT, albumdisambig TEXT);
    CREATE TABLE album_attributes (id INTEGER PRIMARY KEY, entity_id INTEGER, key TEXT, value TEXT);
    INSERT INTO items VALUES (1, '/m/a.flac', 10, 'Money (Clean)', 'A', 'LP', NULL, 'USX1', 'clean version');
    INSERT INTO item_attributes (entity_id, key, value) VALUES (1, 'data_source', 'Deezer'), (1, 'deezer_track_id', '9'), (1, 'itunesadvisory', '2');
    INSERT INTO albums VALUES (10, 'album', 'Label', 'edited');
    INSERT INTO album_attributes (entity_id, key, value) VALUES (10, 'discogs_albumid', '70');
  `);
  db.close();
  const [item] = readBeetsLibraryDb(dbPath).items;
  assert.equal(item?.dataSource, "Deezer");
  assert.equal(item?.identified, true);
  assert.equal(item?.flex.isrc, "USX1");
  assert.equal(item?.flex.trackdisambig, "clean version");
  assert.equal(item?.flex.itunesadvisory, "2");
  assert.equal(item?.flex.deezer_track_id, "9");
  assert.deepEqual(item?.albumFields, {
    albumdisambig: "edited",
    albumtype: "album",
    discogs_albumid: "70",
    label: "Label",
  });
});

function fakeProvider(
  id: string,
  priority: number,
  data: { artists?: string[]; albums?: string[] },
  counter: { calls: number },
): MetadataProvider {
  return {
    id,
    displayName: id,
    description: id,
    capabilities: ["artistSearch", "artistCatalog"],
    requiredCredentials: [],
    defaults: { enabled: true, priority },
    beetsPlugins: [],
    searchArtists: (query) => {
      counter.calls += 1;
      return Promise.resolve(
        (data.artists ?? [])
          .filter((name) => name === query)
          .map((name) => ({
            name,
            mbid: id === MUSICBRAINZ_PROVIDER_ID ? "mb-1" : null,
            sources: [{ providerId: id, externalId: `${id}:${name}` }],
          })),
      );
    },
    getArtistCatalog: (artist) => {
      counter.calls += 1;
      return Promise.resolve(
        (data.albums ?? []).map((title) => ({
          title,
          artistName: artist.name,
          primaryType: "album",
          explicit: true,
          sources: [{ providerId: id, externalId: `${id}:${title}` }],
        })),
      );
    },
  };
}

test("catalog fallback for the known-bad artists, cached in fork.db for a warm load", async () => {
  const [sticky, crime] = FORK_TEST_CASES;
  assert.equal(sticky?.failureMode, "emptyCatalog");
  assert.equal(crime?.failureMode, "missingArtist");
  const counter = { calls: 0 };
  const registry = new ProviderRegistry(() => null);
  registry.register(
    fakeProvider(MUSICBRAINZ_PROVIDER_ID, 0, { artists: ["Sticky Fingerz"], albums: [] }, counter),
  );
  registry.register(
    fakeProvider(
      "deezer",
      20,
      { artists: ["Sticky Fingerz", "Crime Affiliates"], albums: ["Tape"] },
      counter,
    ),
  );
  const cacheDb = fixtureForkDb();

  const empty = await resolveArtistCatalog(registry, "Sticky Fingerz", { cacheDb });
  assert.equal(empty.fallback, "emptyCatalog");
  assert.equal(empty.artist?.mbid, "mb-1", "MusicBrainz identity wins");
  assert.deepEqual(empty.usedProviders, [MUSICBRAINZ_PROVIDER_ID, "deezer"]);

  const missing = await resolveArtistCatalog(registry, "Crime Affiliates", { cacheDb });
  assert.equal(missing.fallback, "missingArtist");
  assert.deepEqual(
    missing.albums.map((album) => album.title),
    ["Tape"],
  );

  const before = counter.calls;
  const warm = await resolveArtistCatalog(registry, "Crime Affiliates", { cacheDb });
  assert.equal(counter.calls, before, "warm load makes zero provider calls");
  assert.equal(warm.cached, true);
  assert.deepEqual(
    warm.albums.map((album) => [album.title, album.explicit]),
    [["Tape", true]],
  );
  await resolveArtistCatalog(registry, "Crime Affiliates", { cacheDb, refresh: true });
  assert.ok(counter.calls > before);

  const albumId = albumForkId(artistForkId("Crime Affiliates"), {
    title: "Tape",
    primaryType: "album",
  });
  saveAlbumTracks(cacheDb, albumId, [
    {
      title: "Intro",
      artistName: "Crime Affiliates",
      trackNumber: 1,
      explicit: false,
      cleanEdit: true,
      sources: [{ providerId: "deezer", externalId: "9" }],
    },
  ]);
  const [cachedTrack] = loadAlbumTracks(cacheDb, albumId);
  assert.equal(cachedTrack?.title, "Intro");
  assert.equal(cachedTrack?.explicit, false);
  assert.equal(
    cacheDb.prepare<[], { explicit: number }>("SELECT explicit FROM fork_tracks").get()?.explicit,
    2,
  );
});
