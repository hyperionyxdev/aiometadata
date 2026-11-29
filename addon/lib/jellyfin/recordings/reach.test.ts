// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
//
// A profile held to some Live TV groups sees, sets and plays recordings of the channels in them
// alone, and a profile's viewing hours hold for recordings as for everything else it plays.
// Against an invented recorder, through the routes clients call.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { registerRecordings, seriesTimerIdOf, timerIdOf, type RecordingRouteDeps } from './jellyfin';
import { RecordingOwners, useRecordingOwners } from './owners';
import type { ChannelRef, MediaAnswer, ProgrammeInfo, RecordAsk, Recorder, RecordingEntry, SeriesAsk, SeriesEntry } from './types';

const HOUSEHOLD = '11111111-1111-4111-8111-111111111111';
const MAIN = HOUSEHOLD;
const KID = `${HOUSEHOLD}/kid`;
const CARTOONS: ChannelRef = { type: 'tv', id: 'cartoons', name: 'Cartoons' };
const NEWS: ChannelRef = { type: 'tv', id: 'news', name: 'News' };
const SOON = Date.now() + 3_600_000;
const programme = (title: string): ProgrammeInfo => ({ title, start: SOON, end: SOON + 1_800_000 });

class FakeRecorder implements Recorder {
  readonly kind = 'local' as const;
  entries = new Map<number, RecordingEntry>();
  rules = new Map<number, SeriesEntry>();
  opened: number[] = [];
  seriesAsks: SeriesAsk[] = [];
  private next = 1;

  canRecord(): boolean { return true; }
  async padding() { return { pre: 0, post: 0 }; }
  async list() { return [...this.entries.values()]; }
  async get(id: number) { return this.entries.get(id) ?? null; }
  async record(ask: RecordAsk): Promise<RecordingEntry> {
    const entry: RecordingEntry = { id: this.next++, channel: ask.channel, programme: ask.programme, start: SOON, end: SOON + 1_800_000, state: 'scheduled', playable: false };
    this.entries.set(entry.id, entry);
    return entry;
  }
  async cancel(id: number) { this.entries.delete(id); }
  async remove(id: number) { this.entries.delete(id); }
  async series() { return [...this.rules.values()]; }
  async addSeries(ask: SeriesAsk): Promise<SeriesEntry> {
    this.seriesAsks.push(ask);
    const rule: SeriesEntry = { id: this.next++, title: ask.programme.title, channel: ask.channel, anyChannel: ask.anyChannel, newOnly: ask.newOnly };
    this.rules.set(rule.id, rule);
    return rule;
  }
  async removeSeries(id: number) { this.rules.delete(id); }
  async open(id: number): Promise<MediaAnswer | null> {
    this.opened.push(id);
    return { status: 200, headers: {}, body: null } as any;
  }
  async close() {}

  /** A finished recording, as one set by anyone. */
  recorded(channel: ChannelRef, title: string): RecordingEntry {
    const entry: RecordingEntry = { id: this.next++, channel, programme: programme(title), start: SOON - 86_400_000, end: SOON - 84_600_000, state: 'completed', playable: true };
    this.entries.set(entry.id, entry);
    return entry;
  }
}

class FakeRouter {
  private routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: any }> = [];
  use() {}
  get(paths: any, handler: any) { this.add('GET', paths, handler); }
  post(paths: any, handler: any) { this.add('POST', paths, handler); }
  delete(paths: any, handler: any) { this.add('DELETE', paths, handler); }
  private add(method: string, paths: string | string[], handler: any) {
    for (const route of Array.isArray(paths) ? paths : [paths]) {
      const keys: string[] = [];
      const pattern = new RegExp(`^${route.replace(/\./g, '\\.').replace(/:([a-zA-Z]+)/g, (_m, key) => { keys.push(key); return '([^/]+)'; })}$`);
      this.routes.push({ method, pattern, keys, handler });
    }
  }

  async call(method: string, url: string, who: string, body: any = {}) {
    for (const route of this.routes) {
      const match = route.method === method ? route.pattern.exec(url) : null;
      if (!match) continue;
      const [userUUID, profileId] = who.split('/');
      const params: Record<string, string> = { userUUID };
      route.keys.forEach((key, index) => { params[key] = match[index + 1]; });
      const req = { method, path: url, baseUrl: '', params, query: {}, body, headers: {}, jellyfin: { userUUID, profileId: profileId || null } };
      const res: any = { statusCode: 200, body: undefined, ended: false };
      res.status = (code: number) => { res.statusCode = code; return res; };
      res.json = (value: any) => { res.body = value; res.ended = true; return res; };
      res.end = () => { res.ended = true; return res; };
      res.setHeader = () => res;
      res.redirect = (code: number) => { res.statusCode = code; res.ended = true; return res; };
      let passed = false;
      await route.handler(req, res, () => { passed = true; });
      if (passed) continue;
      return res;
    }
    throw new Error(`No route for ${method} ${url}`);
  }
}

let file = '';
let recorder: FakeRecorder;
let router: FakeRouter;
/** Whether the kid's viewing hours are on now. */
let kidMayWatch = true;
/** How many times a held profile's channels were looked up. */
let lookups = 0;

beforeEach(() => {
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reach-')), 'recording-owners.json');
  useRecordingOwners(new RecordingOwners(file));
  recorder = new FakeRecorder();
  router = new FakeRouter();
  kidMayWatch = true;
  lookups = 0;
  const isKid = (req: any) => req.jellyfin.profileId === 'kid';
  const deps: RecordingRouteDeps = {
    recorderFor: async () => recorder,
    programmeOf: async (_req, id) => ({ channel: id === 'news-programme' ? NEWS : CARTOONS, programme: programme(id) }),
    channelOf: async (_req, id) => (id === 'channel-news' ? NEWS : CARTOONS),
    channelItemId: (channel) => `channel-${channel.id}`,
    programmeItemId: () => 'programme-1',
    serverIdFor: () => 'server',
    itemList: (items, total, startIndex) => ({ Items: items, TotalRecordCount: total, StartIndex: startIndex }),
    emptyUserData: {},
    // The kid is held to the cartoons group; the main profile reaches every channel.
    reachFor: async (req) => (isKid(req) ? async (channels) => {
      lookups++;
      return new Set(channels.filter((c) => c.id === 'cartoons').map((c) => `${c.type}|${c.id}`));
    } : null),
    playsNow: async (req) => !isKid(req) || kidMayWatch,
  };
  registerRecordings(router, deps);
});

afterEach(() => {
  useRecordingOwners(null);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

const names = (res: any) => res.body.Items.map((item: any) => item.ChannelName).sort();

test('a profile held to some groups lists recordings and timers of their channels alone', async () => {
  recorder.recorded(CARTOONS, 'Morning Cartoons');
  recorder.recorded(NEWS, 'Late News');
  await router.call('POST', '/LiveTv/Timers', MAIN, { ProgramId: 'news-programme' });
  await router.call('POST', '/LiveTv/Timers', MAIN, { ProgramId: 'cartoon-programme' });

  assert.deepEqual(names(await router.call('GET', '/LiveTv/Recordings', MAIN)), ['Cartoons', 'News']);
  assert.deepEqual(names(await router.call('GET', '/LiveTv/Timers', MAIN)), ['Cartoons', 'News']);
  const kidsRecordings = await router.call('GET', '/LiveTv/Recordings', KID);
  assert.deepEqual(names(kidsRecordings), ['Cartoons']);
  assert.equal(kidsRecordings.body.TotalRecordCount, 1, 'the count is of what the kid sees');
  assert.deepEqual(names(await router.call('GET', '/LiveTv/Timers', KID)), ['Cartoons']);
  assert.equal(lookups, 2, "each list looks up its channels once");
});

test("a recording outside a held profile's groups can't be opened, played or given up", async () => {
  const news = recorder.recorded(NEWS, 'Late News');
  const cartoons = recorder.recorded(CARTOONS, 'Morning Cartoons');
  const newsId = timerIdOf(news.id);
  for (const [method, url] of [
    ['GET', `/LiveTv/Recordings/${newsId}`],
    ['GET', `/Items/${newsId}`],
    ['GET', `/Users/${HOUSEHOLD}/Items/${newsId}`],
    ['GET', `/LiveTv/Timers/${newsId}`],
    ['GET', `/MediaSegments/${newsId}`],
    ['GET', `/Items/${newsId}/PlaybackInfo`],
    ['POST', `/Items/${newsId}/PlaybackInfo`],
    ['GET', `/Videos/${newsId}/stream`],
    ['GET', `/Videos/${newsId}/stream.ts`],
    ['GET', `/Items/${newsId}/Download`],
    ['GET', `/LiveTv/Recordings/${newsId}/hls/index.m3u8`],
    ['DELETE', `/LiveTv/Recordings/${newsId}`],
    ['DELETE', `/LiveTv/Timers/${newsId}`],
  ] as const) {
    assert.equal((await router.call(method, url, KID)).statusCode, 404, `${method} ${url}`);
  }
  assert.deepEqual(recorder.opened, [], 'nothing of it was read for the kid');
  assert.ok(recorder.entries.has(news.id));

  const cartoonsId = timerIdOf(cartoons.id);
  assert.equal((await router.call('GET', `/Items/${cartoonsId}`, KID)).statusCode, 200);
  const info = await router.call('GET', `/Items/${cartoonsId}/PlaybackInfo`, KID);
  assert.equal(info.body.MediaSources.length, 1);
  assert.equal((await router.call('GET', `/Videos/${cartoonsId}/stream`, KID)).statusCode, 200);
  assert.deepEqual(recorder.opened, [cartoons.id]);
  // The main profile plays either.
  assert.equal((await router.call('GET', `/Videos/${newsId}/stream`, MAIN)).statusCode, 200);
});

test("a held profile's series records on its own channel, and sees series of its channels alone", async () => {
  const mine = await router.call('POST', '/LiveTv/SeriesTimers', KID, { ProgramId: 'cartoon-programme', RecordAnyChannel: 'true' });
  assert.equal(mine.statusCode, 200);
  assert.equal(mine.body.RecordAnyChannel, false, 'any channel might be outside her groups');
  assert.equal(mine.body.ChannelName, 'Cartoons');
  assert.equal(recorder.seriesAsks[0].pinned, true, "pinned, so another channel showing the same guide isn't recorded instead");
  const main = await router.call('POST', '/LiveTv/SeriesTimers', MAIN, { ProgramId: 'cartoon-programme', RecordAnyChannel: 'true' });
  assert.equal(main.body.RecordAnyChannel, true, 'the main profile reaches every channel');
  assert.equal(recorder.seriesAsks[1].pinned, undefined);
  const news = await router.call('POST', '/LiveTv/SeriesTimers', MAIN, { ProgramId: 'news-programme' });

  const listed = await router.call('GET', '/LiveTv/SeriesTimers', KID);
  assert.deepEqual(listed.body.Items.map((item: any) => item.Id), [mine.body.Id]);
  assert.equal((await router.call('GET', '/LiveTv/SeriesTimers', MAIN)).body.Items.length, 3);
  for (const hidden of [main.body.Id, news.body.Id]) {
    assert.equal((await router.call('GET', `/LiveTv/SeriesTimers/${hidden}`, KID)).statusCode, 404);
    assert.equal((await router.call('DELETE', `/LiveTv/SeriesTimers/${hidden}`, KID)).statusCode, 404);
  }
  assert.equal(recorder.rules.size, 3);
  assert.equal((await router.call('GET', `/LiveTv/SeriesTimers/${seriesTimerIdOf([...recorder.rules.keys()][0])}`, KID)).statusCode, 200);
});

test("outside a profile's viewing hours its recordings are listed but don't play", async () => {
  const cartoons = recorder.recorded(CARTOONS, 'Morning Cartoons');
  const id = timerIdOf(cartoons.id);
  kidMayWatch = false;
  assert.deepEqual(names(await router.call('GET', '/LiveTv/Recordings', KID)), ['Cartoons']);
  assert.equal((await router.call('GET', `/Items/${id}`, KID)).statusCode, 200);
  const info = await router.call('POST', `/Items/${id}/PlaybackInfo`, KID);
  assert.equal(info.statusCode, 200);
  assert.deepEqual(info.body.MediaSources, []);
  assert.equal(info.body.ErrorCode, 'NotAllowed');
  assert.equal((await router.call('GET', `/Videos/${id}/stream`, KID)).statusCode, 403);
  assert.equal((await router.call('GET', `/LiveTv/Recordings/${id}/hls/part1.ts`, KID)).statusCode, 403);
  assert.deepEqual(recorder.opened, []);
  // Another profile's hours are its own.
  assert.equal((await router.call('GET', `/Videos/${id}/stream`, MAIN)).statusCode, 200);
  kidMayWatch = true;
  assert.equal((await router.call('GET', `/Videos/${id}/stream`, KID)).statusCode, 200);
});
