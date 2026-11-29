// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { createHash } from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import consola from 'consola';
import { Readable } from 'stream';
import type { DispatcharrLive } from '../dispatcharr';
import { inTime } from '../addonReader';
import { DispatcharrError } from '../dispatcharr/client';
import { CHANNEL_TYPE, ID_PREFIX, type DispatcharrChannel, type Lineup } from '../dispatcharr/lineup';
import {
  RecorderError,
  type ChannelRef,
  type MediaAnswer,
  type ProgrammeInfo,
  type RecordAsk,
  type Recorder,
  type RecordingEntry,
  type RecordingState,
  type SeriesAsk,
  type SeriesEntry,
  type SlotAsk,
  type SlotEntry,
} from './types';
import { believable, readAdMarks, type AdBreak } from './adMarks';
import { keptRecordings, type KeptRecording } from './kept';
import { byteRange } from './local';
import { dayText, isTimeZone, lastOf, nextOf, readRepeat, repeatRuleOf, timeText } from './repeats';
import { dispatcharrListFound, dispatcharrRecordingsFolder } from './settings';

const logger = consola.withTag('JellyfinRecordings');

// The recordings list is read at most this often: a guide page asks for its marks, and a timer
// list for its rows, often together.
const LIST_MS = 5 * 1000;
const PADDING_MS = 5 * 60 * 1000;
// How long a look through the recordings folder is kept, and how long a list waits for the first.
const FOLDER_LOOK_MS = 60 * 1000;
const FIRST_LOOK_MS = 3 * 1000;
// A kept recording whose file is missing from the folder is forgotten only after this long.
const KEPT_MISSING_MS = 24 * 60 * 60 * 1000;
// A file found there is taken as a recording only once it's this big, and unchanged this long.
const FOUND_MIN_BYTES = 20 * 1024 * 1024;
const FOUND_SETTLED_MS = 15 * 60 * 1000;
// The most names a look through the folder reads.
const FOUND_MAX_ENTRIES = 20000;
const VIDEO = /\.(mkv|mp4|m4v|ts)$/i;
// Parts of a recording under way, and what ad detection's cutting leaves behind: no recordings.
const NOT_RECORDINGS = /^(seg_\d+\.ts|segment_\d+\.mkv)$|\.cut\.mkv$/i;
// A file found in the folder gets an id of its own, far past any the recorder gives.
const FOUND_ID_BASE = 2 ** 40;

/** What the recordings folder adds to the list, and each one's file by its id. */
interface FolderLook {
  at: number;
  folder: string;
  entries: RecordingEntry[];
  files: Map<number, string>;
}
// Media answers passed on to the player as Dispatcharr gives them.
const MEDIA_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'last-modified', 'etag'];
const PART = /^[A-Za-z0-9_.-]{1,80}$/;

const iso = (ms: number) => new Date(ms).toISOString();
const timeOf = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : NaN);
const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const numberOf = (value: unknown): number | undefined => {
  const n = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(n) ? n : undefined;
};

/**
 * How long a recording ran, in seconds: from when Dispatcharr began it to when it ended (both kept
 * in its own clock's time, so their difference is right whatever its time zone), else its window.
 */
export function recordedLength(row: any): number | undefined {
  const props = row?.custom_properties ?? {};
  const naive = (value: unknown) => (typeof value === 'string' && value ? Date.parse(value.replace(' ', 'T').replace(/([+-]\d\d:\d\d|Z)$/, '') + 'Z') : NaN);
  const began = naive(props.started_at);
  const ended = naive(props.ended_at);
  if (began < ended) return (ended - began) / 1000;
  const start = timeOf(row?.start_time);
  const end = timeOf(row?.end_time);
  return start < end ? (end - start) / 1000 : undefined;
}

/** What Dispatcharr says of a recording cut short, in plain words. */
export function interruptedWords(reason: unknown): string {
  const why = textOf(reason);
  if (/^server_(shutdown|restarted)/.test(why)) return 'Dispatcharr restarted while it was recording';
  if (why === 'recording_deleted') return 'It was deleted while it recorded';
  if (why === 'hls_directory_removed') return 'Its files were removed while it recorded';
  if (why.startsWith('no_stream_data')) return "The channel couldn't be played (no stream, or no free connection)";
  if (why.startsWith('ffmpeg_outage_window_exhausted')) return 'The channel stopped sending';
  return 'It was cut short';
}

/** A series rule's id: the same for the same rule, since Dispatcharr keeps its rules without one. */
export function seriesIdOf(rule: { tvg_id?: unknown; title?: unknown; epg_source_id?: unknown }): number {
  const key = `${textOf(rule.tvg_id)}|${textOf(rule.title)}|${numberOf(rule.epg_source_id) ?? ''}`;
  return parseInt(createHash('sha256').update(key).digest('hex').slice(0, 12), 16);
}

/** Whether a series rule would have set a recording of this programme (title and guide). */
function ruleSets(rule: any, program: any, channelId: number): boolean {
  const title = textOf(rule.title);
  if (!title || textOf(rule.title_mode || 'exact') !== 'exact') return false;
  if (textOf(program?.title).toLowerCase() !== title.toLowerCase()) return false;
  if (numberOf(rule.channel_id) !== undefined && numberOf(rule.channel_id) !== channelId) return false;
  const tvg = textOf(rule.tvg_id);
  return !tvg || tvg === textOf(program?.tvg_id);
}

/** Where a recording is, read the way Dispatcharr's own DVR page reads it. */
export function stateOf(row: any, now: number): RecordingState {
  const status = textOf(row?.custom_properties?.status);
  if (status === 'completed') return 'completed';
  if (status === 'stopped') return 'stopped';
  if (status === 'interrupted' || status === 'failed') return 'interrupted';
  if (status === 'recording') return 'recording';
  const start = timeOf(row?.start_time);
  const end = timeOf(row?.end_time);
  if (now < start) return 'scheduled';
  if (now < end) return 'recording';
  return 'interrupted';
}

/**
 * Recording with Dispatcharr's own DVR, through the same calls its web app makes: a programme is
 * set with its guide details and Dispatcharr pads it, a series is a series rule then evaluated,
 * a recording cancelled before it starts is deleted, one under way is stopped, and its file is
 * read from Dispatcharr with the range the player asks for. Its recordings, rules and files are
 * Dispatcharr's: what is set here shows in Dispatcharr, and what is set there shows here.
 */
export class DispatcharrRecorder implements Recorder {
  readonly kind = 'dispatcharr' as const;
  private rows: { at: number; rows: any[] } | null = null;
  /** The recordings folder's last look, and one under way; kept ones missing from it, since when. */
  private folder: FolderLook | null = null;
  private looking: Promise<void> | null = null;
  private readonly misses = new Map<number, number>();
  private rowsLoading: Promise<any[]> | null = null;
  private dvr: { at: number; pre: number; post: number; zone: string; known: boolean } | null = null;
  private ruleRows: { at: number; rules: any[] } | null = null;
  private slotRows: { at: number; rules: any[] } | null = null;

  constructor(private readonly live: DispatcharrLive, private readonly now: () => number = Date.now) {}

  canRecord(channel: Pick<ChannelRef, 'type' | 'id'>): boolean {
    return channel.type === CHANNEL_TYPE && channel.id.startsWith(ID_PREFIX) && /^\d+$/.test(channel.id.slice(ID_PREFIX.length));
  }

  async padding(): Promise<{ pre: number; post: number }> {
    const { pre, post } = await this.dvrSettings();
    return { pre, post };
  }

  /**
   * Dispatcharr's padding (whole minutes, as it adds them) and its time zone, the one its repeating
   * schedules are kept in, from its settings; `known` says they could be read.
   */
  private async dvrSettings(): Promise<{ pre: number; post: number; zone: string; known: boolean }> {
    if (this.dvr && this.now() - this.dvr.at < PADDING_MS) return this.dvr;
    try {
      const settings = await this.live.client.list('/api/core/settings/');
      const valueOf = (key: string): any => {
        const value = settings.find((row) => row?.key === key)?.value;
        if (typeof value !== 'string') return value;
        try {
          return JSON.parse(value);
        } catch {
          return null;
        }
      };
      const dvr = valueOf('dvr_settings');
      const minutes = (value: unknown) => Math.max(0, Math.trunc(numberOf(value) ?? 0));
      // Unset, Dispatcharr's zone is UTC.
      const zone = textOf(valueOf('system_settings')?.time_zone) || 'UTC';
      if (!isTimeZone(zone)) logger.warn(`Dispatcharr's time zone (${zone.slice(0, 60)}) isn't one known here; UTC is used for its repeating recordings`);
      this.dvr = { at: this.now(), pre: minutes(dvr?.pre_offset_minutes) * 60, post: minutes(dvr?.post_offset_minutes) * 60, zone: isTimeZone(zone) ? zone : 'UTC', known: true };
    } catch {
      // Dispatcharr's settings need a login that may read them; without it, no padding is shown.
      this.dvr = { at: this.now(), pre: 0, post: 0, zone: 'UTC', known: false };
    }
    return this.dvr;
  }

  private async readRows(fresh = false): Promise<any[]> {
    if (!fresh && this.rows && this.now() - this.rows.at < LIST_MS) return this.rows.rows;
    this.rowsLoading ??= this.live.client.list('/api/channels/recordings/')
      .then((rows) => {
        this.rows = { at: this.now(), rows };
        return rows;
      })
      .catch((error: any) => {
        throw this.refused(error, 'read');
      })
      .finally(() => (this.rowsLoading = null));
    return this.rowsLoading;
  }

  private forget(): void {
    this.rows = null;
    this.ruleRows = null;
    this.slotRows = null;
  }

  private refused(error: any, doing: 'read' | 'record' | 'change'): Error {
    const status = error instanceof DispatcharrError ? error.status : undefined;
    if (status === 401 || status === 403) {
      return new RecorderError(doing === 'read' ? "Dispatcharr's login may not see its recordings" : "Dispatcharr's login may not record (it needs DVR access to manage recordings)", 403);
    }
    return error instanceof RecorderError ? error : new RecorderError(`Dispatcharr could not be reached for its recordings: ${error?.message || error}`, 502);
  }

  private channelRef(lineup: Lineup, id: number): ChannelRef | null {
    const channel = lineup.byMetaId.get(`${ID_PREFIX}${id}`);
    if (!channel) return null;
    return { type: CHANNEL_TYPE, id: channel.metaId, name: channel.name, ...(channel.number !== null ? { number: String(channel.number) } : {}) };
  }

  private entryOf(row: any, lineup: Lineup, rules: any[]): RecordingEntry | null {
    const id = numberOf(row?.id);
    const channelId = numberOf(row?.channel);
    if (id === undefined || channelId === undefined) return null;
    // Only the channels this server's Live TV shows (its groups, its XC login's channels).
    const channel = this.channelRef(lineup, channelId);
    const start = timeOf(row.start_time);
    const end = timeOf(row.end_time);
    if (!channel || !(start < end)) return null;
    const props = row.custom_properties && typeof row.custom_properties === 'object' ? row.custom_properties : {};
    const state = stateOf(row, this.now());
    const program = props.program && typeof props.program === 'object' ? props.program : null;
    const programme = programmeOf(program, props);
    // Set by a repeating schedule (a recurring rule), it's that one's; otherwise a series' whose title it is.
    const slotId = props.rule && typeof props.rule === 'object' && textOf(props.rule.type) === 'recurring' ? numberOf(props.rule.id) : undefined;
    const rule = slotId === undefined && program ? rules.find((r) => ruleSets(r, program, channelId)) : undefined;
    const size = numberOf(props.bytes_written);
    return {
      id,
      channel,
      ...(programme ? { programme } : {}),
      start,
      end,
      state,
      ...(rule ? { seriesId: seriesIdOf(rule) } : {}),
      ...(slotId !== undefined ? { slotId } : {}),
      playable: state !== 'scheduled' && (typeof props.file_url === 'string' || typeof props.output_file_url === 'string'),
      ...(size !== undefined ? { size } : {}),
      ...(state === 'interrupted' ? { error: props.interrupted_reason ? interruptedWords(props.interrupted_reason) : "It didn't record" } : {}),
    };
  }

  private async rules(): Promise<any[]> {
    if (this.ruleRows && this.now() - this.ruleRows.at < LIST_MS) return this.ruleRows.rules;
    try {
      const data = await this.live.client.get('/api/channels/series-rules/');
      const rules = Array.isArray(data?.rules) ? data.rules.filter((r: unknown) => r && typeof r === 'object') : [];
      this.ruleRows = { at: this.now(), rules };
      return rules;
    } catch (error: any) {
      throw this.refused(error, 'read');
    }
  }

  async list(): Promise<RecordingEntry[]> {
    const [rows, lineup, rules] = await Promise.all([this.readRows(), this.live.lineup(), this.rules().catch(() => [])]);
    const entries = rows
      .map((row) => this.entryOf(row, lineup, rules))
      .filter((entry): entry is RecordingEntry => entry !== null);
    // Where this server sees Dispatcharr's recordings folder, a finished one stays listed once
    // Dispatcharr's own record of it is gone (its channel deleted, and its recordings with it).
    const folder = dispatcharrRecordingsFolder();
    if (folder) {
      this.noteFinished(rows, entries);
      entries.push(...(await this.folderLook(rows, folder)).entries);
    }
    return entries.sort((a, b) => a.start - b.start || a.id - b.id);
  }

  /** Finished recordings noted as they're listed now (a look through the list does it). */
  async keepRecordings(): Promise<void> {
    if (dispatcharrRecordingsFolder()) await this.list();
  }

  /** Each finished recording kept as it's listed now, with its file's place, should its row go. */
  private noteFinished(rows: any[], entries: RecordingEntry[]): void {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const noted: KeptRecording[] = [];
    for (const row of rows) {
      const entry = byId.get(numberOf(row?.id) ?? -1);
      const props = row?.custom_properties && typeof row.custom_properties === 'object' ? row.custom_properties : {};
      const file = textOf(props.file_path);
      if (!entry || !file || entry.state === 'scheduled' || entry.state === 'recording') continue;
      const detected = props.comskip && typeof props.comskip === 'object' ? props.comskip : null;
      const list = path.posix.basename(textOf(detected?.edl));
      const edl = detected?.status === 'completed' && detected.mode === 'mark' && list ? path.posix.join(path.posix.dirname(file), list) : undefined;
      const length = recordedLength(row);
      noted.push({
        id: entry.id,
        channel: entry.channel,
        ...(entry.programme ? { programme: entry.programme } : {}),
        start: entry.start,
        end: entry.end,
        file,
        ...(edl ? { edl } : {}),
        ...(length !== undefined ? { length } : {}),
        state: entry.state,
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.seriesId !== undefined ? { seriesId: entry.seriesId } : {}),
        ...(entry.slotId !== undefined ? { slotId: entry.slotId } : {}),
      });
    }
    keptRecordings().setAll(this.kind, noted);
  }

  /**
   * What the recordings folder adds to the list: those kept whose row is gone, while their file is
   * there, and (where asked) files nothing lists. Looked at in the background at most once a
   * minute, off the request: the folder may be on a network share. Before its first look has an
   * answer, a list waits a moment for it, then goes without.
   */
  private async folderLook(rows: any[], folder: string): Promise<FolderLook> {
    const look = this.folder;
    const fresh = look && look.folder === folder && this.now() - look.at < FOLDER_LOOK_MS;
    if (!fresh) this.looking ??= this.lookThrough(rows, folder).finally(() => (this.looking = null));
    if (look && look.folder === folder) return look;
    return (await inTime(this.looking ?? Promise.resolve(undefined), FIRST_LOOK_MS)) ?? this.folder ?? { at: 0, folder, entries: [], files: new Map() };
  }

  private async lookThrough(rows: any[], folder: string): Promise<void> {
    const store = keptRecordings();
    const hidden = store.hidden();
    const root = await realFolder(folder);
    const entries: RecordingEntry[] = [];
    const files = new Map<number, string>();
    if (!root) {
      this.folder = { at: this.now(), folder, entries, files };
      return;
    }
    const listed = new Set(rows.map((row) => numberOf(row?.id)));
    const known = new Set<string>();
    for (const row of rows) {
      const file = textOf(row?.custom_properties?.file_path);
      const full = file ? await findInside(root, file) : null;
      if (full) known.add(full);
    }
    const empty = (await fsp.readdir(root).catch(() => [] as string[])).length === 0;
    for (const kept of store.all(this.kind)) {
      const full = await findInside(root, kept.file);
      if (full) known.add(full);
      if (listed.has(kept.id)) continue;
      if (!full) {
        // Its file gone from the folder (deleted there): forgotten once it's been gone a day, and
        // never while the folder looks empty (a share not mounted just now).
        const since = this.misses.get(kept.id) ?? this.now();
        this.misses.set(kept.id, since);
        if (!empty && this.now() - since > KEPT_MISSING_MS) {
          store.forget(this.kind, kept.id);
          this.misses.delete(kept.id);
        }
        continue;
      }
      this.misses.delete(kept.id);
      const stat = await fsp.stat(full).catch(() => null);
      if (!stat || hidden.has(signatureOf(root, full, stat))) continue;
      entries.push(keptEntry(kept, full, stat.size));
      files.set(kept.id, full);
    }
    if (dispatcharrListFound()) {
      for (const [id, found] of await this.foundIn(root, known, hidden)) {
        entries.push(found.entry);
        files.set(id, found.full);
      }
    }
    this.folder = { at: this.now(), folder, entries, files };
  }

  /**
   * Video files of the folder nothing lists, named after the file: big enough, unchanged for a
   * while, and not a part of a recording under way or left by ad detection's cutting.
   */
  private async foundIn(root: string, known: Set<string>, hidden: Set<string>): Promise<Map<number, { full: string; entry: RecordingEntry }>> {
    const found = new Map<number, { full: string; entry: RecordingEntry }>();
    let looked = 0;
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (depth > 6 || looked > FOUND_MAX_ENTRIES) return;
      const names = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      looked += names.length;
      // A recording under way is a playlist and its parts: none of them is a recording yet.
      if (names.some((d) => d.isFile() && d.name.endsWith('.m3u8'))) return;
      for (const d of names) {
        if (d.name.startsWith('.')) continue;
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          await visit(full, depth + 1);
          continue;
        }
        if (!d.isFile() || !VIDEO.test(d.name) || NOT_RECORDINGS.test(d.name) || known.has(full)) continue;
        const stat = await fsp.stat(full).catch(() => null);
        if (!stat || stat.size < FOUND_MIN_BYTES || this.now() - stat.mtimeMs < FOUND_SETTLED_MS) continue;
        if (hidden.has(signatureOf(root, full, stat))) continue;
        const relative = path.relative(root, full);
        const id = FOUND_ID_BASE + parseInt(createHash('sha1').update(relative).digest('hex').slice(0, 9), 16);
        const title = path.basename(full).replace(VIDEO, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Recording';
        // Its length isn't known from the file's dates (a remux's file is made as it ends): the
        // player reads it from the file.
        const at = stat.mtimeMs;
        found.set(id, {
          full,
          entry: {
            id,
            channel: { type: CHANNEL_TYPE, id: `${ID_PREFIX}0`, name: 'Recordings folder' },
            programme: { title, start: at, end: at },
            start: at,
            end: at,
            state: 'completed',
            playable: true,
            size: stat.size,
            container: path.extname(full).slice(1).toLowerCase(),
            kept: true,
          },
        });
      }
    };
    await visit(root, 0);
    return found;
  }

  /** A recording's file in the recordings folder, where it plays from there: its row gone. */
  private async localFileOf(id: number): Promise<string | null> {
    const folder = dispatcharrRecordingsFolder();
    if (!folder) return null;
    const rows = await this.readRows();
    if (rows.some((row) => numberOf(row?.id) === id)) return null;
    return (await this.folderLook(rows, folder)).files.get(id) ?? null;
  }

  async get(id: number): Promise<RecordingEntry | null> {
    return (await this.list()).find((entry) => entry.id === id) ?? null;
  }

  private dispatcharrChannel(lineup: Lineup, channel: Pick<ChannelRef, 'type' | 'id'>): DispatcharrChannel {
    const found = this.canRecord(channel) ? lineup.byMetaId.get(channel.id) : undefined;
    if (!found) throw new RecorderError("This channel isn't one of Dispatcharr's channels here", 400);
    return found;
  }

  async record(ask: RecordAsk): Promise<RecordingEntry> {
    const lineup = await this.live.lineup();
    const channel = this.dispatcharrChannel(lineup, ask.channel);
    const programme = ask.programme;
    let body: any;
    if (programme) {
      // Set already (here, in Dispatcharr's web app, or by a series rule) and still to come or under
      // way: that one is the answer. One that failed, or is over, isn't: recorded afresh. A window set
      // by hand with another name, or a repeating one's, starting then too isn't the programme.
      const same = (await this.readRows(true)).find((row) => numberOf(row?.channel) === channel.id
        && timeOf(row?.custom_properties?.program?.start_time) === programme.start
        && textOf(row?.custom_properties?.program?.title).toLowerCase() === programme.title.trim().toLowerCase());
      if (same) {
        const entry = this.entryOf(same, lineup, await this.rules().catch(() => []));
        if (entry && (entry.state === 'scheduled' || entry.state === 'recording')) return entry;
      }
      const guide = await this.live.guide.guideOf(channel, lineup).catch(() => null);
      // The programme as Dispatcharr's guide gives it to its own Record button, with its own times
      // (Dispatcharr adds its padding and keeps these as the programme's).
      body = {
        channel: channel.id,
        start_time: iso(programme.start),
        end_time: iso(programme.end),
        custom_properties: {
          program: {
            tvg_id: guide?.tvgId ?? '',
            title: programme.title,
            sub_title: programme.episodeTitle ?? '',
            description: programme.overview ?? '',
            start_time: iso(programme.start),
            end_time: iso(programme.end),
            ...(programme.season !== undefined ? { season: programme.season } : {}),
            ...(programme.episode !== undefined ? { episode: programme.episode } : {}),
            ...(programme.isNew !== undefined ? { is_new: programme.isNew } : {}),
            ...(programme.live !== undefined ? { is_live: programme.live } : {}),
            ...(guide?.sourceId !== null && guide?.sourceId !== undefined ? { epg_source_id: guide.sourceId } : {}),
          },
        },
      };
    } else {
      const start = Number(ask.start);
      const end = Number(ask.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new RecorderError('A recording needs a start before its end', 400);
      const name = textOf(ask.name);
      const dvr = name ? await this.dvrSettings() : null;
      const pre = (dvr?.pre ?? 0) * 1000;
      const post = (dvr?.post ?? 0) * 1000;
      if (dvr?.known && start + pre < end - post) {
        // Named, it goes as a programme of that name, so Dispatcharr's web app shows the name and it
        // comes back with it. Dispatcharr pads a programme, so the window sent is drawn in by its
        // padding, and what it records is the window asked for.
        body = {
          channel: channel.id,
          start_time: iso(start + pre),
          end_time: iso(end - post),
          custom_properties: { program: { title: name, description: '', start_time: iso(start), end_time: iso(end) } },
        };
      } else {
        // A window set by hand, as Dispatcharr's own form sets one: no programme, no padding. Named
        // but no longer than the padding (or with the padding unknown), it goes without its name.
        body = { channel: channel.id, start_time: iso(start), end_time: iso(end) };
      }
    }
    let answer;
    try {
      answer = await this.live.client.request('/api/channels/recordings/', { method: 'POST', json: body });
    } catch (error: any) {
      throw this.refused(error, 'record');
    }
    if (answer.status === 401 || answer.status === 403) throw this.refused(new DispatcharrError('refused', answer.status), 'record');
    if (answer.status < 200 || answer.status >= 300) throw new RecorderError(`Dispatcharr turned the recording down: ${reasonOf(answer.text)}`, 400);
    this.forget();
    const made = parseJson(answer.text);
    const entry = made ? this.entryOf(made, lineup, await this.rules().catch(() => [])) : null;
    if (!entry) throw new RecorderError("Dispatcharr's answer to the recording couldn't be read", 502);
    return entry;
  }

  private async change(path: string, method: 'POST' | 'DELETE', json?: unknown): Promise<{ status: number; text: string }> {
    let answer;
    try {
      answer = await this.live.client.request(path, { method, ...(json !== undefined ? { json } : {}) });
    } catch (error: any) {
      throw this.refused(error, 'change');
    }
    if (answer.status === 401 || answer.status === 403) throw this.refused(new DispatcharrError('refused', answer.status), 'change');
    this.forget();
    return answer;
  }

  async cancel(id: number): Promise<void> {
    const entry = await this.get(id);
    if (!entry) throw new RecorderError('No such recording', 404);
    if (entry.state === 'scheduled') {
      const answer = await this.change(`/api/channels/recordings/${id}/`, 'DELETE');
      if (answer.status >= 300 && answer.status !== 404) throw new RecorderError(`Dispatcharr didn't take the recording off: ${reasonOf(answer.text)}`, 502);
    } else if (entry.state === 'recording') {
      // Stopped as Dispatcharr's own Stop does: what has been recorded is kept and finished.
      const answer = await this.change(`/api/channels/recordings/${id}/stop/`, 'POST');
      if (answer.status >= 300 && answer.status !== 409) throw new RecorderError(`Dispatcharr didn't stop the recording: ${reasonOf(answer.text)}`, 502);
    }
  }

  async remove(id: number): Promise<void> {
    const entry = await this.get(id);
    if (!entry) throw new RecorderError('No such recording', 404);
    const folder = dispatcharrRecordingsFolder();
    if (entry.kept) {
      // Listed from the recordings folder, which this server only reads: not listed again. The
      // file stays in Dispatcharr's folder, to delete there.
      const full = await this.localFileOf(id);
      await this.hideFile(folder, full);
      keptRecordings().forget(this.kind, id);
      this.folder = null;
      return;
    }
    // Dispatcharr deletes its file after the recording, and may not (a file outside its folder, a
    // failed delete): its file isn't listed again, should it stay.
    const row = (await this.readRows()).find((r) => numberOf(r?.id) === id);
    const file = textOf(row?.custom_properties?.file_path);
    const root = folder ? await realFolder(folder) : null;
    const full = root && file ? await findInside(root, file) : null;
    // Dispatcharr's own Delete: the recording and its files.
    const answer = await this.change(`/api/channels/recordings/${id}/`, 'DELETE');
    if (answer.status >= 300 && answer.status !== 404) throw new RecorderError(`Dispatcharr didn't delete the recording: ${reasonOf(answer.text)}`, 502);
    await this.hideFile(folder, full);
    keptRecordings().forget(this.kind, id);
    this.folder = null;
  }

  /** A file of the recordings folder not to list again, by where it is and what it is. */
  private async hideFile(folder: string | undefined, full: string | null): Promise<void> {
    const root = folder ? await realFolder(folder) : null;
    const stat = root && full ? await fsp.stat(full).catch(() => null) : null;
    if (root && full && stat) keptRecordings().hide(signatureOf(root, full, stat));
  }

  private seriesOf(rule: any, lineup: Lineup): SeriesEntry | null {
    const title = textOf(rule.title);
    if (!title) return null;
    const pinned = numberOf(rule.channel_id);
    const tvg = textOf(rule.tvg_id);
    let channel: ChannelRef | null = pinned !== undefined ? this.channelRef(lineup, pinned) : null;
    // A rule on a guide (tvg id) rather than a channel: the first channel showing that guide.
    if (!channel && tvg) {
      const known = this.live.guide.knownTvgIds();
      const shown = lineup.channels.find((c) => c.epgDataId !== null && known.get(c.epgDataId) === tvg);
      if (shown) channel = this.channelRef(lineup, shown.id);
    }
    return {
      id: seriesIdOf(rule),
      title,
      ...(channel ? { channel } : {}),
      anyChannel: !tvg && pinned === undefined,
      newOnly: textOf(rule.mode) === 'new',
    };
  }

  async series(): Promise<SeriesEntry[]> {
    const [rules, lineup] = await Promise.all([this.rules(), this.live.lineup()]);
    return rules.map((rule) => this.seriesOf(rule, lineup)).filter((entry): entry is SeriesEntry => entry !== null);
  }

  async addSeries(ask: SeriesAsk): Promise<SeriesEntry> {
    const lineup = await this.live.lineup();
    const channel = this.dispatcharrChannel(lineup, ask.channel);
    const guide = ask.anyChannel ? null : await this.live.guide.guideOf(channel, lineup).catch(() => null);
    // As Dispatcharr's own Record Series sends it: the programme's guide and title, then the rules
    // for that guide evaluated, which sets the recordings (on the lowest-numbered channel showing
    // that guide). On any channel, the title alone. Pinned, or without a guide, the channel goes too.
    const body: any = { tvg_id: guide?.tvgId ?? '', mode: ask.newOnly ? 'new' : 'all', title: ask.programme.title };
    if (!ask.anyChannel && (!guide || ask.pinned)) body.channel_id = channel.id;
    if (guide?.sourceId !== null && guide?.sourceId !== undefined) body.epg_source_id = guide.sourceId;
    const answer = await this.change('/api/channels/series-rules/', 'POST', body);
    if (answer.status < 200 || answer.status >= 300) throw new RecorderError(`Dispatcharr turned the series down: ${reasonOf(answer.text)}`, 400);
    const evaluated = await this.change('/api/channels/series-rules/evaluate/', 'POST', body.tvg_id ? { tvg_id: body.tvg_id } : {});
    if (evaluated.status >= 300) throw new RecorderError(`Dispatcharr kept the series but didn't set its recordings: ${reasonOf(evaluated.text)}`, 502);
    const rules: any[] = parseJson(answer.text)?.rules ?? (await this.rules());
    const id = seriesIdOf(body);
    const rule = rules.find((r) => seriesIdOf(r) === id) ?? body;
    return this.seriesOf(rule, lineup) as SeriesEntry;
  }

  async removeSeries(id: number): Promise<void> {
    const rule = (await this.rules()).find((r) => seriesIdOf(r) === id);
    if (!rule) throw new RecorderError('No such series', 404);
    const query = new URLSearchParams({ tvg_id: textOf(rule.tvg_id), title: textOf(rule.title) });
    const source = numberOf(rule.epg_source_id);
    if (source !== undefined) query.set('epg_source_id', String(source));
    // Dispatcharr's own Delete: the rule, and its recordings that haven't started.
    const answer = await this.change(`/api/channels/series-rules/?${query}`, 'DELETE');
    if (answer.status >= 300 && answer.status !== 404) throw new RecorderError(`Dispatcharr didn't delete the series: ${reasonOf(answer.text)}`, 502);
  }

  private async slotRules(): Promise<any[]> {
    if (this.slotRows && this.now() - this.slotRows.at < LIST_MS) return this.slotRows.rules;
    try {
      const rules = (await this.live.client.list('/api/channels/recurring-rules/')).filter((r: unknown) => r && typeof r === 'object');
      this.slotRows = { at: this.now(), rules };
      return rules;
    } catch (error: any) {
      throw this.refused(error, 'read');
    }
  }

  /** A recurring rule as a repeating schedule, on one of this server's channels; null on any other. */
  private slotOf(rule: any, lineup: Lineup, zone: string): SlotEntry | null {
    const id = numberOf(rule?.id);
    const channelId = numberOf(rule?.channel);
    if (id === undefined || channelId === undefined) return null;
    const channel = this.channelRef(lineup, channelId);
    const repeat = readRepeat(rule);
    if (!channel || !repeat) return null;
    return {
      id,
      name: textOf(rule.name) || channel.name,
      channel,
      days: repeat.days,
      start: timeText(repeat.start),
      end: timeText(repeat.end),
      from: repeat.from !== null ? dayText(repeat.from) : null,
      until: repeat.until !== null ? dayText(repeat.until) : null,
      timeZone: zone,
      next: nextOf(repeat, zone, this.now()),
      last: lastOf(repeat, zone),
    };
  }

  /** Dispatcharr's repeating schedules (its recurring rules) that are on, on this server's channels. */
  async slots(): Promise<SlotEntry[]> {
    const [rules, lineup, dvr] = await Promise.all([this.slotRules(), this.live.lineup(), this.dvrSettings()]);
    return rules
      .filter((rule) => rule.enabled !== false)
      .map((rule) => this.slotOf(rule, lineup, dvr.zone))
      .filter((entry): entry is SlotEntry => entry !== null);
  }

  /**
   * A recurring rule, as Dispatcharr's own form sets one: the channel, weekdays, times of day and
   * first and last days, in Dispatcharr's time zone. Dispatcharr then sets every recording it makes
   * up to the last day.
   */
  async addSlot(ask: SlotAsk): Promise<SlotEntry> {
    const lineup = await this.live.lineup();
    const channel = this.dispatcharrChannel(lineup, ask.channel);
    const dvr = await this.dvrSettings();
    if (!dvr.known) throw new RecorderError("Dispatcharr's time zone couldn't be read, so a repeating recording can't be set (its login needs to read Dispatcharr's settings)", 502);
    const rule = repeatRuleOf(ask, dvr.zone, this.now());
    const body = { channel: channel.id, name: textOf(ask.name).slice(0, 255), ...rule, enabled: true };
    const answer = await this.change('/api/channels/recurring-rules/', 'POST', body);
    if (answer.status < 200 || answer.status >= 300) throw new RecorderError(`Dispatcharr turned the repeating recording down: ${reasonOf(answer.text)}`, 400);
    const made = parseJson(answer.text);
    const entry = made ? this.slotOf(made, lineup, dvr.zone) : null;
    if (!entry) throw new RecorderError("Dispatcharr's answer to the repeating recording couldn't be read", 502);
    return entry;
  }

  async removeSlot(id: number): Promise<void> {
    const [rules, lineup] = await Promise.all([this.slotRules(), this.live.lineup()]);
    const rule = rules.find((r) => numberOf(r.id) === id);
    if (!rule || !this.channelRef(lineup, numberOf(rule.channel) ?? -1)) throw new RecorderError('No such series', 404);
    // Dispatcharr's own Delete: the rule, and its recordings that haven't started.
    const answer = await this.change(`/api/channels/recurring-rules/${id}/`, 'DELETE');
    if (answer.status >= 300 && answer.status !== 404) throw new RecorderError(`Dispatcharr didn't delete the repeating recording: ${reasonOf(answer.text)}`, 502);
  }

  /**
   * The ads Dispatcharr's commercial detection marked in a finished recording, in its Mark mode:
   * the edit list it writes beside the file, read from where this server sees Dispatcharr's
   * recordings folder. In its Cut mode the ads are gone from the file, and there's nothing to mark.
   */
  async adBreaks(id: number): Promise<AdBreak[]> {
    const folder = dispatcharrRecordingsFolder();
    if (!folder) return [];
    const row = (await this.readRows()).find((r) => numberOf(r?.id) === id);
    // One kept once its row went: its edit list, as it was noted.
    const kept = row ? undefined : keptRecordings().get(this.kind, id);
    if (kept) return kept.edl ? believable(readAdMarks(folder, kept.edl) ?? [], kept.length ?? (kept.end - kept.start) / 1000) : [];
    const props = row?.custom_properties && typeof row.custom_properties === 'object' ? row.custom_properties : {};
    const detected = props.comskip && typeof props.comskip === 'object' ? props.comskip : null;
    const file = textOf(props.file_path);
    const list = path.posix.basename(textOf(detected?.edl));
    if (!detected || detected.status !== 'completed' || detected.mode !== 'mark' || !file || !list) return [];
    return believable(readAdMarks(folder, path.posix.join(path.posix.dirname(file), list)) ?? [], recordedLength(row));
  }

  async open(id: number, { range, path }: { range?: string; path?: string }): Promise<MediaAnswer | null> {
    if (path !== undefined) return this.openPart(id, path);
    const local = await this.localFileOf(id);
    if (local) return fileAnswer(local, range);
    const res = await this.live.client.open(`/api/channels/recordings/${id}/file/`, range ? { range } : {});
    const status = res.statusCode ?? 502;
    // Still recording: Dispatcharr points at the playlist that plays it as it grows.
    if (status >= 300 && status < 400) {
      res.resume();
      return /\/hls\//.test(String(res.headers.location ?? '')) ? { status: 302, headers: {}, redirect: 'hls/index.m3u8' } : null;
    }
    if (status === 404 || status === 403 || status === 401) {
      res.resume();
      return null;
    }
    return { status, headers: pickHeaders(res.headers), body: res };
  }

  private async openPart(id: number, path: string): Promise<MediaAnswer | null> {
    const name = path.replace(/^hls\//, '');
    if (!PART.test(name) || name.startsWith('.')) return null;
    const res = await this.live.client.open(`/api/channels/recordings/${id}/hls/${name}`);
    const status = res.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      res.resume();
      // Finished meanwhile: the file plays instead.
      return /\/file\/?/.test(String(res.headers.location ?? '')) ? { status: 302, headers: {}, redirect: '' } : null;
    }
    if (status >= 400) {
      res.resume();
      return null;
    }
    if (!name.endsWith('.m3u8')) return { status, headers: pickHeaders(res.headers), body: res };
    // The playlist names its parts by Dispatcharr's own address; here they are read through this server.
    const text = await readText(res);
    const lines = text.split(/\r?\n/).map((line) => {
      if (!line || line.startsWith('#')) return line;
      const file = line.split('?')[0].split('/').pop() ?? '';
      return PART.test(file) ? file : '';
    });
    const body = lines.join('\n');
    return {
      status: 200,
      headers: { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-cache', 'content-length': String(Buffer.byteLength(body)) },
      body: Readable.from([body]),
    };
  }

  async close(): Promise<void> {
    this.forget();
  }
}

function programmeOf(program: any, props: any): ProgrammeInfo | undefined {
  if (!program) return undefined;
  const title = textOf(program.title);
  const start = timeOf(program.start_time);
  const end = timeOf(program.end_time);
  if (!title || !(start < end)) return undefined;
  const season = numberOf(program.season ?? props.season);
  const episode = numberOf(program.episode ?? props.episode);
  return {
    title,
    start,
    end,
    ...(textOf(program.sub_title) ? { episodeTitle: textOf(program.sub_title) } : {}),
    ...(textOf(program.description) ? { overview: textOf(program.description) } : {}),
    ...(season !== undefined ? { season } : {}),
    ...(episode !== undefined ? { episode } : {}),
    ...(typeof program.is_new === 'boolean' ? { isNew: program.is_new } : {}),
    ...(typeof program.is_live === 'boolean' ? { live: program.is_live } : {}),
  };
}

function pickHeaders(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of MEDIA_HEADERS) {
    const value = headers[name];
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}

function readText(res: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    res.on('data', (chunk: Buffer) => {
      total += chunk.length;
      // A playlist of a very long recording is still small; past this it isn't one.
      if (total > 8 * 1024 * 1024) res.destroy(new Error('the playlist is too large'));
      else chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Dispatcharr's own words for a refusal (`{"error": …}` or a field's errors), short. */
function reasonOf(text: string): string {
  const data = parseJson(text);
  const said = data?.error ?? data?.detail ?? (data && typeof data === 'object' ? Object.values(data).flat().find((v) => typeof v === 'string') : undefined);
  return typeof said === 'string' && said.trim() ? said.trim().slice(0, 200) : 'no reason given';
}

/** A kept recording as it's listed again, playing from its file. */
function keptEntry(kept: KeptRecording, full: string, size: number): RecordingEntry {
  return {
    id: kept.id,
    channel: kept.channel,
    ...(kept.programme ? { programme: kept.programme } : {}),
    start: kept.start,
    end: kept.end,
    state: kept.state === 'stopped' || kept.state === 'interrupted' ? kept.state : 'completed',
    playable: true,
    size,
    ...(kept.error ? { error: kept.error } : {}),
    ...(kept.seriesId !== undefined ? { seriesId: kept.seriesId } : {}),
    ...(kept.slotId !== undefined ? { slotId: kept.slotId } : {}),
    container: path.extname(full).slice(1).toLowerCase(),
    kept: true,
  };
}

/** The recordings folder, by its real path; null where it can't be read. */
async function realFolder(folder: string): Promise<string | null> {
  try {
    const real = await fsp.realpath(folder);
    return (await fsp.stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * A file the recorder names by its own path, found inside the folder: the longest end of the path
 * that's there, by its real path (one that leads out of the folder, through a link, isn't).
 */
async function findInside(root: string, recorderPath: string): Promise<string | null> {
  const parts = recorderPath.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some((part) => part === '..' || part === '.')) return null;
  for (let i = 0; i < parts.length; i++) {
    const candidate = path.join(root, ...parts.slice(i));
    try {
      const real = await fsp.realpath(candidate);
      if (real.startsWith(root + path.sep) && (await fsp.stat(real)).isFile()) return real;
    } catch {
      // not here; a shorter end of the path next
    }
  }
  return null;
}

/** A file as it's hidden: where it is in the folder, its size and when it last changed. */
function signatureOf(root: string, full: string, stat: fs.Stats): string {
  return `${path.relative(root, full)}|${stat.size}|${Math.round(stat.mtimeMs)}`;
}

/** A file of the recordings folder as an answer, with the range a player asks for. */
function fileAnswer(full: string, header: string | undefined): MediaAnswer | null {
  let size: number;
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  const ext = path.extname(full).toLowerCase();
  const type = ext === '.mkv' ? 'video/x-matroska' : ext === '.mp4' || ext === '.m4v' ? 'video/mp4' : 'video/mp2t';
  const headers: Record<string, string> = { 'content-type': type, 'accept-ranges': 'bytes' };
  const range = byteRange(header, size);
  if (range === 'unsatisfiable') return { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } };
  if (!range) {
    const body = size ? fs.createReadStream(full, { start: 0, end: size - 1 }) : Readable.from([]);
    return { status: 200, headers: { ...headers, 'content-length': String(size) }, body };
  }
  return {
    status: 206,
    headers: { ...headers, 'content-length': String(range.end - range.start + 1), 'content-range': `bytes ${range.start}-${range.end}/${size}` },
    body: fs.createReadStream(full, { start: range.start, end: range.end }),
  };
}
