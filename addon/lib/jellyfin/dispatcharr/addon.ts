// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { createHash } from 'crypto';
import consola from 'consola';
import { inTime, type AddonDeps, type Manifest } from '../addonReader';
import { forgetGuide } from '../livetv/guide';
import { forgetBase } from '../livetv/lineup';
import type { GuideProgramme } from './guide';
import type { DispatcharrLive } from './index';
import { CHANNEL_TYPE, channelMeta, type Lineup } from './lineup';
import { settingsFingerprint } from './settings';

const logger = consola.withTag('JellyfinDispatcharr');

/** The stream base Live TV is read from where the server reads Dispatcharr itself. */
export const DIRECT_BASE = 'dispatcharr://live';
const CATALOG_ID = 'dispatcharr';
// How long the first ask after a start or a change waits for Dispatcharr's groups, as Live TV
// waits for a stream addon's manifest never read before.
const FIRST_READ_MS = 3000;
// The longest the manifest waits for a lineup never read, before it gives its catalog without groups.
const MANIFEST_WAIT_MS = 10 * 1000;
// A read Live TV gives no time of its own: a stream addon's get five seconds; Dispatcharr's reads
// are heavier (its lineup, a day of its guide), and are given longer.
const READ_MS = 15 * 1000;
// How often Dispatcharr's lineup is looked at while Live TV is in use: it's read again only once its
// own copy is past JELLYFIN_DISPATCHARR_CACHE_SECONDS, so most looks cost nothing.
const WATCH_MS = 60 * 1000;
// In use: Live TV asked of Dispatcharr this lately. Past it, nothing is looked at until it's asked again.
const IN_USE_MS = 30 * 60 * 1000;

/**
 * What Live TV would show differently from a lineup: its channels as clients see them, and the
 * settings it was read with. Never a secret in the clear.
 */
function lineupMark(direct: DispatcharrLive, lineup: Lineup): string {
  const channels = lineup.channels.map((c) => [c.metaId, c.number, c.name, c.group, c.catchupDays, c.logoId]);
  return createHash('sha256').update(JSON.stringify([settingsFingerprint(direct.settings), lineup.groups, channels])).digest('hex');
}

/**
 * Which Dispatcharr Live TV comes from, for the Live TV view's source mark, which clients see: a short
 * hash of the settings that change what's listed, never of a key or password.
 */
export function settingsMark(direct: DispatcharrLive): string {
  const { url, streamUrl, xc, users, groups, name } = direct.settings;
  return createHash('sha256').update(JSON.stringify([url, streamUrl, xc?.username ?? null, users, groups, name])).digest('hex').slice(0, 12);
}

export const isDirectBase = (base: string): boolean => base === DIRECT_BASE;

/** The parts of a catalog path, as `livetv/catalogs.ts` builds them. */
export function catalogQuery(path: string): { type: string; id: string; extra: Record<string, string> } | null {
  const match = /^\/catalog\/([^/]+)\/([^/]+?)(?:\/([^/]*))?\.json$/.exec(path);
  if (!match) return null;
  const extra: Record<string, string> = {};
  for (const part of (match[3] ?? '').split('&')) {
    if (!part) continue;
    const at = part.indexOf('=');
    if (at <= 0) continue;
    extra[decodeURIComponent(part.slice(0, at))] = decodeURIComponent(part.slice(at + 1));
  }
  return { type: decodeURIComponent(match[1]), id: decodeURIComponent(match[2]), extra };
}

/** A programme as a video of a channel's meta, the shape a live catalog's guide is read in. */
export function videoOf(programme: GuideProgramme): any {
  return {
    id: programme.id,
    title: programme.name,
    ...(programme.overview ? { description: programme.overview } : {}),
    startTime: new Date(programme.start).toISOString(),
    endTime: new Date(programme.end).toISOString(),
    ...(programme.thumbnail ? { thumbnail: programme.thumbnail } : {}),
    ...(programme.season !== null ? { season: programme.season } : {}),
    ...(programme.episode !== null ? { episode: programme.episode } : {}),
    ...(programme.genres?.length ? { genres: programme.genres } : {}),
    ...(programme.episodeTitle ? { episodeTitle: programme.episodeTitle } : {}),
    ...(programme.live !== undefined ? { isLive: programme.live } : {}),
    ...(programme.isNew ? { isNew: true } : {}),
    ...(programme.premiere ? { premiere: true } : {}),
    ...(programme.finale ? { finale: true } : {}),
    ...(programme.placeholder ? { placeholder: true } : {}),
  };
}

/**
 * Dispatcharr as a live addon: a made-up manifest with one `tv` catalog (its groups, search, ids
 * and a guide by day), and its catalog paths answered from Dispatcharr's own lineup and guide. Every
 * other base goes to the real addons, as before.
 */
export function withDispatcharr(addon: AddonDeps, live: () => DispatcharrLive | null): AddonDeps {
  const manifestOf = (direct: DispatcharrLive): Manifest => {
    const lineup = direct.known();
    const catchupDays = Math.max(0, ...(lineup?.channels ?? []).map((c) => c.catchupDays));
    return {
      id: 'dispatcharr.live',
      // Changes with the settings, so the Live TV view's source mark does (`livetv/handlers.ts`).
      version: settingsMark(direct),
      name: direct.settings.name,
      catalogs: [
        {
          type: CHANNEL_TYPE,
          id: CATALOG_ID,
          name: direct.settings.name,
          extra: [
            { name: 'genre', options: lineup?.groups ?? [] },
            { name: 'search' },
            { name: 'ids' },
            { name: 'date' },
          ],
        },
      ],
      ...(catchupDays ? { behaviorHints: { catchupDays } } : {}),
    } as Manifest;
  };

  const answer = async (direct: DispatcharrLive, path: string): Promise<any | null> => {
    // A channel's details, asked of one Live TV can't place (a favourite, say): its meta while
    // Dispatcharr lists it, else none, which tells Live TV it's gone rather than unknown.
    const details = /^\/meta\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (details) {
      const lineup = await direct.lineup();
      const channel = decodeURIComponent(details[1]) === CHANNEL_TYPE ? lineup.byMetaId.get(decodeURIComponent(details[2])) : undefined;
      return { meta: channel ? channelMeta(direct.settings, channel) : null };
    }
    const query = catalogQuery(path);
    if (!query || query.type !== CHANNEL_TYPE || query.id !== CATALOG_ID) return null;
    const { date, ...rest } = query.extra;
    const metas = await direct.catalog(rest);
    if (!date) return { metas };
    const guide = await direct.guideDay(date, metas.map((meta) => meta.id));
    if (!guide) return null;
    return { metas: metas.map((meta) => ({ ...meta, videos: (guide.get(meta.id) ?? []).map(videoOf) })) };
  };

  // Live TV keeps its own copies over Dispatcharr's: the channel list for an hour, the guide for half
  // an hour. A lineup read that differs from the one before (channels, groups, or the settings it was
  // read with) lets go of them, so a change in Dispatcharr or the dashboard shows at once.
  let seen: { lineup: Lineup; mark: string } | null = null;
  let askedAt = 0;
  // Those set up before the settings changed may still finish a read: only the current one counts.
  const waited = new WeakSet<DispatcharrLive>();
  const noticeChanges = (direct: DispatcharrLive): void => {
    if (live() !== direct) return;
    const lineup = direct.known();
    if (!lineup || seen?.lineup === lineup) return;
    const mark = lineupMark(direct, lineup);
    const changed = seen !== null && seen.mark !== mark;
    seen = { lineup, mark };
    if (!changed) return;
    forgetBase(wrapper, DIRECT_BASE);
    forgetGuide(wrapper, DIRECT_BASE);
    logger.info("Dispatcharr's channels or settings changed; Live TV reads them afresh");
  };
  // Looked at while Live TV answers from its copies and asks Dispatcharr nothing, once it has asked
  // at all: a change, or settings changed in the dashboard, is then seen within minutes.
  const watch = setInterval(() => {
    const direct = seen && Date.now() - askedAt < IN_USE_MS ? live() : null;
    if (direct) direct.lineup().then(() => noticeChanges(direct), () => undefined);
  }, WATCH_MS);
  watch.unref?.();

  const wrapper: AddonDeps = {
    async manifest(base) {
      if (!isDirectBase(base)) return addon.manifest(base);
      const direct = live();
      if (!direct) return null;
      askedAt = Date.now();
      // Its groups come with the lineup; a lineup that can't be read in time still gives the catalog.
      await inTime(direct.lineup().catch(() => undefined), MANIFEST_WAIT_MS);
      noticeChanges(direct);
      return manifestOf(direct);
    },
    peek(base) {
      if (!isDirectBase(base)) return addon.peek(base);
      const direct = live();
      return direct ? manifestOf(direct) : undefined;
    },
    async recall(base) {
      if (!isDirectBase(base)) return addon.recall(base);
      const direct = live();
      if (!direct) return;
      askedAt = Date.now();
      const reading = direct.lineup().catch(() => undefined);
      // Never read (a start, or settings changed): a moment's wait, once, so the first Live TV view
      // has the groups, as a stream addon's manifest recalled has them. Not again while Dispatcharr
      // can't be read: every view would wait for nothing. Read since: kept fresh behind.
      if (!direct.known() && !waited.has(direct)) {
        waited.add(direct);
        await inTime(reading, FIRST_READ_MS);
      }
    },
    async fetchJson(base, path, timeoutMs, until) {
      if (!isDirectBase(base)) return addon.fetchJson(base, path, timeoutMs, until);
      const direct = live();
      if (!direct) return null;
      askedAt = Date.now();
      // Within the time Live TV gives a read, as a stream addon's are (`until` only bounds a stream
      // addon's pause when it asks Live TV to slow down, so it isn't a limit here): past it, none, and
      // Live TV answers with what it has, while Dispatcharr's read carries on for the next ask.
      const ms = timeoutMs ?? READ_MS;
      const reading = answer(direct, path).then(
        (body) => {
          noticeChanges(direct);
          return body;
        },
        (error: any) => {
          logger.warn(`Dispatcharr could not answer for Live TV: ${error?.message || error}`);
          return null;
        }
      );
      return ms > 0 ? ((await inTime(reading, ms)) ?? null) : null;
    },
    paused(base) {
      return isDirectBase(base) ? false : (addon.paused?.(base) ?? false);
    },
    now: () => addon.now(),
  };
  return wrapper;
}
