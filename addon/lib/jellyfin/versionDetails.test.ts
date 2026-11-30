// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
//
// What a client's version picker reads off each version: the fields the stream addon parsed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { versionDetails } from './versionDetails';

test('a version carries its languages, channels, editions and how it is served', () => {
  const details = versionDetails({
    behaviorHints: { videoSize: 4020000000, filename: 'Film.2013.1080p.WEB-DL.mkv' },
    streamData: {
      type: 'usenet', library: false, indexer: 'An Indexer', age: '82d', duration: 8760000, bitrate: 11400000,
      service: { id: 'torbox', cached: true },
      parsedFile: {
        resolution: '1080p', quality: 'WEB-DL', encode: 'AVC', audioTags: ['Atmos', 'DD+'], audioChannels: ['5.1'],
        languages: ['English', 'Unknown', ' '], editions: ['Extended'], releaseGroup: 'FLUX',
      },
    },
  });
  assert.deepEqual(details.languages, ['English']);
  assert.deepEqual(details.audioChannels, ['5.1']);
  assert.deepEqual(details.editions, ['Extended']);
  assert.equal(details.streamType, 'usenet');
  assert.equal(details.library, undefined);
  assert.equal(details.indexer, 'An Indexer');
  assert.equal(details.age, '82d');
  assert.equal(details.durationMs, 8760000);
  assert.equal(details.bitrate, 11400000);
  assert.equal(details.cached, true);
});

test('a library version says so, and what is missing stays out', () => {
  const details = versionDetails({ streamData: { library: true, duration: 0, bitrate: 'n/a', parsedFile: { edition: "Director's Cut" } } });
  assert.equal(details.library, true);
  assert.deepEqual(details.editions, ["Director's Cut"]);
  for (const key of ['durationMs', 'bitrate', 'languages', 'audioChannels', 'streamType', 'indexer', 'age']) {
    assert.equal(key in details, false, key);
  }
});

test('an age given in hours since upload is passed along as hours', () => {
  const details = versionDetails({ streamData: { age: 1968, duration: 5820000 } });
  assert.equal(details.ageHours, 1968);
  assert.equal('age' in details, false);
  assert.equal(details.durationMs, 5820000);
});

test('with no bitrate from the addon, it is the size over the length', () => {
  const details = versionDetails({ streamData: { size: 4020000000, duration: 5820000 } });
  assert.equal(details.bitrate, Math.round((4020000000 * 8) / 5820));
  assert.equal(versionDetails({ streamData: { size: 4020000000, duration: 5820000, bitrate: 9000000 } }).bitrate, 9000000);
  assert.equal('bitrate' in versionDetails({ streamData: { size: 4020000000 } }), false);
});
