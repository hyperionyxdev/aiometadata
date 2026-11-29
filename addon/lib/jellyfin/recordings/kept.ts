// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import fs from 'fs';
import path from 'path';
import consola from 'consola';
import type { ChannelRef, ProgrammeInfo, RecordingState } from './types';

const logger = consola.withTag('JellyfinRecordings');

/** A finished recording as it was listed: enough to list it, and find its file, once its row is gone. */
export interface KeptRecording {
  id: number;
  channel: ChannelRef;
  programme?: ProgrammeInfo;
  start: number;
  end: number;
  /** The file, by the recorder's own path to it (as its container sees it). */
  file: string;
  /** Its ad marks' edit list, by the recorder's own path, where one was written. */
  edl?: string;
  /** Seconds recorded, where the recorder said. */
  length?: number;
  state?: RecordingState;
  error?: string;
  seriesId?: number;
  slotId?: number;
}

interface Stored {
  recordings: Record<string, KeptRecording>;
  /** Files of the recordings folder deleted from the apps (the folder is read-only here), by where each is, its size and when it changed. */
  hidden: string[];
}

const isKept = (value: any): value is KeptRecording =>
  !!value && typeof value === 'object' && Number.isSafeInteger(value.id) && typeof value.file === 'string' && value.file.length > 0
  && Number.isFinite(value.start) && Number.isFinite(value.end)
  && !!value.channel && typeof value.channel.id === 'string' && typeof value.channel.name === 'string' && typeof value.channel.type === 'string';

/**
 * Finished recordings as they were listed, kept so they still are once the recorder's own record of
 * them is gone. A sports tool deletes a game's channel after the game, and Dispatcharr deletes a
 * channel's recordings with it; the file stays in its recordings folder, listed nowhere. Kept in a
 * file beside the server's data (`addon/data`), as who set each recording is.
 */
export class KeptRecordings {
  private data: Stored | null = null;
  /** Its file couldn't be read just now (not that it's broken): nothing is written over it. */
  private unreadable = false;

  constructor(private readonly file: string) {}

  private read(): Stored {
    if (this.data) return this.data;
    let stored: Stored = { recordings: {}, hidden: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const recordings: Record<string, KeptRecording> = {};
      for (const [key, value] of Object.entries(parsed?.recordings && typeof parsed.recordings === 'object' ? parsed.recordings : {})) {
        if (isKept(value)) recordings[key] = value;
      }
      stored = { recordings, hidden: Array.isArray(parsed?.hidden) ? parsed.hidden.filter((h: unknown) => typeof h === 'string') : [] };
    } catch (error: any) {
      if (error instanceof SyntaxError) {
        // Broken: set aside rather than written over, what it held may still be wanted.
        logger.warn(`The finished recordings kept couldn't be read; set aside and started afresh: ${error.message}`);
        try {
          fs.renameSync(this.file, `${this.file}.unreadable-${Date.now()}`);
        } catch {
          // nothing to set aside
        }
      } else if (error?.code !== 'ENOENT') {
        // Not readable just now (permissions, too many files open): read again next time, and
        // nothing written meanwhile.
        logger.warn(`The finished recordings kept couldn't be read just now: ${error?.message || error}`);
        this.unreadable = true;
        return stored;
      }
    }
    this.unreadable = false;
    this.data = stored;
    return stored;
  }

  private write(): void {
    const data = this.read();
    if (this.unreadable) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(data));
      fs.renameSync(temporary, this.file);
    } catch (error: any) {
      logger.warn(`A finished recording couldn't be kept: ${error?.message || error}`);
    }
  }

  private static key(recorder: string, id: number): string {
    return `${recorder}:${id}`;
  }

  get(recorder: string, id: number): KeptRecording | undefined {
    return this.read().recordings[KeptRecordings.key(recorder, id)];
  }

  all(recorder: string): KeptRecording[] {
    const prefix = `${recorder}:`;
    return Object.entries(this.read().recordings).filter(([key]) => key.startsWith(prefix)).map(([, kept]) => kept);
  }

  /** Each kept as listed now, in one write, and only where one changed. */
  setAll(recorder: string, list: KeptRecording[]): void {
    const recordings = this.read().recordings;
    let changed = false;
    for (const kept of list) {
      const key = KeptRecordings.key(recorder, kept.id);
      if (JSON.stringify(recordings[key]) === JSON.stringify(kept)) continue;
      recordings[key] = kept;
      changed = true;
    }
    if (changed) this.write();
  }

  forget(recorder: string, id: number): void {
    const key = KeptRecordings.key(recorder, id);
    const recordings = this.read().recordings;
    if (!(key in recordings)) return;
    delete recordings[key];
    this.write();
  }

  /** A file of the recordings folder not to list again (deleted from the apps), by its signature. */
  hide(signature: string): void {
    const data = this.read();
    if (data.hidden.includes(signature)) return;
    // The newest kept; very old ones let go (their files long deleted, or written over since).
    data.hidden = [...data.hidden, signature].slice(-2000);
    this.write();
  }

  hidden(): Set<string> {
    return new Set(this.read().hidden);
  }
}

let shared: KeptRecordings | null = null;

export function keptRecordings(): KeptRecordings {
  if (!shared) shared = new KeptRecordings(path.resolve('addon/data/recordings-kept.json'));
  return shared;
}

/** A store of one's own (tests), or the server's file again with null. */
export function useKeptRecordings(store: KeptRecordings | null): void {
  shared = store;
}
