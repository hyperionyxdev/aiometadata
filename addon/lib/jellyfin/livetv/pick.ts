// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE

const MAX_PICKED = 1000;
// Groups left out are never cut short: one dropped would come in.
const MAX_LEFT_OUT = 20000;

export interface LiveTvPick {
  /** The playback addon the groups were picked from. */
  addon: string;
  /** The groups picked; with `except`, the groups left out. */
  groups: string[];
  /** Whether nothing else can be reached, and whether the user had a rating when that was chosen. */
  only?: { on: boolean; rated: boolean };
  /** Every group but `groups`: one the source adds later comes in by itself. */
  except?: true;
}

export function liveTvPickOf(value: any): LiveTvPick | undefined {
  if (typeof value?.addon !== 'string' || !value.addon.trim() || !Array.isArray(value.groups)) return undefined;
  const except = value.except === true;
  const named = [...new Set<string>(value.groups.filter((g: unknown) => typeof g === 'string' && g.length > 0))];
  // Too many to leave out: not taken as a pick at all, so nothing comes in that was left out.
  if (except && named.length > MAX_LEFT_OUT) return undefined;
  const groups = except ? named : named.slice(0, MAX_PICKED);
  // Every group but none left out is a pick too: all of them, new ones as they come.
  if (!groups.length && !except) return undefined;
  const { on, rated } = value.only ?? {};
  return {
    addon: value.addon.trim(),
    groups,
    ...(typeof on === 'boolean' && typeof rated === 'boolean' ? { only: { on, rated } } : {}),
    ...(except ? { except: true as const } : {}),
  };
}
