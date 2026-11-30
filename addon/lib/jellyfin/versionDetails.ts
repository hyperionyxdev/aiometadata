// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() && !/^unknown$/i.test(value.trim()) ? value.trim() : undefined;
const texts = (value: unknown): string[] | undefined => {
  const list = Array.isArray(value) ? value.map(text).filter((v): v is string => !!v) : [];
  return list.length ? list : undefined;
};

const positive = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * The version as the addon parsed it, in the fields a client's version picker reads off each
 * version's `aiostreams` object: its resolution, quality, encode, picture and sound tags, size,
 * release group, debrid service and whether that service has it ready; its languages, audio
 * channels and editions; how it is served (`streamType`: usenet, debrid, http…, and `library`),
 * the indexer it came from, its age (`ageHours`, or as the addon words it), length (`durationMs`)
 * and bitrate (bits a second), where the addon gives one. Absent
 * fields stay absent.
 */
export function versionDetails(stream: any): Record<string, unknown> {
  const data = stream?.streamData && typeof stream.streamData === 'object' ? stream.streamData : {};
  const parsed = data.parsedFile && typeof data.parsedFile === 'object' ? data.parsedFile : {};
  const size = Number(data.size ?? stream?.behaviorHints?.videoSize);
  const service = typeof data.service === 'string' ? data.service : data.service?.id;
  const editions = texts(parsed.editions) ?? (text(parsed.edition) ? [text(parsed.edition) as string] : undefined);
  const entries: Record<string, unknown> = {
    addon: text(typeof data.addon === 'string' ? data.addon : data.addon?.name),
    service: text(service),
    cached: typeof data.service?.cached === 'boolean' ? data.service.cached : undefined,
    resolution: text(parsed.resolution),
    quality: text(parsed.quality),
    encode: text(parsed.encode),
    visualTags: texts(parsed.visualTags),
    audioTags: texts(parsed.audioTags),
    releaseGroup: text(parsed.releaseGroup),
    size: Number.isFinite(size) && size > 0 ? size : undefined,
    filename: text(data.filename ?? stream?.behaviorHints?.filename),
    languages: texts(parsed.languages),
    audioChannels: texts(parsed.audioChannels),
    editions,
    streamType: text(data.type),
    library: data.library === true ? true : undefined,
    indexer: text(data.indexer),
    age: typeof data.age === 'string' ? text(data.age) : undefined,
    // The stream addon gives its age as hours since upload.
    ageHours: typeof data.age === 'number' && Number.isFinite(data.age) && data.age >= 0 ? data.age : undefined,
    durationMs: positive(data.duration),
    // The addon's own bitrate, else the file's size over its length (bits a second).
    bitrate: positive(data.bitrate) ?? (positive(size) && positive(data.duration) ? Math.round((size * 8) / (Number(data.duration) / 1000)) : undefined),
  };
  return Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));
}
