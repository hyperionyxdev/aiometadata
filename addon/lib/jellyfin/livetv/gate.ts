// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { inTime, type AddonDeps, type Manifest } from '../addonReader';
import { liveCatalogs, pickedCatalogs, type LiveCatalog } from './catalogs';

// How long a sign-in or the libraries wait for a manifest never read before.
const FIRST_READ_MS = 3000;

export interface GateDeps {
  enabled(): boolean;
  capped(config: any): boolean;
  baseFor(config: any): string | null;
  /**
   * The base a person's picked groups were picked from, by the address the pick names. Where it's
   * absent, the base a configuration on that address would have.
   */
  pickBase?(addon: string): string | null;
  addon: AddonDeps;
}

export interface LiveTv {
  base: string;
  /** What lists show. */
  catalogs: LiveCatalog[];
  /** What can be searched, opened and played. */
  reach: LiveCatalog[];
  manifest: Manifest;
  /** Held to its picked groups: it reaches only the channels in them. */
  held?: boolean;
}

export function liveTvEnabled(): boolean {
  const value = require('../../settingsService').getSetting('JELLYFIN_LIVETV_ENABLED');
  return String(value).trim().toLowerCase() === 'true';
}

interface Access {
  base: string;
  rated: boolean;
  /** With `except`, `groups` are those left out: every other group is in, a new one too. */
  picked?: { groups: Set<string>; only: boolean; except: boolean };
}

function accessOf(deps: Omit<GateDeps, 'addon'>, config: any): Access | null {
  if (!config || !deps.enabled()) return null;
  const base = deps.baseFor(config);
  if (!base) return null;
  const rated = deps.capped(config);
  const pick = config.jellyfinLiveTv;
  const pickedFrom = typeof pick?.addon !== 'string' ? null
    : deps.pickBase ? deps.pickBase(pick.addon) : deps.baseFor({ jellyfinStreamUrl: pick.addon });
  const anyPicked = Array.isArray(pick?.groups) && (pick.groups.length > 0 || pick.except === true);
  const counts = anyPicked && pickedFrom === base;
  if (!counts) {
    // Groups picked as someone's only ones, from another source than theirs now: no Live TV until
    // they're picked again, rather than every channel. Picked only to show, every channel.
    const heldElsewhere = anyPicked && pick.only?.rated === rated && pick.only.on === true;
    return rated || heldElsewhere ? null : { base, rated };
  }
  // A choice made with or without a rating counts only while that still holds.
  const only = pick.only?.rated === rated ? pick.only.on === true : rated;
  return { base, rated, picked: { groups: new Set<string>(pick.groups), only, except: pick.except === true } };
}

function withCatalogs({ base, rated, picked }: Access, manifest: Manifest | null | undefined): LiveTv | null {
  if (!manifest) return null;
  const all = liveCatalogs(manifest);
  if (!all.length) return null;
  if (!picked) return { base, catalogs: all, reach: all, manifest };
  // Every group but those left out, as the source lists them now: one added since comes in. It
  // holds as groups picked do (a source listing no groups just now gives none, never every channel).
  const wanted = picked.except
    ? new Set(all.flatMap((c) => c.groups).filter((group) => !picked.groups.has(group)))
    : picked.groups;
  const catalogs = pickedCatalogs(all, wanted);
  if (!catalogs.length) return rated || picked.only ? null : { base, catalogs: all, reach: all, manifest };
  return { base, catalogs, reach: picked.only ? catalogs : all, manifest, held: picked.only };
}

/** Has a manifest held for `liveTvFor`: the stored one, or else the addon's own when it answers soon. */
export async function liveTvRecall(deps: GateDeps, config: any): Promise<void> {
  const access = accessOf(deps, config);
  if (!access) return;
  await deps.addon.recall(access.base);
  if (!deps.addon.peek(access.base)) await inTime(deps.addon.manifest(access.base), FIRST_READ_MS);
}

export function liveTvFor(deps: GateDeps, config: any): LiveTv | null {
  const access = accessOf(deps, config);
  return access ? withCatalogs(access, deps.addon.peek(access.base)) : null;
}

export async function liveTvReady(deps: GateDeps, config: any): Promise<LiveTv | null> {
  const access = accessOf(deps, config);
  return access ? withCatalogs(access, await deps.addon.manifest(access.base)) : null;
}
