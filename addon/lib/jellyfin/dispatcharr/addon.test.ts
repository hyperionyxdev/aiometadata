// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
//
// Runs the Live TV code (`livetv/*`) over Dispatcharr as a live addon (`addon.ts`), against a fake
// Dispatcharr with invented channels and guide: the lineup, its groups, a day of the guide with
// Dispatcharr's own marks, and the items clients are sent. How to run it: docs/live-tv-dispatcharr.md.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import type { AddonDeps } from '../addonReader';
import { DispatcharrLive } from './index';
import type { DispatcharrSettings } from './settings';
import { DIRECT_BASE, catalogQuery, withDispatcharr } from './addon';
import { liveTvFor, liveTvReady, liveTvRecall, type GateDeps } from '../livetv/gate';
import { listChannels, listGroup } from '../livetv/lineup';
import { programmesFor } from '../livetv/guide';
import { channelItem, liveTvView, programItem, type ItemDeps } from '../livetv/items';

const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const today = iso(now).slice(0, 10);

let fake: http.Server;
let url = '';
let realAsked: string[] = [];
// While on, the fake Dispatcharr answers nothing, as one that's slow to come up.
let hanging = false;
// While on, the fake Dispatcharr refuses every read, as one whose login no longer works.
let refusing = false;

const channels = [
  { id: 7, uuid: 'uuid-7', name: 'News One', channel_number: 2, channel_group_id: 1, logo_id: 9, epg_data_id: 3, hidden_from_output: false },
  { id: 8, uuid: 'uuid-8', name: 'Match TV', channel_number: 1, channel_group_id: 2, hidden_from_output: false },
  { id: 10, uuid: 'uuid-10', name: 'Film Loop', channel_number: 4, channel_group_id: 3, hidden_from_output: false },
];

const routes: Record<string, () => [number, any]> = {
  'GET /api/channels/channels/': () => [200, channels],
  'GET /api/channels/groups/': () => [200, [{ id: 1, name: 'News' }, { id: 2, name: 'Sport' }, { id: 3, name: '24/7 Films' }]],
  'GET /api/m3u/accounts/': () => [200, [{ id: 1, name: 'Provider A', is_active: true }]],
  'GET /api/epg/epgdata/': () => [200, [{ id: 3, tvg_id: 'news.example', name: 'News' }]],
  'GET /api/epg/grid/': () => [200, { data: [
    { id: 1, tvg_id: 'news.example', title: 'Headlines', sub_title: 'Evening edition', description: "The day's news", start_time: iso(now - 600000), end_time: iso(now + 600000), season: null, episode: null, is_new: true, is_live: true, is_premiere: false, is_finale: false },
    { id: 2, tvg_id: 'news.example', title: 'Weather', sub_title: 'News', start_time: iso(now + 600000), end_time: iso(now + 1200000), season: 4, episode: 2, is_new: false, is_live: false, is_premiere: true, is_finale: true },
    { id: `dummy-standard-8-${today}`, tvg_id: 'uuid-8', title: 'Match TV', sub_title: '24/7 Channel', start_time: iso(now - 3600000), end_time: iso(now + 3 * 3600000), custom_properties: null, is_new: false, is_live: false, is_premiere: false, is_finale: false },
  ] }],
};

before(async () => {
  fake = http.createServer((req, res) => {
    if (hanging) return;
    if (refusing) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    const path = new URL(req.url ?? '/', 'http://fake').pathname;
    const handler = routes[`${req.method} ${path}`];
    const signedIn = req.headers['x-api-key'] === 'KEY';
    const [status, body] = !handler ? [404, {}] : !signedIn ? [401, {}] : handler();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});

after(() => {
  fake.close();
});

const settings = (): DispatcharrSettings => ({
  url, streamUrl: 'https://tv.example', apiKey: 'KEY', users: [], groups: [], name: 'Dispatcharr',
  autoSource: true, switchStreams: false, timeoutMs: 5000, cacheMs: 300000,
});

// A stream addon that is never Dispatcharr: what reaches it is noted.
const realAddon: AddonDeps = {
  manifest: async (base) => (realAsked.push(`manifest ${base}`), null),
  peek: () => undefined,
  recall: async () => undefined,
  fetchJson: async (base, path) => (realAsked.push(`${base}${path}`), null),
  now: () => Date.now(),
};

function setUp() {
  realAsked = [];
  const direct = new DispatcharrLive(settings());
  const addon = withDispatcharr(realAddon, () => direct);
  const gate: GateDeps = {
    enabled: () => true,
    capped: () => false,
    baseFor: (config: any) => (config?.direct ? DIRECT_BASE : config?.jellyfinStreamUrl ?? null),
    addon,
  };
  return { direct, addon, gate };
}

const itemDeps: ItemDeps = {
  encodeId: (d: any) => `id:${JSON.stringify(d)}`,
  encodeProgramId: (ref: any) => `prog:${ref.i}:${ref.at}`,
  rememberImages: () => undefined,
  imageTag: (image: string) => `tag:${image}`,
  placeholderMediaSource: (id: string, name: string) => ({ Id: id, Name: name }),
  collectionFolder: (id: string, serverId: string, name: string, collectionType: string | null) => ({ Id: id, ServerId: serverId, Name: name, CollectionType: collectionType }),
  emptyUserData: {},
};

test('a catalog path is read back into its parts', () => {
  assert.deepEqual(catalogQuery('/catalog/tv/dispatcharr.json'), { type: 'tv', id: 'dispatcharr', extra: {} });
  assert.deepEqual(catalogQuery('/catalog/tv/dispatcharr/genre=24%2F7%20Films&date=2026-11-25.json'), {
    type: 'tv', id: 'dispatcharr', extra: { genre: '24/7 Films', date: '2026-11-25' },
  });
  assert.equal(catalogQuery('/meta/tv/x.json'), null);
});

test('Live TV for a configuration on Dispatcharr has its catalog and groups, and asks no stream addon', async () => {
  const { gate } = setUp();
  await liveTvRecall(gate, { direct: true });
  const live = await liveTvReady(gate, { direct: true });
  assert.ok(live);
  assert.equal(live!.base, DIRECT_BASE);
  assert.equal(live!.catalogs.length, 1);
  const [catalog] = live!.catalogs;
  assert.equal(catalog.guide, true);
  assert.equal(catalog.ids, true);
  assert.deepEqual(catalog.groups, ['Sport', 'News', '24/7 Films']);
  // Nothing went to a stream addon.
  assert.deepEqual(realAsked, []);
  // Held from then on, without asking again.
  assert.ok(liveTvFor(gate, { direct: true }));
});

test('channels list in number order, each with its group, and a group with a slash lists its own', async () => {
  const { gate } = setUp();
  const live = (await liveTvReady(gate, { direct: true }))!;
  const all = await listChannels(gate.addon, live.base, live.catalogs, { startIndex: 0, limit: 50 });
  assert.deepEqual(all.channels.map((c) => c.meta.name), ['Match TV', 'News One', 'Film Loop']);
  assert.deepEqual(all.channels.map((c) => c.number), ['1', '2', '4']);
  const item = channelItem(itemDeps, 'server', all.channels[1], { favourite: false });
  assert.deepEqual(item.Genres, ['News']);
  assert.equal(item.ChannelNumber, '2');
  assert.equal(item.ImageTags.Primary, 'tag:https://tv.example/api/channels/logos/9/cache/');
  const films = await listGroup(gate.addon, live.base, live.catalogs, '24/7 Films', { startIndex: 0, limit: 50 });
  assert.deepEqual(films.channels.map((c) => c.meta.name), ['Film Loop']);
});

test("a day of the guide carries Dispatcharr's own marks through to the items clients get", async () => {
  const { gate } = setUp();
  const live = (await liveTvReady(gate, { direct: true }))!;
  const all = await listChannels(gate.addon, live.base, live.catalogs, { startIndex: 0, limit: 50 });
  const refs = all.channels.map((c) => ({ type: c.meta.type, id: c.meta.id }));
  const guide = await programmesFor(gate.addon, live.base, live.catalogs, refs, now - 3600000, now + 3600000);
  const news = guide.get('tv|dispatcharr:7') ?? [];
  assert.deepEqual(news.map((p) => p.title), ['Headlines', 'Weather']);
  const newsChannel = all.channels.find((c) => c.meta.id === 'dispatcharr:7')!;
  const headlines = programItem(itemDeps, 'server', newsChannel, news[0]);
  assert.equal(headlines.EpisodeTitle, 'Evening edition');
  assert.equal(headlines.IsLive, true);
  assert.equal(headlines.IsNew, true);
  const weather = programItem(itemDeps, 'server', newsChannel, news[1]);
  // A subtitle that only names the channel's group isn't shown.
  assert.equal(weather.EpisodeTitle, undefined);
  assert.equal(weather.IsPremiere, true);
  assert.deepEqual(weather.aiostreams, { finale: true });
  assert.equal(weather.ParentIndexNumber, 4);
  // Dispatcharr's own placeholder for a channel without a guide is marked as one.
  const match = guide.get('tv|dispatcharr:8') ?? [];
  assert.equal(match.length, 1);
  const matchItem = programItem(itemDeps, 'server', all.channels[0], match[0]);
  assert.deepEqual(matchItem.aiostreams, { placeholder: true });
  assert.equal(matchItem.EpisodeTitle, undefined);
});

test('the Live TV view says it has groups and a guide', () => {
  const view = liveTvView(itemDeps, 'server', { guide: true, groups: true });
  assert.deepEqual(view.aiostreams, { guide: true, groups: true });
  assert.deepEqual(liveTvView(itemDeps, 'server').aiostreams, { guide: false, groups: false });
});

test('a configuration on a stream addon still reads the stream addon', async () => {
  const { gate } = setUp();
  await liveTvReady(gate, { jellyfinStreamUrl: 'https://addon.example/abc' });
  assert.deepEqual(realAsked, ['manifest https://addon.example/abc']);
});

test("the Live TV view's source mark tells Dispatcharr from the stream addon, without the addon's address", async () => {
  const { sourceMark } = await import('../livetv/handlers');
  const catalog = (id: string) => ({ type: 'tv', id, name: id, guide: true, skip: true, search: true, ids: true, groups: [] });
  const direct = sourceMark({ base: DIRECT_BASE, catalogs: [catalog('dispatcharr')] });
  const addonBase = 'https://addon.example/secret-config/manifest.json';
  const viaAddon = sourceMark({ base: addonBase, catalogs: [catalog('abc.xtream')] });
  assert.match(direct, /^[0-9a-f]{12}$/);
  assert.notEqual(direct, viaAddon);
  assert.equal(viaAddon, sourceMark({ base: addonBase, catalogs: [catalog('abc.xtream')] }));
  assert.ok(!viaAddon.includes('secret'));
});

// A person's picked groups, on a server where Live TV comes from Dispatcharr: the gate as the server
// wires it, telling a pick from Dispatcharr from one from a stream addon by the base it names.
function pickGate() {
  const { addon } = setUp();
  const gate: GateDeps = {
    enabled: () => true,
    capped: (config: any) => config?.rated === true,
    baseFor: () => DIRECT_BASE,
    pickBase: (picked: string) => (picked.trim() === DIRECT_BASE ? DIRECT_BASE : picked.trim()),
    addon,
  };
  return gate;
}
const pickOf = (addon: string, groups: string[], only?: { on: boolean; rated: boolean }) => ({ addon, groups, ...(only ? { only } : {}) });
const groupsOf = (live: any) => live?.catalogs.flatMap((c: any) => c.groups) ?? null;

test('a person with a content rating and no groups picked gets no Live TV from Dispatcharr', async () => {
  const gate = pickGate();
  assert.equal(await liveTvReady(gate, { rated: true }), null);
});

test('a person with a content rating gets just the Dispatcharr groups picked for them', async () => {
  const gate = pickGate();
  const live = await liveTvReady(gate, { rated: true, jellyfinLiveTv: pickOf(DIRECT_BASE, ['News']) });
  assert.deepEqual(groupsOf(live), ['News']);
  // Held to them in search and the groups menu too, with the rating.
  assert.deepEqual(live!.reach.flatMap((c) => c.groups), ['News']);
  assert.equal(live!.held, true);
  const channels = await listChannels(gate.addon, live!.base, live!.catalogs, { startIndex: 0, limit: 50 });
  assert.deepEqual(channels.channels.map((c) => c.meta.name), ['News One']);
});

test('every group but those left out: a new group comes in by itself, and the ones left out stay out', async () => {
  const gate = pickGate();
  const except = (groups: string[]) => ({ addon: DIRECT_BASE, groups, except: true });
  // With a rating: every group but News, held to them.
  const kid = await liveTvReady(gate, { rated: true, jellyfinLiveTv: except(['News']) });
  assert.deepEqual(groupsOf(kid), ['Sport', '24/7 Films']);
  assert.deepEqual(kid!.reach.flatMap((c) => c.groups), ['Sport', '24/7 Films']);
  assert.equal(kid!.held, true);
  // None left out: every group, still held to them (a source's groups as it lists them).
  const all = await liveTvReady(gate, { rated: true, jellyfinLiveTv: except([]) });
  assert.deepEqual(groupsOf(all), ['Sport', 'News', '24/7 Films']);
  assert.equal(all!.held, true);
  // Only a group no longer offered left out: the same, and held.
  assert.equal((await liveTvReady(gate, { rated: true, jellyfinLiveTv: except(['Gone']) }))!.held, true);
  // Every group left out: none, so no Live TV with the rating.
  assert.equal(await liveTvReady(gate, { rated: true, jellyfinLiveTv: except(['News', 'Sport', '24/7 Films']) }), null);

  // A group the source adds later (as a sports tool makes one a day) is in at once; one left out isn't.
  const manifestWith = (groups: string[]) => ({
    id: 'x', version: '1', name: 'x', resources: [], types: ['tv'],
    catalogs: [{ type: 'tv', id: 'live', name: 'Live', extra: [{ name: 'genre', options: groups }] }],
  });
  let shown = manifestWith(['News', 'Sport']);
  const addon: any = { ...gate.addon, peek: () => shown, manifest: async () => shown, recall: async () => undefined };
  const fresh: GateDeps = { ...gate, addon };
  assert.deepEqual(groupsOf(await liveTvReady(fresh, { rated: true, jellyfinLiveTv: except(['News']) })), ['Sport']);
  shown = manifestWith(['News', 'Sport', 'NFL Sunday']);
  assert.deepEqual(groupsOf(await liveTvReady(fresh, { rated: true, jellyfinLiveTv: except(['News']) })), ['Sport', 'NFL Sunday']);
  // Groups picked as before (not "every but") don't take in a new one.
  assert.deepEqual(groupsOf(await liveTvReady(fresh, { rated: true, jellyfinLiveTv: pickOf(DIRECT_BASE, ['Sport']) })), ['Sport']);
  // A group left out renamed: the new name comes in, and the rest stay held, never every channel.
  shown = manifestWith(['News 24', 'Sport']);
  const renamed = await liveTvReady(fresh, { rated: true, jellyfinLiveTv: except(['News']) });
  assert.deepEqual(groupsOf(renamed), ['News 24', 'Sport']);
  assert.equal(renamed!.held, true);
  // The source listing no groups just now (its channels not read yet): no Live TV, never every channel.
  shown = manifestWith([]);
  assert.equal(await liveTvReady(fresh, { rated: true, jellyfinLiveTv: except(['News']) }), null);
  assert.equal(await liveTvReady(fresh, { rated: true, jellyfinLiveTv: except([]) }), null);
});

test('a pick of every group but none is kept as a pick; an empty ordinary one is none', async () => {
  const { liveTvPickOf } = await import('../livetv/pick');
  assert.deepEqual(liveTvPickOf({ addon: DIRECT_BASE, groups: [], except: true }), { addon: DIRECT_BASE, groups: [], except: true });
  assert.equal(liveTvPickOf({ addon: DIRECT_BASE, groups: [] }), undefined);
  assert.deepEqual(liveTvPickOf({ addon: DIRECT_BASE, groups: ['News'], except: 'yes' }), { addon: DIRECT_BASE, groups: ['News'] });
  // Groups left out are never cut short (one dropped would come in): past 1,000, all are kept,
  // and far too many is no pick at all.
  const many = Array.from({ length: 1500 }, (_, i) => `G${i}`);
  assert.equal(liveTvPickOf({ addon: DIRECT_BASE, groups: many, except: true })!.groups.length, 1500);
  assert.equal(liveTvPickOf({ addon: DIRECT_BASE, groups: many })!.groups.length, 1000);
  assert.equal(liveTvPickOf({ addon: DIRECT_BASE, groups: Array.from({ length: 20001 }, (_, i) => `G${i}`), except: true }), undefined);
});

test("groups picked from a stream addon don't hold a person on Dispatcharr", async () => {
  const gate = pickGate();
  // With a rating: none counts, so no Live TV, as with none picked.
  assert.equal(await liveTvReady(gate, { rated: true, jellyfinLiveTv: pickOf('https://addon.example/abc', ['News']) }), null);
  // Without, picked only to show: every Dispatcharr group, as with none picked.
  const open = await liveTvReady(gate, { jellyfinLiveTv: pickOf('https://addon.example/abc', ['News'], { on: false, rated: false }) });
  assert.deepEqual(groupsOf(open), ['Sport', 'News', '24/7 Films']);
  assert.ok(!open!.held);
  // Without, picked as the only ones: none, until they're picked again, rather than every channel.
  assert.equal(await liveTvReady(gate, { jellyfinLiveTv: pickOf('https://addon.example/abc', ['News'], { on: true, rated: false }) }), null);
  // A choice made under a rating that has since gone doesn't hold.
  const lifted = await liveTvReady(gate, { jellyfinLiveTv: pickOf('https://addon.example/abc', ['News'], { on: true, rated: true }) });
  assert.deepEqual(groupsOf(lifted), ['Sport', 'News', '24/7 Films']);
});

test('a person without a rating keeps every Dispatcharr group, or only those picked when asked', async () => {
  const gate = pickGate();
  const all = await liveTvReady(gate, {});
  assert.deepEqual(groupsOf(all), ['Sport', 'News', '24/7 Films']);
  assert.ok(!all!.held);
  // Picked, but not as the only ones: lists show them, and every channel can still be reached.
  const shown = await liveTvReady(gate, { jellyfinLiveTv: pickOf(DIRECT_BASE, ['Sport'], { on: false, rated: false }) });
  assert.deepEqual(groupsOf(shown), ['Sport']);
  assert.ok(!shown!.held);
  const only = await liveTvReady(gate, { jellyfinLiveTv: pickOf(DIRECT_BASE, ['Sport'], { on: true, rated: false }) });
  assert.deepEqual(groupsOf(only), ['Sport']);
  assert.deepEqual(only!.reach.flatMap((c) => c.groups), ['Sport']);
  assert.equal(only!.held, true);
});

test("a programme still on, on a Dispatcharr catch-up channel, plays live; one that's ended plays from catch-up", async () => {
  const { channelMeta } = await import('./lineup');
  const { channelMetaOf } = await import('../livetv/lineup');
  const { caughtUp } = await import('../livetv/guide');
  const archived = { id: 7, uuid: 'uuid-7', metaId: 'dispatcharr:7', number: 2, name: 'News One', group: 'News', logoId: null, epgDataId: null, catchupDays: 3 };
  const meta = channelMetaOf(channelMeta(settings(), archived), { type: 'tv' })!;
  assert.equal(meta.catchupDays, 3);
  assert.equal(meta.catchupEndedOnly, true);
  const hour = 3600000;
  // Started an hour ago and still on: live, not a recording of a length.
  assert.equal(caughtUp(meta, now - hour, now, now + hour), false);
  // Ended: from catch-up.
  assert.equal(caughtUp(meta, now - 2 * hour, now, now - hour), true);
  // Asked without its end (whether a time can be in the archive at all): within the days kept.
  assert.equal(caughtUp(meta, now - hour, now), true);
  // A stream addon's channel without the mark still plays one on now from its start.
  const addonMeta = channelMetaOf({ id: 'tv:1', name: 'Addon', behaviorHints: { catchupDays: 3 } }, { type: 'tv' })!;
  assert.equal(addonMeta.catchupEndedOnly, undefined);
  assert.equal(caughtUp(addonMeta, now - hour, now, now + hour), true);
  // Its links carry the XC login, which reaches every channel: a profile held to some groups gets
  // no catch-up, and an ended programme plays the channel live. A stream addon's catch-up is its own.
  assert.equal(meta.catchupCarriesLogin, true);
  assert.equal(caughtUp(meta, now - 2 * hour, now, now - hour, true), false);
  assert.equal(caughtUp(addonMeta, now - 2 * hour, now, now - hour, true), true);
  assert.equal(addonMeta.catchupCarriesLogin, undefined);
  // A channel without catch-up never gets the mark.
  assert.equal(channelMetaOf(channelMeta(settings(), { ...archived, catchupDays: 0 }), { type: 'tv' })!.catchupEndedOnly, undefined);
});

test("a favourite Dispatcharr doesn't list is gone, not a nameless channel", async () => {
  const { addon, gate } = setUp();
  const live = (await liveTvReady(gate, { direct: true }))!;
  assert.equal((await addon.fetchJson(DIRECT_BASE, '/meta/tv/dispatcharr%3A7.json')).meta.name, 'News One');
  assert.deepEqual(await addon.fetchJson(DIRECT_BASE, '/meta/tv/dispatcharr%3A999.json'), { meta: null });
  assert.deepEqual(await addon.fetchJson(DIRECT_BASE, '/meta/tv/abc.xtream%3A5.json'), { meta: null });
  const { placementsFor, GONE } = await import('../livetv/lineup');
  const found = await placementsFor(gate.addon, live.base, live.reach, [{ type: 'tv', id: 'dispatcharr:8' }, { type: 'tv', id: 'abc.xtream:5' }]);
  assert.equal((found[0] as any)?.meta?.name, 'Match TV');
  assert.equal(found[1], GONE);
});

test("a change in Dispatcharr's channels shows at once, not when Live TV's own copy runs out", async () => {
  realAsked = [];
  const direct = new DispatcharrLive({ ...settings(), cacheMs: 0 });
  const addon = withDispatcharr(realAddon, () => direct);
  const gate: GateDeps = { enabled: () => true, capped: () => false, baseFor: () => DIRECT_BASE, addon };
  const live = (await liveTvReady(gate, {}))!;
  const before = await listChannels(addon, live.base, live.catalogs, { startIndex: 0, limit: 50 });
  assert.deepEqual(before.channels.map((c) => c.meta.name), ['Match TV', 'News One', 'Film Loop']);
  channels.push({ id: 11, uuid: 'uuid-11', name: 'New Channel', channel_number: 3, channel_group_id: 1, hidden_from_output: false } as any);
  try {
    // Dispatcharr's copy past its time is read again behind the one it has; the next look finds the change.
    await addon.fetchJson(DIRECT_BASE, '/catalog/tv/dispatcharr.json');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await addon.fetchJson(DIRECT_BASE, '/catalog/tv/dispatcharr.json');
    const after = await listChannels(addon, live.base, live.catalogs, { startIndex: 0, limit: 50 });
    assert.deepEqual(after.channels.map((c) => c.meta.name), ['Match TV', 'News One', 'New Channel', 'Film Loop']);
  } finally {
    channels.pop();
  }
});

test("a read keeps to the time Live TV gives it, and a pause's deadline isn't one", async () => {
  // A Dispatcharr that never answers.
  const silent = http.createServer(() => undefined);
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  try {
    const slow = new DispatcharrLive({ ...settings(), url: `http://127.0.0.1:${(silent.address() as AddressInfo).port}` });
    const addon = withDispatcharr(realAddon, () => slow);
    const began = Date.now();
    assert.equal(await addon.fetchJson(DIRECT_BASE, '/catalog/tv/dispatcharr.json', 200), null);
    assert.ok(Date.now() - began < 2000);
    // Waited for once after a start, not on every view while Dispatcharr can't be read.
    const first = Date.now();
    await addon.recall(DIRECT_BASE);
    assert.ok(Date.now() - first >= 2500);
    const again = Date.now();
    await addon.recall(DIRECT_BASE);
    assert.ok(Date.now() - again < 500);
  } finally {
    silent.closeAllConnections?.();
    silent.close();
  }
  // `until` bounds only a stream addon's pause: a read past it still answers.
  const { addon } = setUp();
  assert.ok((await addon.fetchJson(DIRECT_BASE, '/catalog/tv/dispatcharr.json', undefined, addon.now() - 1))?.metas.length);
});

test('the first Live TV view after a start has the groups', async () => {
  const { addon } = setUp();
  assert.deepEqual(addon.peek(DIRECT_BASE)?.catalogs[0].extra?.find((e: any) => e.name === 'genre')?.options, []);
  await addon.recall(DIRECT_BASE);
  assert.deepEqual(addon.peek(DIRECT_BASE)?.catalogs[0].extra?.find((e: any) => e.name === 'genre')?.options, ['Sport', 'News', '24/7 Films']);
});

test("the source mark follows Dispatcharr's settings, and a stream addon's is as before", async () => {
  const { sourceMark } = await import('../livetv/handlers');
  const markOf = async (groups: string[]) => {
    const direct = new DispatcharrLive({ ...settings(), groups });
    const addon = withDispatcharr(realAddon, () => direct);
    const live = (await liveTvReady({ enabled: () => true, capped: () => false, baseFor: () => DIRECT_BASE, addon }, {}))!;
    return sourceMark(live);
  };
  assert.notEqual(await markOf([]), await markOf(['News']));
  assert.equal(await markOf(['News']), await markOf(['News']));
  const catalog = { type: 'tv', id: 'abc.xtream', name: 'x', guide: true, skip: true, search: true, ids: true, groups: [] };
  const base = 'https://addon.example/abc';
  assert.equal(sourceMark({ base, catalogs: [catalog], manifest: { version: '1.2.3' } }), sourceMark({ base, catalogs: [catalog] }));
});

test("the settings mark clients see names what's listed, never a key or password", async () => {
  const { settingsMark } = await import('./addon');
  const mark = (over: Partial<DispatcharrSettings>) => settingsMark(new DispatcharrLive({ ...settings(), ...over }));
  assert.equal(mark({ apiKey: 'one' }), mark({ apiKey: 'two' }));
  assert.equal(mark({ xc: { username: 'u', password: 'p1' } }), mark({ xc: { username: 'u', password: 'p2' } }));
  assert.notEqual(mark({ xc: { username: 'u', password: 'p' } }), mark({ xc: { username: 'v', password: 'p' } }));
  assert.notEqual(mark({ groups: [] }), mark({ groups: ['News'] }));
});

test("a games list is kept for the groups a person is held to, and names no addon's address", async () => {
  const { guideKeyOf } = await import('../sports/live');
  const catalog = { type: 'tv', id: 'dispatcharr', name: 'D', guide: true, skip: false, search: true, ids: true, groups: ['News', 'Sport'] };
  const all = guideKeyOf({ base: DIRECT_BASE, catalogs: [catalog] });
  const news = guideKeyOf({ base: DIRECT_BASE, catalogs: [{ ...catalog, groups: ['News'], genre: 'News' }] });
  const sport = guideKeyOf({ base: DIRECT_BASE, catalogs: [{ ...catalog, groups: ['Sport'], genre: 'Sport' }] });
  assert.notEqual(all, news);
  assert.notEqual(news, sport);
  const viaAddon = guideKeyOf({ base: 'https://addon.example/secret-login', catalogs: [{ ...catalog, id: 'abc.xtream' }] });
  assert.ok(!viaAddon.includes('secret') && !viaAddon.includes('addon.example'));
});

test('letting go of a base finds every key held for it', async () => {
  const { ofBase } = await import('../livetv/lineup');
  const { hash } = await import('../addonReader');
  const scope = hash(DIRECT_BASE);
  for (const key of [scope, `${scope}|tv|dispatcharr`, `ids|${scope}|tv|x`, `search|${scope}|tv|dispatcharr`, `tv|dispatcharr|${scope}|7`, `ids|tv|dispatcharr|${scope}|7`]) {
    assert.ok(ofBase(key, DIRECT_BASE), key);
  }
  assert.ok(!ofBase(`${hash('https://addon.example/abc')}|tv|x`, DIRECT_BASE));
});

test("after a restart, Live TV starts on Dispatcharr's lineup kept from before, with a person's picked groups", async () => {
  const { keepLineupsIn } = await import('./index');
  const kept = new Map<string, string>();
  keepLineupsIn({ get: async (key) => kept.get(key) ?? null, set: async (key, value) => kept.set(key, value) });
  try {
    // Read once, and kept.
    await new DispatcharrLive(settings()).lineup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(kept.size, 1);
    const [[key, text]] = [...kept];
    assert.match(key, /^jellyfin:dispatcharr:lineup:[0-9a-f]{24}$/);
    assert.ok(!text.includes('KEY'));
    // Started again while Dispatcharr doesn't answer yet.
    hanging = true;
    const direct = new DispatcharrLive(settings());
    const addon = withDispatcharr(realAddon, () => direct);
    const began = Date.now();
    await addon.recall(DIRECT_BASE);
    assert.ok(Date.now() - began < 1500);
    assert.deepEqual(addon.peek(DIRECT_BASE)?.catalogs[0].extra?.find((e: any) => e.name === 'genre')?.options, ['Sport', 'News', '24/7 Films']);
    const gate: GateDeps = {
      enabled: () => true,
      capped: (config: any) => config?.rated === true,
      baseFor: () => DIRECT_BASE,
      pickBase: (picked: string) => picked,
      addon,
    };
    const child = liveTvFor(gate, { rated: true, jellyfinLiveTv: { addon: DIRECT_BASE, groups: ['News'] } });
    assert.ok(child);
    const listed = await listChannels(addon, child!.base, child!.catalogs, { startIndex: 0, limit: 50 });
    assert.deepEqual(listed.channels.map((c) => c.meta.name), ['News One']);
    // Other settings are another lineup: none kept for them.
    const other = new DispatcharrLive({ ...settings(), groups: ['Sport'] });
    await other.restore();
    assert.equal(other.known(), null);
  } finally {
    hanging = false;
    fake.closeAllConnections?.();
    keepLineupsIn(null);
  }
});

test("the kept lineup is the login's own, never an empty read, kept again daily, and let go if never confirmed", async (t) => {
  const { keepLineupsIn } = await import('./index');
  const kept = new Map<string, string>();
  let sets = 0;
  keepLineupsIn({ get: async (key) => kept.get(key) ?? null, set: async (key, value) => (sets++, kept.set(key, value)) });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    const first = new DispatcharrLive(settings());
    await first.lineup();
    await settle();
    assert.equal(sets, 1);
    // Another login is another lineup: nothing kept for it.
    const otherLogin = new DispatcharrLive({ ...settings(), apiKey: 'OTHER' });
    await otherLogin.restore();
    assert.equal(otherLogin.known(), null);
    // The key names no key or password.
    assert.ok([...kept.keys()].every((key) => !key.includes('KEY') && !key.includes('OTHER')));

    // Unchanged reads aren't kept again, until a day has passed.
    const realNow = Date.now;
    let shift = 0;
    t.mock.method(Date, 'now', () => realNow() + shift);
    shift = 10 * 60 * 1000;
    await first.lineup();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await first.lineup();
    await settle();
    assert.equal(sets, 1);
    shift = 25 * 60 * 60 * 1000;
    await first.lineup();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await first.lineup();
    await settle();
    assert.equal(sets, 2);

    // An empty read never takes the place of the copy.
    const saved = channels.splice(0, channels.length);
    try {
      const empty = new DispatcharrLive({ ...settings(), cacheMs: 0 });
      await empty.restore();
      await empty.lineup();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await empty.lineup();
      await settle();
      assert.equal(sets, 2);
    } finally {
      channels.push(...saved);
    }

    // Started on the copy while Dispatcharr refuses: used for an hour, then let go.
    // (Later than the copy was kept, as a start always is.)
    refusing = true;
    shift = 26 * 60 * 60 * 1000;
    const restored = new DispatcharrLive({ ...settings(), cacheMs: 0 });
    assert.equal((await restored.lineup()).channels.length, 3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Still refused within the hour: the copy is used.
    assert.equal((await restored.lineup()).channels.length, 3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    shift = 28 * 60 * 60 * 1000;
    await restored.lineup().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(restored.known(), null);
    // The next ask is told Dispatcharr can't be read.
    await assert.rejects(restored.lineup());
  } finally {
    refusing = false;
    keepLineupsIn(null);
  }
});
