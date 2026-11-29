// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { createHash } from 'crypto';
import consola from 'consola';
import { inTime } from '../addonReader';
import { DispatcharrClient } from './client';
import { Guide, type GuideProgramme } from './guide';
import { CHANNEL_TYPE, channelIdOf, channelMeta, lineupFromStored, readLineup, selectChannels, storedLineup, type Lineup } from './lineup';
import { STREAM_GROUP, catchupSources, liveSources } from './playback';
import { allowedFor, dispatcharrSettings, settingsFingerprint, type DispatcharrSettings, type WhoProfile } from './settings';

export type { GuideProgramme } from './guide';
export { allowedFor, type WhoProfile } from './settings';

const logger = consola.withTag('JellyfinDispatcharr');

// How often the running channels' streams are read, and how long a login that may not read them is left alone.
const STATUS_MS = 10 * 1000;
const STATUS_REFUSED_MS = 60 * 60 * 1000;
// How long a channel's streams are kept for its sources.
const STREAMS_MS = 60 * 1000;
const LINEUP_RETRY_MS = 30 * 1000;
// The longest a chosen version's answer waits for its channel to be switched.
const SWITCH_WAIT_MS = 3 * 1000;
// The longest the first lineup after a start waits for the copy kept across restarts.
const STORE_WAIT_MS = 1000;
// An unchanged lineup is kept again this often, so its copy outlives a server up for weeks.
const KEEP_AGAIN_MS = 24 * 60 * 60 * 1000;
// How long a copy kept from before a start is used while Dispatcharr can't be read: past it, Live TV
// says it can't be read rather than go on with channels no read has confirmed.
const KEPT_GRACE_MS = 60 * 60 * 1000;

/** Where the last lineup read is kept across restarts (the server's Redis). */
export interface LineupStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

let lineupStore: LineupStore | null = null;

/** Keeps the last lineup read across restarts, or not with null. */
export function keepLineupsIn(store: LineupStore | null): void {
  lineupStore = store;
}

/**
 * The key a lineup is kept under: the settings that change what's listed, as a hash, never a key or
 * password. Other settings, another lineup.
 */
function storeKeyOf(settings: DispatcharrSettings): string {
  // The login by its user, or by a short hash of its API key (random, so a few hex digits of its hash
  // give nothing away), never a password: another login can be shown other channels.
  const login = settings.username ?? (settings.apiKey ? `key:${createHash('sha256').update(settings.apiKey).digest('hex').slice(0, 8)}` : null);
  const parts = [settings.url, settings.streamUrl, login, settings.xc?.username ?? null, settings.groups];
  return `jellyfin:dispatcharr:lineup:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`;
}

/**
 * Live TV read straight from Dispatcharr: the lineup, a day of the guide and a channel's sources,
 * in the shapes the Live TV code reads from a stream addon's live catalog (channel metas, programmes
 * and Stremio-style streams), so it serves them the same way. No group name ever goes into a path.
 */
export class DispatcharrLive {
  readonly client: DispatcharrClient;
  readonly guide: Guide;
  private lineupHeld: Lineup | null = null;
  private lineupLoading: Promise<Lineup> | null = null;
  private lineupFailure: { at: number; error: any } | null = null;
  private restoring: Promise<void> | null = null;
  private keptText: string | null = null;
  private keptAt = 0;
  /** When a copy from before a start was taken up, until a read of Dispatcharr confirms the lineup. */
  private restoredAt: number | null = null;
  private status: { at: number; map: Map<string, number> } | null = null;
  private statusLoading: Promise<void> | null = null;
  private statusRefusedAt = 0;
  private channelStreams = new Map<number, { at: number; streams: any[] }>();
  private streamsLoading = new Map<number, Promise<any[]>>();
  // The stream last chosen for a channel that wasn't running yet, switched to once it runs.
  private wanted = new Map<string, number>();

  constructor(readonly settings: DispatcharrSettings) {
    this.client = new DispatcharrClient(settings);
    this.guide = new Guide(this.client, settings.cacheMs);
  }

  /** The lineup read last, without reading it. */
  known(): Lineup | null {
    return this.lineupHeld;
  }

  /**
   * The lineup kept from before a restart, once: Live TV then has the channels and groups at once
   * (a person held to groups picked has their Live TV), while a fresh one is read behind it.
   */
  restore(): Promise<void> {
    const store = lineupStore;
    if (!store || this.lineupHeld) return Promise.resolve();
    this.restoring ??= inTime(store.get(storeKeyOf(this.settings)), STORE_WAIT_MS)
      .then((text) => {
        const kept = lineupFromStored(text);
        if (kept && kept.channels.length && !this.lineupHeld) {
          this.lineupHeld = kept;
          this.restoredAt = Date.now();
          logger.info(`Started on the ${kept.channels.length} channels kept from Dispatcharr's last read; reading them afresh`);
        }
      })
      .catch(() => undefined);
    return this.restoring;
  }

  /** Kept for the next start, where it changed, and again now and then so the copy doesn't run out. */
  private keep(lineup: Lineup): void {
    const store = lineupStore;
    // An empty read (a login that briefly sees nothing) never takes the place of a good copy.
    if (!store || !lineup.channels.length) return;
    const text = storedLineup({ ...lineup, at: 0 });
    if (text === this.keptText && Date.now() - this.keptAt < KEEP_AGAIN_MS) return;
    this.keptText = text;
    this.keptAt = Date.now();
    // Its own read time, not the one compared above, so a kept copy is read afresh after a start.
    store.set(storeKeyOf(this.settings), storedLineup(lineup)).catch((error: any) => {
      logger.warn(`Dispatcharr's lineup couldn't be kept for the next start: ${error?.message || error}`);
      this.keptText = null;
    });
  }

  /** The lineup: a fresh copy, else a kept one at once while a new one is read, else the first read. */
  async lineup(): Promise<Lineup> {
    if (!this.lineupHeld) await this.restore();
    const held = this.lineupHeld;
    if (held && Date.now() - held.at < this.settings.cacheMs) return held;
    // Never read yet and just failed: every request in the next moments fails at once rather than waiting again.
    if (!held && this.lineupFailure && Date.now() - this.lineupFailure.at < LINEUP_RETRY_MS) throw this.lineupFailure.error;
    this.lineupLoading ??= readLineup(this.client, this.settings)
      .then((lineup) => {
        this.lineupFailure = null;
        this.restoredAt = null;
        this.keep(lineup);
        return (this.lineupHeld = lineup);
      })
      .catch((error: any) => {
        logger.warn(`Dispatcharr's channels could not be read: ${error?.message || error}`);
        this.lineupFailure = { at: Date.now(), error };
        // A copy from before the start that no read has confirmed in an hour is let go.
        if (this.restoredAt !== null && Date.now() - this.restoredAt > KEPT_GRACE_MS) {
          logger.warn("Dispatcharr still can't be read; the channels kept from before the start are no longer used");
          this.lineupHeld = null;
          this.restoredAt = null;
        }
        if (this.lineupHeld) return this.lineupHeld;
        // Read behind a lineup already handed out, so nobody waits on this one: it settles quietly,
        // and the next ask is told Dispatcharr can't be read.
        if (held) return held;
        throw error;
      })
      .finally(() => (this.lineupLoading = null));
    return held ?? this.lineupLoading;
  }

  /** Channel metas for a catalog request: by `ids`, else by `genre` and `search`; the whole list, unpaged. */
  async catalog(extra: Record<string, string | undefined>): Promise<any[]> {
    const lineup = await this.lineup();
    const now = Date.now();
    return selectChannels(lineup, extra).map((channel) => channelMeta(this.settings, channel, this.guide.airing(channel, now)));
  }

  /** A UTC day of the guide for these channels by meta id, or null when Dispatcharr could not be read for it. */
  async guideDay(day: string, metaIds: string[]): Promise<Map<string, GuideProgramme[]> | null> {
    const lineup = await this.lineup();
    const read = await this.guide.day(day, lineup);
    if (!read) return null;
    const out = new Map<string, GuideProgramme[]>();
    for (const metaId of metaIds) {
      const channel = lineup.byMetaId.get(metaId);
      if (channel) out.set(metaId, this.guide.programmes(read, channel));
    }
    return out;
  }

  /** Which stream each running channel is on, read at most every ten seconds; null for a login that may not. */
  private async activeStreams(): Promise<Map<string, number> | null> {
    if (Date.now() - this.statusRefusedAt < STATUS_REFUSED_MS) return null;
    if (this.status && Date.now() - this.status.at < STATUS_MS) return this.status.map;
    this.statusLoading ??= this.client.activeStreams()
      .then((map) => {
        if (map === null) this.statusRefusedAt = Date.now();
        else this.status = { at: Date.now(), map };
      })
      .catch((error: any) => logger.debug(`Dispatcharr's running channels could not be read: ${error?.message || error}`))
      .finally(() => (this.statusLoading = null));
    await this.statusLoading;
    return this.status?.map ?? null;
  }

  /** A channel's streams in its own order, read when its sources are asked for. */
  private async streamsOf(id: number): Promise<any[]> {
    const held = this.channelStreams.get(id);
    if (held && Date.now() - held.at < STREAMS_MS) return held.streams;
    let reading = this.streamsLoading.get(id);
    if (!reading) {
      reading = this.client.get(`/api/channels/channels/${id}/?include_streams=true`)
        .then((row) => {
          const streams = Array.isArray(row?.streams) ? row.streams.filter((s: unknown) => s && typeof s === 'object') : [];
          this.channelStreams.set(id, { at: Date.now(), streams });
          return streams;
        })
        .catch((error: any) => {
          // The channel still plays as itself (Auto); its streams are left out until they can be read.
          logger.warn(`A channel's streams could not be read from Dispatcharr: ${error?.message || error}`);
          return held?.streams ?? [];
        })
        .finally(() => this.streamsLoading.delete(id));
      this.streamsLoading.set(id, reading);
    }
    return reading;
  }

  /**
   * The sources for a channel (`dispatcharr:7`) or a programme (`dispatcharr:7:<start>:<end>`): a
   * programme plays live while it's on, and from catch-up once it has ended, where the channel has it.
   * Without the login, the links are Dispatcharr's own, which carry no XC login: there's then no
   * catch-up, which only an XC link plays.
   */
  async streams(type: string, metaId: string, { withLogin = true }: { withLogin?: boolean } = {}): Promise<any[]> {
    const settings: DispatcharrSettings = withLogin ? this.settings : { ...this.settings, xc: undefined };
    if (type !== CHANNEL_TYPE) return [];
    const id = channelIdOf(metaId);
    if (!id) return [];
    const lineup = await this.lineup();
    const channel = lineup.byMetaId.get(`dispatcharr:${id}`);
    if (!channel) return [];
    const [, start, end] = metaId.slice('dispatcharr:'.length).split(':').map(Number);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      const now = Date.now() / 1000;
      if (start > now) return [];
      if (end <= now) return catchupSources(settings, channel, start, end, now);
    }
    const [streams, active] = await Promise.all([this.streamsOf(channel.id), this.activeStreams()]);
    return liveSources(settings, lineup, channel, streams, active);
  }

  /**
   * A version was chosen to play. With switching on, one of a channel's streams switches the
   * channel to it: a running channel before the answer where Dispatcharr is quick, one that isn't
   * running yet once it starts. The answer waits `waitMs` at most; a slower switch goes on after it.
   */
  async chosen(metaId: string, bingeGroup: unknown, waitMs = SWITCH_WAIT_MS): Promise<void> {
    if (!this.settings.switchStreams) return;
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
    await Promise.race([this.switchChosen(metaId, bingeGroup), waited]);
    clearTimeout(timer);
  }

  private async switchChosen(metaId: string, bingeGroup: unknown): Promise<void> {
    const match = STREAM_GROUP.exec(String(bingeGroup ?? ''));
    const id = channelIdOf(metaId);
    const channel = id ? this.lineupHeld?.byMetaId.get(`dispatcharr:${id}`) : undefined;
    if (!match || !channel) return;
    const streamId = Number(match[1]);
    this.wanted.set(channel.uuid, streamId);
    try {
      const map = await this.client.activeStreams();
      if (map === null) throw new Error('reading which channels are running needs an admin login');
      const running = map.get(channel.uuid);
      if (running !== undefined) await this.switchTo(channel.uuid, streamId, running);
      else this.switchOnceRunning(channel.uuid, streamId);
    } catch (error: any) {
      logger.warn(`A channel could not be switched to the stream chosen: ${error?.message || error}`);
    }
  }

  private async switchTo(uuid: string, streamId: number, running: number): Promise<void> {
    if (running !== streamId) await this.client.changeStream(uuid, streamId);
    // The next sources read the stream it's on now.
    this.status = null;
    if (this.wanted.get(uuid) === streamId) this.wanted.delete(uuid);
  }

  /** Waits up to 30 seconds for the channel to start, then switches it; a newer choice takes over. */
  private async switchOnceRunning(uuid: string, streamId: number): Promise<void> {
    let lastError: any;
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000).unref?.());
      if (this.wanted.get(uuid) !== streamId) return;
      const running = (await this.client.activeStreams().catch(() => null))?.get(uuid);
      if (running === undefined) continue;
      try {
        return await this.switchTo(uuid, streamId, running);
      } catch (error) {
        // Dispatcharr may turn a switch down while the channel is still starting; the loop tries again.
        lastError = error;
      }
    }
    if (this.wanted.get(uuid) === streamId) this.wanted.delete(uuid);
    logger.warn(`A channel could not be switched to the stream chosen: ${lastError?.message ?? 'it did not start within 30 seconds'}`);
  }
}

let current: { fingerprint: string; live: DispatcharrLive } | null = null;
let announced = false;

/** Dispatcharr Live TV as the environment sets it up, or null when it isn't. */
export function dispatcharrLive(): DispatcharrLive | null {
  const settings = dispatcharrSettings();
  if (!settings) {
    current = null;
    return null;
  }
  const fingerprint = settingsFingerprint(settings);
  if (current?.fingerprint !== fingerprint) {
    current = { fingerprint, live: new DispatcharrLive(settings) };
    if (!announced) {
      announced = true;
      const who = settings.users.length ? `${settings.users.length} listed configuration(s) or profile(s)` : 'every configuration on this server';
      logger.info(`Live TV comes straight from Dispatcharr, for ${who}${settings.xc ? ', with catch-up through the XC login' : ''}`);
    }
  }
  return current.live;
}

/** Dispatcharr Live TV for this configuration's profile, or null to use the stream addon's live catalogs. */
export function dispatcharrFor(who: { userUUID?: string; profiles?: WhoProfile[] }): DispatcharrLive | null {
  const live = dispatcharrLive();
  return live && allowedFor(live.settings, who) ? live : null;
}
