// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { LiveTvPick } from '@/contexts/config';
import { checkStreamManifest } from '@/lib/jellyfinClient';
import { joinsNew, manifestUrlOf, MAX_PICKED, onlyPicked, sameAddon, tickedGroups, withJoining, withOnly, withTicked } from '@/lib/liveTvGroups';
import { cn } from '@/lib/utils';

/**
 * Live TV the server reads itself (Dispatcharr): the base a pick names, and the groups as the server
 * read them, or null where it couldn't just now.
 */
export interface LiveTvServerSource {
  addon: string;
  groups: string[] | null;
}

const CHECK_DELAY_MS = 600;
const CHECK_STALE_MS = 5 * 60_000;

export function LiveTvGroups({ id, name, main, addonUrl, server, serverPending, rated, value, onChange, row }: {
  id: string;
  name: string;
  main?: boolean;
  /** The playback addon this person plays from. */
  addonUrl: string;
  /** Where the server reads this person's Live TV itself: its groups, read there, not from the browser. */
  server?: LiveTvServerSource;
  /** The server hasn't said yet where this person's Live TV comes from: still asking, or it couldn't be asked. */
  serverPending?: 'asking' | 'failed';
  /** Whether this person is held to a content rating. */
  rated: boolean;
  value?: LiveTvPick;
  onChange: (next: LiveTvPick | undefined) => void;
  row: (label: string, description: string, control: ReactNode, body: ReactNode) => ReactNode;
}) {
  const url = server ? server.addon : addonUrl.trim();
  // Read from the browser only where the server doesn't read the channels itself.
  const manifestUrl = server ? null : manifestUrlOf(url);
  const readable = server ? server.groups !== null : manifestUrl !== null;
  const [settled, setSettled] = useState(manifestUrl);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(manifestUrl), CHECK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [manifestUrl]);

  const manifest = useQuery({
    queryKey: ['stream-manifest', manifestUrl ?? ''],
    queryFn: ({ signal }) => checkStreamManifest(manifestUrl ?? '', signal),
    enabled: !server && readable && settled === manifestUrl,
    staleTime: CHECK_STALE_MS,
    retry: false,
  });
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [warning, setWarning] = useState(false);

  const check = manifest.data;
  const groups = useMemo(() => (server ? server.groups ?? [] : check?.ok ? check.groups : []), [server, check]);
  const stale = Boolean(value && !sameAddon(value.addon, url));
  // With new groups joining, the pick names those left out: every other group offered is ticked.
  const joins = !stale && joinsNew(value);
  const picked = useMemo(() => new Set(stale ? [] : tickedGroups(value, groups)), [stale, value, groups]);
  // Those left out that are offered now; one not offered stays left out, should it come back.
  const leftOut = joins ? value!.groups.filter((group) => groups.includes(group)).length : 0;
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = groups.filter((group) => words.every((word) => group.toLowerCase().includes(word)));
  const gone = useMemo(() => [...picked].filter((group) => !groups.includes(group)), [picked, groups]);

  const unreadable = server ? server.groups === null : !readable || (check !== undefined && !check.ok);
  const none = server ? server.groups !== null && !groups.length : check?.ok && !groups.length;
  // Groups picked from a source only the server reads (Dispatcharr), while the server hasn't said yet
  // which it has: said so, never offered to clear. Taken for another source's, a child's pick was
  // one Clear from no Live TV.
  if (!server && serverPending && value && manifestUrlOf(value.addon) === null) {
    return (
      <>
        {row('Live TV groups', `The Dispatcharr channel groups ${main ? 'you get' : `${name || 'this person'} gets`} in Live TV.`, null, (
          <p className="text-xs text-muted-foreground">
            {joinsNew(value) ? (value.groups.length ? `Every group but ${value.groups.length}.` : 'Every group.') : `${value.groups.length} picked.`}{' '}
            {serverPending === 'failed'
              ? "Couldn't ask the server for Dispatcharr's groups. Reload the page to try again."
              : "Asking the server for Dispatcharr's groups; if this stays, reload the page."}
          </p>
        ))}
      </>
    );
  }
  // Nothing to pick and nothing picked: hidden, as upstream, except for someone with a content
  // rating, for whom none picked is no Live TV: said, so there's a way to tell why.
  if (!groups.length && !value && !(rated && (unreadable || none))) return null;

  const set = (next: string[]) => onChange(withTicked(stale ? undefined : value, url, next, groups));
  const toggle = (group: string) => set(picked.has(group) ? [...picked].filter((g) => g !== group) : [...picked, group]);
  const only = onlyPicked(stale ? undefined : value, rated);
  const who = main ? 'you' : name || 'this person';

  const kind = server ? 'Dispatcharr channel groups' : 'channel groups';
  // Picked for another addon as the only ones: the server gives no Live TV until they're picked again.
  const heldElsewhere = stale && !rated && Boolean(value?.groups.length || value?.except) && onlyPicked(value, false);
  const description = picked.size && joins
    ? `The ${kind} ${who} get${main ? '' : 's'} in Live TV: every one but those left unticked, and new ones as they come.`
    : picked.size
    ? `The ${kind} ${who} get${main ? '' : 's'} in Live TV.`
    : rated
      ? `The ${kind} ${who} get${main ? '' : 's'} in Live TV. None picked means no Live TV, because of the content rating.`
      : heldElsewhere
        ? `The ${kind} ${who} get${main ? '' : 's'} in Live TV. None picked means no Live TV for now, because the groups picked before were the only ones.`
        : `The ${kind} ${who} get${main ? '' : 's'} in Live TV. None picked means all of them.`;

  const pickable = !unreadable && !none;
  const toggleOpen = () => {
    setOpen(!open);
    setSearch('');
  };

  const control = pickable ? (
    <div className="flex items-center gap-2">
      <Button variant="outline" size="sm" aria-expanded={open} onClick={toggleOpen}>{open ? 'Done' : picked.size || joins ? 'Change' : 'Pick groups'}</Button>
      {(picked.size || joins) && !open ? (
        <span className="text-xs tabular-nums text-muted-foreground">
          {/* Nothing ticked reads as none picked, as the description then says what that gives. */}
          {joins && picked.size ? (leftOut ? `All but ${leftOut}` : 'All groups') : `${picked.size} picked`}{only ? ', only these' : ''}
        </span>
      ) : null}
    </div>
  ) : null;

  return (
    <>
      {row('Live TV groups', description, control, stale || !pickable || open ? (
        <div className="space-y-2 sm:max-w-xl">
          {stale ? <p className="text-xs text-amber-400">These were picked for another addon.{none ? '' : ' Pick them again.'}</p> : null}
          {!pickable ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                {none
                  ? (server ? 'Dispatcharr lists no channel groups.' : 'This addon has no channel groups.')
                  : server
                    ? "The server couldn't read Dispatcharr's groups just now. Reload the page to try again."
                    : "Couldn't read the groups from your browser: this page reads them from the stream addon, and can't reach an address only your server can."}
                {' '}{joinsNew(value) ? (value?.groups.length ? `Every group but ${value.groups.length}.` : 'Every group.') : `${value?.groups.length ?? 0} picked.`}
              </span>
              {/* Dispatcharr's groups unread just now: not offered, as clearing would end a rated person's Live TV, or lift anyone else's limit. */}
              {value && !(server && unreadable) ? <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => onChange(undefined)}>Clear</Button> : null}
            </div>
          ) : open ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id={`${id}-search`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search groups"
                  aria-label="Search groups"
                  className="h-8 min-w-40 flex-1"
                />
                <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">{picked.size} of {groups.length}</span>
                <Button variant="outline" size="sm" className="h-8 px-2 text-xs" disabled={!shown.length} onClick={() => set([...picked, ...shown])}>{words.length ? 'Pick shown' : 'Pick all'}</Button>
                <Button variant="outline" size="sm" className="h-8 px-2 text-xs" disabled={!picked.size} onClick={() => set([])}>Clear</Button>
              </div>
              <ul className="max-h-64 divide-y overflow-y-auto rounded-md border" aria-label="Channel groups">
                {shown.map((group) => (
                  <li key={group}>
                    <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-accent/30">
                      <input type="checkbox" className="h-4 w-4 shrink-0 accent-primary" checked={picked.has(group)} disabled={!joins && !picked.has(group) && picked.size >= MAX_PICKED} onChange={() => toggle(group)} />
                      <span className={cn('min-w-0 truncate', picked.has(group) ? 'text-foreground' : 'text-muted-foreground')}>{group}</span>
                    </label>
                  </li>
                ))}
                {shown.length ? null : <li className="px-3 py-2 text-sm text-muted-foreground">No group matches.</li>}
              </ul>
              {gone.length ? (
                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>Picked but no longer offered:</p>
                  <div className="flex flex-wrap gap-1.5">
                    {gone.map((group) => (
                      <Button key={group} variant="outline" size="sm" className="h-7 max-w-full truncate px-2 text-xs" onClick={() => toggle(group)} aria-label={`Remove ${group}`}>{group} ×</Button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
          {open && pickable ? (
            <label htmlFor={`${id}-joins`} className="flex items-start justify-between gap-4 pt-1">
              <span className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium">New groups join automatically</span>
                <span className="block text-xs text-muted-foreground">
                  {joins
                    ? 'A group the source adds later is in by itself; the ones unticked stay out.'
                    : 'Off, only the groups ticked here: one added later needs ticking.'}
                </span>
              </span>
              <Switch id={`${id}-joins`} checked={joins} onCheckedChange={(on) => onChange(withJoining(stale ? undefined : value, url, groups, on))} />
            </label>
          ) : null}
          {(picked.size || joins) && (open || !pickable) ? (
            <label htmlFor={`${id}-only`} className="flex items-start justify-between gap-4 pt-1">
              <span className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium">Only these groups</span>
                <span className="block text-xs text-muted-foreground">
                  {only ? 'Search, favourites and the groups menu stay in them too.' : 'Lists and the guide show them. Search can open every channel.'}
                </span>
              </span>
              <Switch id={`${id}-only`} checked={only} onCheckedChange={(on) => (rated && !on ? setWarning(true) : value && onChange(withOnly(value, on, rated)))} />
            </label>
          ) : null}
        </div>
      ) : null)}
      <AlertDialog open={warning} onOpenChange={setWarning}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Let {who} reach every channel?</AlertDialogTitle>
            <AlertDialogDescription>
              {main ? 'You have' : `${name || 'This person'} has`} a content rating. With this off, search can find and open every channel, including those outside these groups.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it on</AlertDialogCancel>
            <AlertDialogAction onClick={() => value && onChange(withOnly(value, false, rated))}>Turn off</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
