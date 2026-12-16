const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

function loadApp(overrides = {}) {
  const frames = new Map();
  const timers = new Map();
  const local = new Map();
  let nextId = 1;
  let now = 1000;
  const document = {
    visibilityState: 'visible',
    documentElement: { setAttribute() {} },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    ...overrides.document
  };
  const window = {
    addEventListener() {},
    setInterval(callback) { const id = nextId++; timers.set(id, callback); return id; },
    clearInterval(id) { timers.delete(id); }
  };
  const context = vm.createContext({
    window, document, console,
    localStorage: { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value) },
    performance: { now: () => now },
    requestAnimationFrame(callback) { const id = nextId++; frames.set(id, callback); return id; },
    clearInterval: window.clearInterval,
    setTimeout, clearTimeout,
    ...overrides.globals
  });
  for (const [path, name] of [
    ['www/js/backup-progress.js', 'BackupProgress'],
    ['www/js/storage.js', 'StorageManager'],
    ['www/js/audio-player.js', 'AudioPlayer'],
    ['www/js/native-storage.js', 'NativeMusicStorage']
  ]) {
    vm.runInContext(read(path).replace(/^import .*;$/gm, '').replace('export class ', 'class ') + `\nglobalThis.${name} = ${name};`, context);
  }
  vm.runInContext(read('www/js/utils.js').replace(/export function /g, 'function '), context);
  const source = overrides.source || read('www/js/app.js');
  vm.runInContext(source.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];$/gm, '') + '\nglobalThis.App = App;', context);
  const browse = read('www/js/browse.js').replace(/^import .*;$/gm, '').replaceAll('export function ', 'function ');
  vm.runInContext(`(() => { ${browse}\nglobalThis.browseItems = browseItems; })();`, context);
  const app = new context.App();
  window.app = app;
  return {
    app, context, window, document, frames, timers, local,
    advance(ms) { now += ms; },
    flushFrames() { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); }
  };
}

test('playlist lookup preserves order, duplicates, missing IDs and refreshed metadata', () => {
  const { app } = loadApp();
  const first = { id: 'a', title: 'first' };
  const second = { id: 'b', title: 'second' };
  app.state.tracks = [first, second, { id: 'a', title: 'duplicate' }];
  const playlist = { trackIds: ['b', 'missing', 'a', 'b'] };
  assert.deepEqual(app.getTracksForPlaylist(playlist), [second, first, second]);
  app.state.tracks.push({ id: 'c' });
  assert.equal(app.getTrackById('c').id, 'c');
  app.state.tracks = [{ id: 'a', title: 'updated' }];
  assert.equal(app.getTrackById('a').title, 'updated');
  assert.equal(app.getTrackById('b'), undefined);
  app.state.tracks = [];
  assert.equal(app.getTrackById('a'), undefined);
});

test('both players reflect committed playlist membership even when the playback context is stale', async () => {
  const buttons = Array.from({ length: 2 }, () => ({
    setAttribute(key, value) { this[key] = value; },
    querySelector() { return this; }
  }));
  const { app } = loadApp({ document: { querySelectorAll: selector => selector === '.save-track' ? buttons : [] } });
  const first = { id: 'a', trackIds: ['song'] };
  const second = { id: 'b', trackIds: ['song', 'other'] };
  app.state.playlists = [first, second];
  app.state.currentTrackId = 'song';
  app.state.playbackContext = { ...first, type: 'playlist' };
  app.storage.savePlaylist = async () => {};
  function expectSaved(saved) {
    for (const button of buttons) {
      assert.equal(button['aria-pressed'], String(saved));
      assert.equal(button.href, saved ? '#icon-saved' : '#icon-add-circle');
    }
  }
  app.updateTrackSaveButtons();
  expectSaved(true);
  await app.savePlaylistTracks(first, []);
  expectSaved(true);
  await app.savePlaylistTracks(second, ['other']);
  expectSaved(false);
  app.storage.savePlaylist = async () => { throw new Error('storage failed'); };
  await assert.rejects(app.savePlaylistTracks(first, ['song']), /storage failed/);
  expectSaved(false);
  app.updateTrackSaveButtons('other');
  expectSaved(true);
});

test('playlist covers follow song order, skip duplicate artwork, and respect explicit positions and full images', () => {
  const { app } = loadApp();
  app.state.tracks = [
    { id: '1', album: 'One', artworkData: 'red' },
    { id: '2', album: 'One', artworkData: 'red' },
    { id: '3', album: 'Two', artworkData: 'green' },
    { id: '4', album: 'Three', artworkData: 'blue' },
    { id: '5', album: 'Four', artworkData: 'yellow' },
    { id: '6', album: 'Five', artworkData: 'purple' }
  ];
  const playlist = { trackIds: ['missing', '2', '1', '3', '4', '5', '6'] };
  const sources = item => [...app.playlistCoverMarkup(item).matchAll(/src="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(sources(playlist), ['red', 'green', 'blue', 'yellow']);
  assert.deepEqual(sources({ ...playlist, trackIds: ['5', '4', '3', '1'] }), ['yellow', 'blue', 'green', 'red']);
  assert.deepEqual(sources({ trackIds: ['3', '4'] }), ['green']);
  assert.match(app.playlistCoverMarkup({ trackIds: [] }), /queue_music/);
  assert.deepEqual(sources({ ...playlist, coverTiles: ['', 'custom', '', 'other'] }), ['red', 'custom', 'blue', 'other']);
  assert.deepEqual(sources({ trackIds: [], coverTiles: ['', '', 'custom', ''] }), ['custom']);
  assert.deepEqual(sources({ ...playlist, coverTiles: ['custom'], coverData: 'full' }), ['full']);
});

test('playlist artwork only fades after reaching its minimum size', () => {
  const { app } = loadApp();
  const properties = new Map();
  const style = { setProperty: (name, value) => properties.set(name, value) };
  let heroTop = 0;
  const rect = { top: 0, bottom: 60, height: 60, right: 0 };
  const box = { getBoundingClientRect: () => rect };
  app._collectionDetail = {
    view: { style },
    navigation: { ...box, style, classList: { add() {} } },
    actions: box, more: {}, playAnchor: box,
    cover: { getBoundingClientRect: () => ({ top: heroTop }) },
    artwork: { offsetHeight: 200 },
    title: { firstElementChild: box },
    searchAboveCover: {}
  };
  const scroll = offset => {
    heroTop = -offset;
    app.updateCollectionDetailScroll();
    return ['--playlist-cover-scale', '--detail-cover-progress']
      .map(name => Math.round(Number(properties.get(name)) * 100) / 100);
  };
  assert.deepEqual(scroll(64), [.68, 0]);
  assert.deepEqual(scroll(128), [.36, 0]);
  assert.deepEqual(scroll(164), [.36, .5]);
  assert.deepEqual(scroll(200), [.36, 1]);
  assert.deepEqual(scroll(0), [1, 0]);
});

test('home playback indicator follows the active collection when a queued song has a different artist', () => {
  function artistCard(name) {
    const classes = new Set();
    return {
      classes,
      dataset: { homeContextType: 'artist', homeContextId: `artist:${name}` },
      classList: { toggle(key, enabled) { if (enabled) classes.add(key); else classes.delete(key); } },
      setAttribute() {},
      removeAttribute() {}
    };
  }

  const source = artistCard('Source');
  const queued = artistCard('Guest');
  const { app } = loadApp({ document: { querySelectorAll: () => [source, queued] } });
  app.state.tracks = [{ id: 'track', artist: 'Guest' }];
  app.state.currentTrackId = 'track';
  app.state.playbackContext = { type: 'artist', id: 'artist:Source', name: 'Source' };
  app.state.isPlaying = true;
  app.updateHomeNowPlayingIndicators();
  assert.deepEqual([...source.classes], ['is-context-active', 'is-now-playing']);
  assert.equal(queued.classes.size, 0);

  app.state.isPlaying = false;
  app.updateHomeNowPlayingIndicators();
  assert.deepEqual([...source.classes], ['is-context-active']);

  app.state.playbackContext = { type: 'artist', name: 'Guest' };
  app.updateHomeNowPlayingIndicators();
  assert.equal(source.classes.size, 0);
  assert.deepEqual([...queued.classes], ['is-context-active']);
});

test('detail track highlights follow both the song and its playback source', () => {
  const { app } = loadApp();
  const highlight = (id, contextType, contextId) => {
    const flags = {};
    app.updateTrackRowHighlight({
      dataset: { id, contextType, contextId },
      classList: { toggle(key, value) { flags[key] = value; } }
    });
    return [flags.playing, flags['wave-running']];
  };
  app.state.currentTrackId = 'song';
  app.state.isPlaying = true;
  for (const source of ['playlist', 'album', 'artist']) {
    app.state.playbackContext = { type: source, id: 'source' };
    for (const type of ['playlist', 'album', 'artist']) {
      assert.deepEqual(highlight('song', type, 'source'), [type === source, type === source]);
    }
    assert.deepEqual(highlight('song', source, 'other'), [false, false]);
    assert.deepEqual(highlight('other', source, 'source'), [false, false]);
  }
  app.state.isPlaying = false;
  assert.deepEqual(highlight('song', 'artist', 'source'), [true, false]);
});

test('collection waves in search match the playback source and pause with it', () => {
  const { app } = loadApp();
  const flags = {};
  const row = { dataset: {}, classList: { toggle(key, value) { flags[key] = value; } } };
  app.state.currentTrackId = 'song';
  for (const type of ['playlist', 'album', 'artist']) {
    app.state.playbackContext = { type, id: 'source' };
    app.state.isPlaying = true;
    row.dataset = { contextType: type, contextId: 'source' };
    app.updateTrackRowHighlight(row);
    assert.deepEqual(flags, { playing: true, 'wave-running': true });
    app.state.isPlaying = false;
    app.updateTrackRowHighlight(row);
    assert.deepEqual(flags, { playing: true, 'wave-running': false });
    app.state.isPlaying = true;
    row.dataset.contextId = 'different';
    app.updateTrackRowHighlight(row);
    assert.deepEqual(flags, { playing: false, 'wave-running': false });
  }
});

test('empty library filters use list layout without resetting the grid preference', () => {
  const classes = new Set();
  const list = { classList: { toggle(key, on) { if (on) classes.add(key); else classes.delete(key); } } };
  const { app } = loadApp({ document: { getElementById: id => id === 'library-list' ? list : {} } });
  app.browse = { library() {} };
  app.state.activeViewMode = 'grid';
  for (const filter of ['all', 'playlists', 'albums', 'artists']) {
    app.state.activeFilter = filter;
    app.renderLibrary();
    assert.equal(classes.has('grid-view'), false);
    assert.equal(app.state.activeViewMode, 'grid');
  }
  app.state.tracks = [{ id: 'a', title: 'Song', artist: 'Singer' }];
  app.readCollectionPreference('libraryMembers', ['artist:Singer']);
  app.renderLibrary();
  assert.equal(classes.has('grid-view'), true);
  app.renderLibrary('missing');
  assert.equal(classes.has('grid-view'), false);
  app.renderLibrary('');
  assert.equal(classes.has('grid-view'), true);
});

test('search waves follow the current song even when it started from another collection', () => {
  const { app } = loadApp();
  const flags = {};
  const row = { dataset: { contextType: 'search', id: 'song' },
    classList: { toggle(key, value) { flags[key] = value; } } };
  app.state.currentTrackId = 'song';
  for (const type of ['playlist', 'album', 'artist', 'search']) {
    app.state.playbackContext = { type, id: 'source' };
    app.state.isPlaying = true;
    app.updateTrackRowHighlight(row);
    assert.deepEqual(flags, { playing: true, 'wave-running': true });
    app.state.isPlaying = false;
    app.updateTrackRowHighlight(row);
    assert.deepEqual(flags, { playing: true, 'wave-running': false });
  }
  app.state.isPlaying = true;
  app.state.currentTrackId = 'other';
  app.updateTrackRowHighlight(row);
  assert.deepEqual(flags, { playing: false, 'wave-running': false });
});

test('reselecting a song from playlist or search restarts it while queue sync retains the position', async () => {
  const { app } = loadApp();
  const song = { id: 'song', title: 'Song', filePath: 'Music/song.mp3' };
  const list = { type: 'playlist', id: 'pl', name: 'List', trackIds: ['song'] };
  app.state.tracks = [song];
  app.state.playlists = [list];
  app.storage.saveStateEntries = app.storage.saveTrack = app.storage.savePlaylist = async () => {};
  app.player.play = app.updatePlayerUI = app.updateMediaSession = app.renderHome = () => {};
  const messages = [];
  app.sendNativeMessage = (type, payload) => { if (type === 'queue') messages.push(payload); };
  for (const source of [list, { type: 'search' }, list]) {
    await app.playTrack(song, [song], 0, source);
    assert.equal(app.state.playbackContext.type, source.type);
    assert.equal(messages.at(-1).restart, true);
    assert.equal(messages.at(-1).position, 0);
    app.state.currentPlaybackPosition = 42;
    app.syncNativeQueue();
    assert.equal(messages.at(-1).restart, false);
    assert.equal(messages.at(-1).position, 42);
  }
});

function queueFixture() {
  const { app, window } = loadApp();
  const values = new Map();
  const tracks = ['A', 'B', 'C'].map(id => ({ id, title: id, filePath: id, duration: 200 }));
  Object.assign(app.state, { tracks, currentTrackId: 'A', queue: tracks.slice(), queueIndex: 0,
    playbackContext: { type: 'playlist', id: 'pl', name: 'List' }, currentPlaybackPosition: 42 });
  app.storage.saveStateEntries = async entries => {
    for (const { key, value } of entries) values.set(key, structuredClone(value));
  };
  app.shuffleTracks = items => items.reverse();
  app.updatePlaybackModes = app.updatePlayerUI = app.updateMediaSession = app.renderHome = () => {};
  app.player.play = app.recordTrackPlay = () => {};
  const messages = [];
  app.sendNativeMessage = (type, payload) => { if (type === 'queue') messages.push(payload); };
  return { app, window, tracks, values, messages, ids: () => app.state.queue.map(t => t.id).join('') };
}

test('adding the same playlist twice survives shuffle without grouping duplicate songs', async () => {
  const { app, tracks, ids, messages } = queueFixture();
  await app.appendToQueue(tracks);
  await app.toggleShuffle();
  assert.equal(ids(), 'ACBACB');
  await app.toggleShuffle();
  assert.equal(ids(), 'ABCABC');
  assert.equal(app.state.queueIndex, 0);
  assert.equal(messages.at(-1).position, 42);
  assert.equal(messages.at(-1).restart, false);
  assert.equal(messages.at(-1).items.map(item => item.trackId).join(''), 'ABCABC');
});

test('unshuffle keeps the exact repeated song already played and appends new occurrences last', async () => {
  const { app, tracks, ids, window, messages } = queueFixture();
  await app.appendToQueue(tracks);
  await app.toggleShuffle(); // A C B A C B, with the second C next
  window.__auraSoundNativeAction('nativeTransition', 'C', 1);
  await app.appendToQueue([tracks[1], tracks[0]]);
  await app.toggleShuffle();
  assert.equal(ids(), 'ACBCABBA');
  assert.equal(app.state.queueIndex, 1);
  assert.equal(messages.at(-1).index, 1);
  assert.equal(app.state.currentTrackId, 'C');
});

test('moving and removing one repeated slot in shuffle survives saving and restoring', async () => {
  const { app, tracks, ids, values } = queueFixture();
  await app.appendToQueue(tracks);
  await app.toggleShuffle(); // positions 0,5,4,3,2,1
  await app.editUpcomingQueue([3, 1, 4, 5]); // remove second B and move second A
  assert.equal(ids(), 'AACCB');
  assert.deepEqual(values.get('shufflePositions'), [0, 3, 4, 2, 1]);
  const restored = queueFixture();
  await restored.app.restorePlayback(new Map([...values, ['lastTrackId', 'A'], ['lastPlaybackPosition', 19]]));
  assert.equal(restored.ids(), 'AACCB');
  await restored.app.toggleShuffle();
  assert.equal(restored.ids(), 'ABCAC');
  assert.equal(restored.messages.at(-1).position, 19);
  assert.equal(restored.values.get('shufflePositions'), null);
  assert.equal(restored.values.get('shuffleSource'), null);
});

test('legacy shuffled queues consume one original slot per occurrence without losing appended songs', async () => {
  const { app, ids } = queueFixture();
  await app.restorePlayback(new Map([
    ['queue', Array.from('ACBACBCA')], ['queueIndex', 0], ['lastTrackId', 'A'],
    ['isShuffle', true], ['shuffleSource', Array.from('ABCABC')]
  ]));
  await app.toggleShuffle();
  assert.equal(ids(), 'ABCABCCA');
});

test('shuffle from a specific repeated occurrence and switching to a new search queue reset the source', async () => {
  const { app, tracks, ids } = queueFixture();
  const list = tracks.concat(tracks);
  await app.playTrack(tracks[1], list, 4, null, true);
  assert.equal(ids(), 'BCACBA');
  await app.toggleShuffle();
  assert.equal(ids(), 'BABCAC');
  await app.toggleShuffle();
  await app.playTrack(tracks[2], [], 0, { type: 'search' });
  await app.appendToQueue(tracks);
  await app.toggleShuffle();
  assert.equal(ids(), 'CABC');
  assert.equal(app.state.playbackContext.type, 'search');
});

test('queue changes do not mutate a source list and failed shuffle requests leave it usable', async () => {
  const { app, tracks, ids } = queueFixture();
  await app.playTrack(tracks[0], tracks);
  await app.appendToQueue(tracks);
  assert.equal(tracks.length, 3);
  app.player.loadTrack = async () => false;
  await app.playShuffled([tracks[1]], null);
  assert.equal(app.state.isShuffle, false);
  assert.equal(app.state.currentTrackId, 'A');
  assert.equal(ids(), 'ABCABC');
});

test('a late play request cannot replace the latest queue or count an echoed transition twice', async () => {
  const { app, tracks, window, ids } = queueFixture();
  let resolve;
  const loading = new Promise(done => { resolve = done; });
  app.player.loadTrack = track => track.id === 'B' ? loading : Promise.resolve(true);
  const counted = [];
  app.recordTrackPlay = t => counted.push(t.id);
  const first = app.playTrack(tracks[1], tracks, 1);
  await app.playTrack(tracks[2], tracks.concat(tracks), 5);
  resolve(true);
  await first;
  window.__auraSoundNativeAction('nativeTransition', 'C', 5);
  assert.equal(ids(), 'ABCABC');
  assert.equal(app.state.queueIndex, 5);
  assert.deepEqual(counted, ['C']);
  window.__auraSoundNativeAction('nativeTransition', 'C', 2);
  assert.equal(app.state.queueIndex, 2);
  assert.deepEqual(counted, ['C', 'C']);
});

test('shuffle round trips every cursor position with identical references, adjacent duplicates and singletons', async () => {
  const { app, tracks, ids } = queueFixture();
  for (const sequence of ['A', 'AA', 'AAAAA', 'ABCABC', 'ABACCBBAAC', 'ABCCBAABC']) {
    const queue = Array.from(sequence, id => tracks.find(t => t.id === id));
    for (let index = 0; index < queue.length; index++) {
      Object.assign(app.state, { queue, currentTrackId: queue[index].id, queueIndex: index });
      for (let cycle = 0; cycle < 3; cycle++) {
        await app.toggleShuffle();
        assert.equal(ids().slice(0, index + 1), sequence.slice(0, index + 1));
        await app.toggleShuffle();
        assert.equal(ids(), sequence);
        assert.equal(app.state.queueIndex, index);
      }
    }
  }
});

test('library deletion while shuffled removes all deleted slots but retains the order of remaining duplicates', async () => {
  const { app, values, tracks, ids } = queueFixture();
  app.storage.removeTracks = async (_removed, _lists, entries) => app.storage.saveStateEntries(entries);
  app.refreshTrackViews = app.updateSettingsUI = () => {};
  await app.appendToQueue(tracks);
  app.state.queueIndex = 1;
  app.state.currentTrackId = 'B';
  await app.toggleShuffle();
  await app.commitTrackRemoval(new Set(['A']));
  assert.equal(app.state.queueIndex, 0);
  assert.equal(ids(), 'BCBC');
  assert.deepEqual(values.get('shufflePositions'), [0, 3, 2, 1]);
  await app.toggleShuffle();
  assert.equal(ids(), 'BCBC');
});

test('startup restores false/zero settings, queue order and the latest native position', async () => {
  const volumeStyle = new Map();
  const volumeInput = { style: { setProperty: (name, value) => volumeStyle.set(name, value) } };
  const { app, window } = loadApp({ document: { getElementById: () => volumeInput } });
  const track = { id: 'a', filePath: 'Music/a.mp3', title: 'A', duration: 60 };
  const queue = [{ id: 'b' }, track];
  let stateReads = 0;
  app.storage = {
    async init() {},
    async getAllTracks() { return [track]; },
    async getAllPlaylists() { return []; },
    async getAllState() {
      stateReads++;
      return Object.entries({ volume: 0, isShuffle: false, repeatMode: 'one', viewMode: 'grid',
        activeSort: 'title_asc', lastTrackId: 'a', lastPlaybackPosition: 12,
        queue, queueIndex: 1, sourcePlaylist: { type: 'artist', id: 'artist:Artist', name: 'Artist' }
      }).map(([key, value]) => ({ key, value }));
    },
    getStateKey() { throw new Error('unexpected individual settings read'); }
  };
  for (const method of ['initCoverIconSizing', 'migrateTrackData', 'migratePlaylistData',
    'migrateTracksToNativeStorage', 'ensureTrackDurations', 'setTheme', 'applyViewModeUI',
    'initializeDynamicUI', 'bindEvents', 'setupMarqueeObserver', 'setupSwipeDismissals',
    'renderAll', 'updateSettingsUI', 'updatePlayerUI', 'updateMediaSession']) app[method] = () => {};
  const messages = [];
  app.sendNativeMessage = (type, payload) => messages.push({ type, payload });
  window.AuraSoundNative = { getSavedPlaybackState: () => JSON.stringify({ trackId: 'a', position: 15.3 }) };
  await app.init();
  assert.equal(stateReads, 1);
  assert.equal(volumeInput.value, 0);
  assert.equal(volumeStyle.get('--volume-progress'), '0%');
  assert.equal(app.state.isShuffle, false);
  assert.equal(app.state.repeatMode, 'one');
  assert.equal(app.state.activeViewMode, 'grid');
  assert.equal(app.state.activeSort, 'title_asc');
  assert.equal(app.state.currentPlaybackPosition, 15.3);
  assert.equal(app.player.getCurrentTime(), 15.3);
  const nativeQueue = messages.find(message => message.type === 'queue').payload;
  assert.deepEqual(Array.from(nativeQueue.items, item => item.trackId), ['b', 'a']);
  assert.equal(nativeQueue.index, 1);
});

test('native queues share identical artwork per message and keep legacy payloads inline', () => {
  const { app, window } = loadApp();
  const a = { id: 'a', artist: 'Artist', album: 'First', artworkData: 'red' };
  const b = { id: 'b', artist: 'Artist', album: 'First', artworkData: 'green' };
  const c = { id: 'c', coverFollowsAlbum: false, customCoverData: 'blue' };
  const d = { id: 'd' };
  Object.assign(app.state, {
    tracks: [a, b, c, d], queue: [a, c, b, d, c, a], currentTrackId: 'a', queueIndex: 5
  });
  let message;
  const receive = json => { message = JSON.parse(json); };
  window.AuraSoundNative = { postMessage: receive };
  app.syncNativeQueue();
  assert.equal(message.index, 5);
  assert.deepEqual(message.items.map(item => item.artworkData), ['red', 'blue', undefined, '', undefined, undefined]);
  assert.deepEqual(message.items.map(item => item.artworkIndex), [undefined, undefined, 0, undefined, 1, 0]);
  assert.ok(app.state.queue.every(track => !('artworkIndex' in track)));
  app.state.queue = [b, a];
  app.syncNativeQueue();
  assert.equal(message.items[0].artworkData, 'red');
  assert.equal(message.items[1].artworkIndex, 0);

  delete window.AuraSoundNative;
  window.Android = { handleMediaEvent: receive };
  app.syncNativeQueue();
  assert.deepEqual(message.items.map(item => item.artworkData), ['red', 'red']);
});

test('album lookup preserves disc, track, manual and custom order after tag changes', () => {
  const { app, local } = loadApp();
  const tracks = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, album: ' Alpha ', artist: 'Artist' }));
  Object.assign(tracks[0], { discNumber: '2/2', trackNumber: '1' });
  tracks[1].trackNumber = '10/12';
  tracks[3].trackNumber = '2/12';
  app.state.tracks = tracks;
  const original = JSON.stringify(tracks);
  const ids = album => Array.from(album.tracks, t => t.id);
  const first = app.getAlbumForTrack(tracks[0]);
  assert.deepEqual(ids(first), ['d', 'b', 'c', 'e', 'a']);
  local.set('auraAlbumTrackOrder', JSON.stringify({ [first.id]: ['c', 'missing', 'a'] }));
  assert.deepEqual(ids(app.getAlbumById(first.id)), ['c', 'a', 'b', 'd', 'e']);
  assert.equal(JSON.stringify(tracks), original);

  tracks[0].artist = 'Other';
  const changed = app.getAlbumForTrack(tracks[0]);
  assert.notEqual(changed.id, first.id);
  tracks[0].album = 'Beta';
  assert.equal(app.getAlbumById(changed.id), null);
  assert.equal(app.getAlbumForTrack(tracks[0]).name, 'Beta');
  assert.deepEqual(ids(app.getAlbumById(first.id)), ['c', 'b', 'd', 'e']);
  app.albumCollections.set(first.id, { name: 'Custom', trackIds: ['e', 'd', 'b'] });
  assert.deepEqual(ids(app.getAlbumById(first.id)), ['e', 'd', 'b']);
  app.albumCollections.set(first.id, { deleted: true, trackIds: [] });
  assert.equal(app.getAlbumById(first.id), null);
});

test('search keeps exact and prefix matches ahead of newer partial matches and skips hidden artist songs', () => {
  const { app, context, local } = loadApp();
  app.state.tracks = ['Other Song', 'Song 10', 'Song 2', 'SONG'].map((title, i) => ({
    id: String(i), artist: 'Band', title, lastPlayedAt: i === 0 ? 100 : 5, artworkData: String(i)
  }));
  const rows = context.browseItems(app, 'tracks', ' song ', true);
  assert.deepEqual(Array.from(rows, row => row.id), ['3', '2', '1', '0']);
  local.set('auraArtistHiddenTracks', JSON.stringify({ Band: ['0', '1'] }));
  const [artist] = context.browseItems(app, 'artists', 'band', true);
  assert.equal(artist.recent, 5);
  assert.equal(artist.item.coverData, '2');
});

test('large playlists index the library once and reuse the index', t => {
  const { app } = loadApp();
  let reads = 0;
  const tracks = Array.from({ length: 10000 }, (_, i) => ({ id: String(i) }));
  app.state.tracks = new Proxy(tracks, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key);
    }
  });
  const playlist = { trackIds: Array.from({ length: 5000 }, (_, i) => String(i * 2)) };
  const result = app.getTracksForPlaylist(playlist);
  assert.equal(result.length, 5000);
  assert.equal(reads, 10000);
  app.getTracksForPlaylist(playlist);
  assert.equal(reads, 10000);
  t.diagnostic('10,000 tracks / 5,000 playlist entries: 10,000 initial indexed reads; no further library scan');
});

test('search finds local music and library pins take precedence across categories', () => {
  const { app, context } = loadApp();
  app.state.tracks = [{ id: '1', title: 'Hello', artist: 'Singer', genre: 'Pop', addedAt: 10 }];
  app.state.playlists = [{ id: 'p', name: 'Mix', trackIds: ['1'], createdAt: 3 }];
  app.readCollectionPreference('libraryPins', ['playlist:p']);
  const items = (...args) => Array.from(context.browseItems(app, ...args), row => row.title);
  assert.deepEqual(items('all', ''), ['Mix']);
  assert.deepEqual(items('all', 'hello'), []);
  assert.deepEqual(items('tracks', ''), []);
  assert.deepEqual(items('artists', 'singer', true), ['Singer']);
  app.readCollectionPreference('libraryMembers', ['artist:Singer']);
  assert.deepEqual(items('all', ''), ['Mix', 'Singer']);
  app.libraryPreferences.pins = [];
  assert.deepEqual(items('all', ''), ['Singer', 'Mix']);
  assert.deepEqual(items('playlists', 'mix', true), ['Mix']);
  assert.deepEqual(items('all', 'pop', true), ['Hello']);
  assert.deepEqual(items('tracks', 'singer', true), ['Hello']);
});

test('direct search playback keeps its source through queue changes and restore', async () => {
  const { app } = loadApp();
  const song = { id: 'a', title: 'First', artist: 'Singer', filePath: 'Music/a.mp3' };
  const nextSong = { id: 'b', title: 'Second' };
  app.state.tracks = [song, nextSong];
  const saved = new Map();
  app.storage.saveStateEntries = async entries => entries.forEach(({ key, value }) => saved.set(key, value));
  app.storage.saveTrack = async () => {};
  app.player.play = app.updatePlayerUI = app.updateMediaSession = app.renderHome = () => {};
  await app.playTrack(song, [], 0, { type: 'search', name: song.title });
  const context = saved.get('sourcePlaylist');
  assert.equal(context.type, 'search');
  assert.equal(app.state.queue.length, 1);
  assert.deepEqual({ ...app.normalizePlaybackContext(context, nextSong) }, { type: 'search', name: 'Second', id: null });
  assert.equal(app.normalizePlaybackContext({ type: 'library' }, song).type, 'library');
  assert.equal(app.normalizePlaybackContext({ type: 'playlist', name: 'Mix' }, song).type, 'playlist');
});

test('filtered search uses compact subtitles and prefers a custom artist picture over track artwork', () => {
  const { app, context, local } = loadApp();
  app.state.tracks = [{ id: 't', title: 'Song', artist: 'Artist', album: 'Album', artworkData: 'cover' }];
  app.state.playlists = [{ id: 'p', name: 'Mix', trackIds: ['t'] }];
  const first = filter => context.browseItems(app, filter, '', true)[0];
  assert.equal(first('tracks').subtitle, 'Artist');
  assert.equal(first('albums').subtitle, 'Artist');
  assert.equal(first('playlists').subtitle, '플레이리스트');
  assert.equal(first('artists').subtitle, '');
  assert.equal(first('artists').item.coverData, 'cover');
  local.set('auraArtistCovers', JSON.stringify({ Artist: 'portrait' }));
  assert.equal(first('artists').item.coverData, 'portrait');
  assert.equal(context.browseItems(app, 'playlists', '')[0].subtitle, '플레이리스트 • 나');
});

function playerGestureFixture(docked = false) {
  const { context } = loadApp();
  const tools = read('www/js/player-tools.js').replace(/^import .*;$/gm, '').replaceAll('export function ', 'function ');
  vm.runInContext(tools, context);
  const listeners = {};
  const classes = new Set(['active']);
  const full = {
    scrollTop: 0, clientHeight: 640, style: {},
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
    addEventListener: (type, listener) => { listeners[type] = listener; },
    setPointerCapture() {}
  };
  const dock = {
    enabled: docked, distance: 0,
    drag(distance) { this.distance = distance; },
    reset() { this.distance = 0; },
    settle() { this.reset(); }
  };
  let closed = 0;
  const reset = context.bindPlayerDismiss(full, dock, () => { closed++; });
  function touch(type, y, options = {}) {
    const point = { identifier: 3, clientX: 120, clientY: y };
    let prevented = false;
    listeners[type]({
      target: { closest: () => false }, touches: [point], changedTouches: [point],
      cancelable: true, preventDefault: () => { prevented = true; }, ...options
    });
    return prevented;
  }
  const idle = () => {
    assert.equal(closed, 0);
    assert.equal(classes.has('is-dragging'), false);
    assert.equal(dock.distance, 0);
    assert.equal(full.style.transform || '', '');
    assert.equal(full.style.opacity || '1', '1');
  };
  return { full, classes, dock, touch, idle, reset, listeners, closed: () => closed };
}

test('up, down, up on one player touch stays a scroll even when returning to the top', () => {
  for (const docked of [true, false]) {
    const { touch, idle, full } = playerGestureFixture(docked);
    touch('touchstart', 200);
    assert.equal(touch('touchmove', 190), false);
    assert.equal(touch('touchmove', 210), false);
    idle();
    full.scrollTop = 12;
    assert.equal(touch('touchmove', 180), false);
    full.scrollTop = 0;
    touch('touchmove', 340);
    touch('touchend', 340);
    idle();
  }
});

test('the player never claims native scrolling, horizontal gestures, controls or a drag from mid-scroll', () => {
  const { touch, idle, full } = playerGestureFixture();
  for (const mode of ['native', 'horizontal', 'control', 'scrolled']) {
    full.scrollTop = mode === 'scrolled' ? 55 : 0;
    touch('touchstart', 200, mode === 'control' ? { target: { closest: () => true } } : {});
    full.scrollTop = 0;
    if (mode === 'horizontal') touch('touchmove', 205, { touches: [{ identifier: 3, clientX: 180, clientY: 205 }] });
    touch('touchmove', 330, { cancelable: mode !== 'native' });
    touch('touchend', 330);
    idle();
  }
});

test('cancel, extra fingers, layout changes and lost capture release the player without closing it', () => {
  for (const docked of [true, false]) {
    const { touch, idle, reset, listeners, classes, closed } = playerGestureFixture(docked);
    for (const interrupt of ['cancel', 'multitouch', 'resize']) {
      touch('touchstart', 200);
      assert.equal(touch('touchmove', 340), true);
      assert.ok(classes.has('is-dragging'));
      if (interrupt === 'cancel') touch('touchcancel', 340);
      if (interrupt === 'multitouch') touch('touchstart', 340, { touches: [{}, {}] });
      if (interrupt === 'resize') reset();
      touch('touchend', 340);
      idle();
    }
    const pointer = { pointerId: 42, pointerType: 'pen', isPrimary: true, button: 0, clientX: 100,
      clientY: 100, target: { closest: () => false }, cancelable: true, preventDefault() {} };
    listeners.pointerdown(pointer);
    listeners.pointermove({ ...pointer, clientY: 230 });
    assert.ok(classes.has('is-dragging'));
    listeners.lostpointercapture(pointer);
    idle();
    touch('touchstart', 200);
    touch('touchmove', 350);
    touch('touchend', 350);
    assert.equal(closed(), 1);
  }
});

test('docked player tracks drag distance, clamps at the mini player and restores the layout', () => {
  const props = new Map();
  const shell = {
    classList: { add() {}, remove() {} },
    style: { setProperty: (key, value) => props.set(key, value), removeProperty: key => props.delete(key) }
  };
  const { context, frames } = loadApp({
    document: { getElementById: () => shell },
    globals: {
      matchMedia: () => ({ matches: false }),
      cancelAnimationFrame: id => frames.delete(id),
      getComputedStyle: () => ({ getPropertyValue: key => key === '--dock-height' ? '74px' : '16px' })
    }
  });
  const tools = read('www/js/player-tools.js').replace(/^import .*;$/gm, '').replaceAll('export function ', 'function ');
  vm.runInContext(tools, context);
  const layout = { matches: true };
  const motion = context.createDockMotion({ clientHeight: 664, classList: { contains: () => false } }, layout);
  assert.equal(motion.enabled, true);
  motion.drag(287);
  assert.equal(props.get('--dock-progress'), 0.5);
  motion.drag(610);
  assert.equal(props.get('--dock-progress'), 1);
  assert.equal(props.get('--dock-blend'), 0);
  motion.settle(false, 240);
  motion.drag(0);
  assert.equal(frames.size, 0);
  assert.equal(props.get('--dock-progress'), 0);
  let closed = false;
  motion.settle(true, 280, () => { closed = true; });
  frames.values().next().value(1300);
  assert.equal(closed, true);
  assert.equal(props.size, 0);
  layout.matches = false;
  assert.equal(motion.enabled, false);
});

test('library membership filters albums without altering the local catalog', () => {
  const { app, context } = loadApp();
  app.state.tracks = [{ id: '1', title: 'Song', album: 'Release', artist: 'Singer' }];
  const albums = search => Array.from(context.browseItems(app, 'albums', '', search), r => r.title);
  assert.deepEqual(albums(false), []);
  assert.deepEqual(albums(true), ['Release']);
  app.readCollectionPreference('libraryMembers', ['album:' + app.getAlbumGroups()[0].id, null, 1]);
  assert.deepEqual(albums(false), ['Release']);
  app.readCollectionPreference('libraryMembers', []);
  assert.deepEqual(albums(false), []);
  assert.deepEqual(albums(true), ['Release']);
});

test('all library categories preserve sorted contents and search results', () => {
  function render(filter, sort, query) {
    const { app, context } = loadApp();
    app.state.tracks = [
      { id: '1', title: 'Z', artist: '나', album: 'B', addedAt: 3, lastPlayedAt: 9, duration: 12 },
      { id: '2', title: 'A', artist: '가', album: 'A', addedAt: 1, lastPlayedAt: 4, duration: 20 },
      { id: '3', title: 'B', artist: '나', album: 'B', addedAt: 2, lastPlayedAt: 3, duration: 35 }
    ];
    app.state.playlists = [
      { id: 'p1', name: '첫 번째', trackIds: ['3', '1', 'missing'], createdAt: 2 },
      { id: 'p2', name: '두 번째', trackIds: ['2'], createdAt: 5 }
    ];
    app.readCollectionPreference('libraryMembers', ['artist:나', 'artist:가', ...app.getAlbumGroups().map(a => 'album:' + a.id)]);
    app.state.activeFilter = filter;
    app.state.activeSort = app.state.librarySortMode = sort;
    return Array.from(context.browseItems(app, filter, query), row => row.type === 'track' ? row.id : row.title);
  }
  const expected = {
    albums: { title_asc: ['A', 'B'], recent_desc: ['B', 'A'], addedAt_desc: ['B', 'A'] },
    artists: { title_asc: ['가', '나'], recent_desc: ['나', '가'], addedAt_desc: ['나', '가'] },
    playlists: { title_asc: ['두 번째', '첫 번째'], recent_desc: ['첫 번째', '두 번째'], addedAt_desc: ['두 번째', '첫 번째'] }
  };
  for (const filter of ['all', 'albums', 'artists', 'playlists']) {
    for (const sort of ['title_asc', 'recent_desc', 'addedAt_desc']) {
      for (const query of ['', 'A', '없는 항목']) {
        let result;
        if (query === '없는 항목') result = [];
        else if (query === 'A') result = { all: ['A'], albums: ['A'] }[filter] || [];
        else if (filter === 'all') {
          result = {
            title_asc: ['가', '나', '두 번째', '첫 번째', 'A', 'B'],
            addedAt_desc: ['두 번째', '나', 'B', '첫 번째', '가', 'A'],
            recent_desc: ['나', 'B', '첫 번째', '두 번째', '가', 'A']
          }[sort];
        } else result = expected[filter][sort];
        assert.deepEqual(render(filter, sort, query), result, `${filter}/${sort}/${query}`);
      }
    }
  }
});

test('a newly loaded paused track still notifies UI even when the prior track was playing', async () => {
  const { app, window } = loadApp();
  const states = [], metadata = [];
  app.player.on('playstate', value => states.push(value));
  app.player.on('loadedmetadata', value => metadata.push(value));
  app.state.currentTrackId = 'a';
  window.__auraSoundNativePlaybackState(true, 0, 60000, 1, 'a');
  app.state.currentTrackId = 'b';
  await app.player.loadTrack({ id: 'b', filePath: 'Music/b.mp3', duration: 60 }, 0, { skipNativeLoad: true });
  window.__auraSoundNativePlaybackState(false, 0, 60000, 1, 'b');
  assert.deepEqual(states, [true, false]);
  assert.deepEqual(metadata, [60, 60]);
});

test('native playback reports keep time accurate without repeating state notifications', async () => {
  const { app, window, advance } = loadApp();
  const states = [], metadata = [], times = [];
  app.state.currentTrackId = 'a';
  app.player.on('playstate', value => states.push(value));
  app.player.on('loadedmetadata', value => metadata.push(value));
  app.player.on('timeupdate', value => times.push(value.currentTime));
  window.__auraSoundNativePlaybackState(true, 1000, 60000, 1, 'a');
  advance(250);
  window.__auraSoundNativePlaybackState(true, 1250, 60000, 1, 'a');
  assert.deepEqual(states, [true]);
  assert.deepEqual(metadata, [60]);
  assert.deepEqual(times, [1, 1.25]);
  advance(200);
  assert.equal(app.player.getCurrentTime(), 1.45);
  window.__auraSoundNativePlaybackState(false, 1450, 60000, 1, 'a');
  advance(3000);
  assert.equal(app.player.getCurrentTime(), 1.45);
  window.__auraSoundNativePlaybackState(false, 1450, 60000, 1, 'a');
  assert.deepEqual(states, [true, false]);
  window.__auraSoundNativePlaybackState(true, 2000, 90000, 1, 'old-track');
  assert.equal(app.player.getCurrentTime(), 1.45);
  assert.deepEqual(metadata, [60]);
  await app.player.play();
  window.__auraSoundNativePlaybackState(true, 1450, 60000, 1, 'a');
  assert.deepEqual(states, [true, false, true]);
});

test('an unknown native duration preserves the loaded track length while position advances', async () => {
  const { app, window, advance } = loadApp();
  app.state.currentTrackId = 'b';
  await app.player.loadTrack({ id: 'b', filePath: 'Music/b', duration: 60 }, 0, { skipNativeLoad: true });
  window.__auraSoundNativePlaybackState(true, 1250, 0, 1, 'b');
  advance(250);
  assert.equal(app.player.getCurrentTime(), 1.5);
  assert.equal(app.player.duration, 60);
  window.__auraSoundNativePlaybackState(true, 1500, 62000, 1, 'b');
  assert.equal(app.player.duration, 62);
});

test('hidden UI stops its timer while native time continues and resumes correctly', () => {
  const { app, window, document, advance, timers } = loadApp();
  app.state.currentTrackId = 'a';
  window.__auraSoundNativePlaybackState(true, 1000, 60000, 1, 'a');
  assert.equal(timers.size, 1);
  document.visibilityState = 'hidden';
  app.player.setVisible(false);
  assert.equal(timers.size, 0);
  advance(2000);
  window.__auraSoundNativePlaybackState(true, 3000, 60000, 1, 'a');
  assert.equal(timers.size, 0);
  advance(1000);
  document.visibilityState = 'visible';
  app.player.setVisible(true);
  assert.equal(timers.size, 1);
  assert.equal(app.player.getCurrentTime(), 4);
  app.player.pause();
  assert.equal(timers.size, 0);
});

test('native duration reads metadata without copying music into the WebView', async () => {
  const { app, context, window } = loadApp();
  let reads = 0;
  const fallback = new Error('legacy blob fallback');
  context.NativeMusicStorage.readAsBlob = async () => { reads++; throw fallback; };
  window.AuraSoundNative = { beginImport() {}, getMusicDuration: () => 123.456 };
  assert.equal(await app.resolveTrackDuration({ filePath: 'Music/a.mp3' }), 123.456);
  assert.equal(reads, 0);
  window.AuraSoundNative.getMusicDuration = () => Infinity;
  await assert.rejects(app.resolveTrackDuration({ filePath: 'Music/a.mp3' }), fallback);
  delete window.AuraSoundNative.getMusicDuration;
  await assert.rejects(app.resolveTrackDuration({ filePath: 'Music/a.mp3' }), fallback);
  window.AuraSoundNative.getMusicDuration = () => { throw new Error('unsupported file'); };
  await assert.rejects(app.resolveTrackDuration({ filePath: 'Music/a.mp3' }), fallback);
  assert.equal(reads, 3);
});

test('filtered multi-selection saves large audio files once, even when duration is unavailable', async () => {
  const handlers = {};
  const list = { addEventListener: (name, listener) => { handlers[name] = listener; } };
  const confirm = {};
  const elements = {
    'pending-list-container': list,
    'pending-search-input': { addEventListener: (name, listener) => { handlers[name] = listener; } },
    'btn-modal-confirm': confirm,
    'btn-modal-cancel': {},
    'modal-body': { replaceChildren() {} },
    'modal-overlay': { classList: { remove() {} } }
  };
  const { app, window } = loadApp({
    document: { getElementById: id => elements[id] },
    globals: { btoa, alert: message => assert.fail(message) }
  });
  const copied = new Map();
  let current;
  window.AuraSoundNative = {
    beginImport: id => { current = id; copied.set(id, 0); return 'Music/' + id; },
    appendImport(base64) {
      const size = Buffer.from(base64, 'base64').length;
      assert.ok(size <= 256 * 1024);
      copied.set(current, copied.get(current) + size);
      return true;
    },
    finishImport: () => true,
    getMusicDuration: () => 0
  };
  const sizes = [4_830_000, 3_920_000, 12];
  const files = sizes.map((size, i) => new File([new Uint8Array(size)], `Track ${i}.mp3`, { type: 'audio/mpeg' }));
  const realOpen = app.openAddMusicModal.bind(app);
  let tracks;
  app.openAddMusicModal = pending => { tracks = pending; realOpen(pending); };
  app.showMusicImport = (_body, callback) => { confirm.onclick = callback; };
  app.renderAll = app.updateSettingsUI = () => {};
  app.storage.saveTrack = async track => {
    assert.equal(track.fileBlob, undefined);
    assert.equal(track._checked, undefined);
  };
  app.handleFileImport({ target: { files, value: 'selected' } });
  handlers.change({ target: { value: tracks[2].id, checked: false } });
  handlers.input({ target: { value: 'Track 0' } });
  assert.match(list.innerHTML, /Track 0/);
  assert.doesNotMatch(list.innerHTML, /Track 1/);
  const confirmImport = confirm.onclick;
  await Promise.all([confirmImport(), confirmImport()]);
  assert.deepEqual(Array.from(app.state.tracks, track => track.id), [tracks[0].id, tracks[1].id]);
  assert.deepEqual([...copied.values()], sizes.slice(0, 2));
});

test('storage failure removes the unregistered file and permits saving the next track', async () => {
  const { app, window } = loadApp({ globals: { btoa } });
  const deleted = [];
  window.AuraSoundNative = {
    beginImport: id => 'Music/' + id,
    appendImport: () => true,
    finishImport: () => true,
    deleteMusicFile(path) { deleted.push(path); return true; }
  };
  app.storage.saveTrack = async track => {
    if (track.id === 'failed') throw new Error('Storage failure');
  };
  const fileBlob = new File(['audio data'], 'track.mp3');
  await assert.rejects(app.saveSelectedMusic({ id: 'failed', fileBlob }), /Storage failure/);
  await app.saveSelectedMusic({ id: 'saved', fileBlob });
  assert.deepEqual(deleted, ['Music/failed']);
  assert.deepEqual(Array.from(app.state.tracks, track => track.id), ['saved']);
});

test('marquee requests coalesce and measure all widths before writing styles', () => {
  const events = [];
  function viewport(width, scrollWidth) {
    const properties = new Map();
    const classes = new Set();
    const content = {
      get offsetWidth() { events.push('read'); return scrollWidth; },
      children: [], dataset: {}, textContent: 'Track title',
      classList: {
        add(value) { events.push('write'); classes.add(value); },
        remove(value) { events.push('write'); classes.delete(value); }
      },
      style: {
        getPropertyValue: key => properties.get(key),
        setProperty(key, value) { events.push('write'); properties.set(key, value); },
        removeProperty(key) { events.push('write'); properties.delete(key); }
      }
    };
    return { get clientWidth() { events.push('read'); return width; }, querySelector: () => content, content, classes };
  }
  const wide = viewport(100, 180), short = viewport(100, 80);
  const { app, frames, flushFrames } = loadApp({ document: { querySelectorAll: () => [wide, short] } });
  app.safeApplyMarquee(); app.safeApplyMarquee(); app.safeApplyMarquee();
  assert.equal(frames.size, 1);
  flushFrames();
  assert.ok(events.lastIndexOf('read') < events.indexOf('write'));
  assert.equal(wide.content.style.getPropertyValue('--scroll-dist'), '-212px');
  assert.equal(wide.content.dataset.marqueeText, 'Track title');
  assert.equal(short.content.dataset.marqueeText, undefined);
  assert.ok(wide.classes.has('marquee-anim'));
  assert.ok(!short.classes.has('marquee-anim'));
  events.length = 0;
  app.safeApplyMarquee(); flushFrames();
  assert.ok(wide.classes.has('marquee-anim'));
  assert.equal(wide.content.style.getPropertyValue('--scroll-dist'), '-212px');
});

function controlledStorage() {
  const { app } = loadApp();
  const transactions = [];
  app.storage.db = {
    transaction(stores, mode) {
      const tx = {
        stores: [...stores], mode, operations: [],
        abort() { queueMicrotask(() => this.onabort()); },
        objectStore(name) {
          const operation = (type, value) => {
            const request = {};
            tx.operations.push({ name, type, value, request });
            return request;
          };
          return {
            put: value => operation('put', value),
            get: value => operation('get', value),
            getAll: () => operation('getAll'),
            delete: value => operation('delete', value),
            clear: () => operation('clear')
          };
        }
      };
      transactions.push(tx);
      return tx;
    }
  };
  return { storage: app.storage, transactions };
}

test('bulk metadata writes omit blobs and settle only after transaction commit', async () => {
  const { storage, transactions } = controlledStorage();
  let completed = false;
  const promise = storage.saveTracks([{ id: 'a', fileBlob: 'large bytes' }, { id: 'b', title: 'B' }])
    .then(() => { completed = true; });
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(transactions.length, 1);
  assert.equal(transactions[0].operations.length, 2);
  assert.equal('fileBlob' in transactions[0].operations[0].value, false);
  transactions[0].oncomplete();
  await promise;
  assert.equal(completed, true);
});

test('Connect selects a route without launching the Android output switcher', () => {
  const activity = read('android/app/src/main/java/com/aurasound/app/MainActivity.java');
  assert.doesNotMatch(activity, /showSystemOutputSwitcher|ACTION_SOUND_SETTINGS|openAudioOutput\(/);
  assert.match(activity, /router\.selectRoute\(type, target\)/);
  assert.match(activity, /AuraSoundPlaybackService\.preferOutput\(device\)/);
  assert.match(activity, /onConfigurationChanged\([^)]*\)\s*\{[^}]*updateAudioOutput\(\)/);
});

test('Android registers the music directory, file and catalog bridges before Capacitor loads the page', () => {
  const activity = read('android/app/src/main/java/com/aurasound/app/MainActivity.java');
  const load = activity.match(/protected void load\(\)\s*\{([\s\S]*?)super\.load\(\);/)?.[1];
  assert.ok(load);
  assert.match(load, /getExternalFilesDir\(Environment\.DIRECTORY_MUSIC\)/);
  assert.match(load, /new File\(externalFilesDir, "AuraSound"\)/);
  assert.match(load, /addJavascriptInterface\(new AuraSoundBridge\(\), "AuraSoundNative"\)/);
  assert.match(load, /addJavascriptInterface\(libraryCatalog, "AuraSoundLibrary"\)/);
  assert.match(activity, /@JavascriptInterface\s+public synchronized void importBackup\(\)/);
});

test('missing Android bridges stop initialization before an empty web library can be opened', async () => {
  const { app, window } = loadApp();
  window.Capacitor = { getPlatform: () => 'android' };
  app.storage.openWebDatabase = () => assert.fail('must not fall back to browser storage');
  await assert.rejects(app.storage.init(), /Android 음악 저장소/);
  window.AuraSoundNative = { beginImport() {} };
  await assert.rejects(app.storage.init(), /Android 음악 저장소/);
  window.AuraSoundLibrary = { isInitialized: () => true };
  delete window.AuraSoundNative;
  await assert.rejects(app.storage.init(), /Android 음악 저장소/);
});

function androidLibraryFixture() {
  const stores = { tracks: new Map(), playlists: new Map(), appState: new Map() };
  let initialized = false;
  const catalog = {
    isInitialized: () => initialized,
    finishMigration() { initialized = true; },
    keys: store => JSON.stringify([...stores[store].keys()]),
    readRecord: (store, id) => stores[store].get(id) ?? null,
    putRecords(store, json) {
      for (const row of JSON.parse(json)) stores[store].set(row.id ?? row.key, JSON.stringify(row));
    },
    removeRecord(store, id) { stores[store].delete(id); },
    clearRecords() { for (const records of Object.values(stores)) records.clear(); }
  };
  const names = ['0001_track_123_abcde_song.mp3', 'track_123_abcde_song.mp3', 'track_456_fghij_Artist - Title.flac'];
  const files = {
    listMusicFiles: () => JSON.stringify(names),
    describeMusicFile: name => JSON.stringify(name.endsWith('.mp3') ? { title: 'Embedded title' } : {})
  };
  function launch(legacy = {}) {
    const { app, window } = loadApp();
    window.AuraSoundLibrary = catalog;
    window.AuraSoundNative = files;
    app.storage.openWebDatabase = async () => {};
    app.storage.runTransaction = async ([store]) => legacy[store] || [];
    return app;
  }
  return { catalog, files, names, launch };
}

test('reconnected Android catalog takes priority over empty browser data and opens the backup picker', async () => {
  const { catalog, files } = androidLibraryFixture();
  catalog.putRecords('tracks', JSON.stringify([{ id: 'a', title: 'Saved', filePath: 'Music/a.mp3' }]));
  catalog.putRecords('playlists', JSON.stringify([{ id: 'p', trackIds: ['a'] }]));
  catalog.finishMigration();
  const { app, window, context } = loadApp();
  window.androidBridge = {};
  window.AuraSoundLibrary = catalog;
  let opened = 0;
  window.AuraSoundNative = { ...files, beginImport() {}, importBackup() { opened++; } };
  app.storage.openWebDatabase = async () => {};
  app.storage.runTransaction = () => assert.fail('do not replace the native catalog');
  await app.storage.init();
  assert.equal((await app.storage.getAllTracks())[0].title, 'Saved');
  assert.equal((await app.storage.getAllPlaylists())[0].trackIds[0], 'a');
  window.alert = () => assert.fail('Backup import must open the picker directly');
  await app.importBackup();
  await app.importBackup();
  assert.equal(opened, 1);
  await app.handleBackupResult('cancel');
  await app.importBackup();
  assert.equal(opened, 2);
});

test('empty Android web database recovers original and ZIP filenames once and exports their audio paths', async () => {
  const { launch, files } = androidLibraryFixture();
  const app = launch({ appState: [{ key: 'theme', value: 'dark' }] });
  await app.storage.init();
  const tracks = JSON.parse(JSON.stringify(await app.storage.getAllTracks()));
  assert.deepEqual(tracks.map(t => [t.id, t.filePath, t.title]), [
    ['track_123_abcde', 'Music/track_123_abcde_song.mp3', 'Embedded title'],
    ['track_456_fghij', 'Music/track_456_fghij_Artist - Title.flac', 'Title']
  ]);
  assert.equal(tracks[1].artist, 'Artist');
  let exported;
  files.beginImport = () => { throw new Error('unexpected file copy'); };
  files.exportBackup = json => { exported = JSON.parse(json); };
  await app.exportBackup();
  assert.deepEqual(exported.tracks.map(t => t.filePath), tracks.map(t => t.filePath));
  const reopened = launch().storage;
  await reopened.init();
  assert.equal((await reopened.getAllTracks()).length, 2);
});

test('import prefers backup edits and settings while retaining unrelated local tracks and playlists', async () => {
  const { app, local } = loadApp();
  const song = { id: 'a', title: 'old', filePath: 'Music/a' };
  const list = { id: 'p', name: 'old', trackIds: [], coverData: 'old' };
  app.state.tracks = [song, { id: 'local' }];
  app.state.playlists = [list, { id: 'local-list', trackIds: ['local'] }];
  const settings = new Map([['volume', 75], ['viewMode', 'list']]);
  local.set('auraArtistCovers', JSON.stringify({ A: 'old', Local: 'keep' }));
  app.storage.getStateKey = async key => settings.get(key);
  app.storage.saveStateKey = async (key, value) => settings.set(key, value);
  let savedSong, savedList;
  app.storage.saveTrack = async track => { savedSong = track; };
  app.storage.savePlaylist = async playlist => { savedList = playlist; };
  app.renderAll = app.updateSettingsUI = app.backupProgress.showImportSummary = () => {};
  await app.handleBackupResult('imported', JSON.stringify({
    tracks: [{ id: 'a', title: 'restored', filePath: 'Music/a' }],
    playlists: [{ id: 'p', name: 'restored', trackIds: ['a', 'a'] }],
    artistCovers: { A: 'new' },
    appState: [{ key: 'volume', value: 0 }, { key: 'viewMode', value: 'grid' }]
  }));
  assert.equal(savedSong.title, 'restored');
  assert.equal(song.title, savedSong.title);
  assert.equal(list.name, savedList.name);
  assert.equal(list.coverData, undefined);
  assert.deepEqual(Array.from(list.trackIds), ['a', 'a']);
  assert.deepEqual(app.state.tracks.map(t => t.id), ['a', 'local']);
  assert.deepEqual(app.state.playlists.map(p => p.id), ['p', 'local-list']);
  assert.equal(settings.get('volume'), 0);
  assert.equal(app.player.volume, 0);
  assert.equal(app.state.activeViewMode, 'grid');
  assert.deepEqual(JSON.parse(local.get('auraArtistCovers')), { A: 'new', Local: 'keep' });
});

test('backup round trip includes original artwork, artist lists, search history and the live queue position', async () => {
  const { app, window, local } = loadApp();
  const tracks = [{ id: 'a', filePath: 'Music/old' }, { id: 'b', filePath: 'Music/b' }];
  const cover = { id: 'artist:A', sourceData: 'data:image/jpeg;base64,YQ==', settings: { zoom: 1.2, x: 45, y: 60 } };
  local.set('auraArtistTrackOrder', '{"A":["b","a"]}');
  local.set('auraArtistHiddenTracks', '{"A":["b"]}');
  local.set('recentQueries', '["노래","album"]');
  let data;
  window.AuraSoundNative = { beginImport() {}, exportBackup(json) { data = JSON.parse(json); } };
  app.storage.getAllTracks = async () => tracks;
  app.storage.getAllPlaylists = async () => [];
  app.storage.getAllCoverSources = async () => [cover];
  app.storage.getAllState = async () => [{ key: 'lastPlaybackPosition', value: 1 }];
  Object.assign(app.state, { tracks, queue: [tracks[0], { id: 'missing' }, tracks[1], tracks[0]],
    queueIndex: 3, currentTrackId: 'a', isShuffle: true, repeatMode: 'one' });
  app.shuffleSource = ['a', 'b', 'missing', 'a'];
  app.shufflePositions = [3, 2, 1, 0];
  app.player.currentTrackId = 'a';
  app.player.currentTime = 17;
  await app.exportBackup();
  data.tracks[0].filePath = 'Music/new';
  const target = loadApp();
  const restored = target.app;
  let source;
  const saved = new Map();
  restored.storage.saveStateEntries = async entries => entries.forEach(({ key, value }) => saved.set(key, value));
  restored.storage.saveCoverSource = async record => { source = record; };
  restored.storage.saveTrack = async () => {};
  restored.renderAll = restored.updateSettingsUI = restored.updatePlayerUI = restored.updateMediaSession = () => {};
  restored.backupProgress.showImportSummary = (_results, _tracks, _lists, messages) => assert.equal(messages.length, 0);
  await restored.handleBackupResult('imported', JSON.stringify(data));
  assert.deepEqual(JSON.parse(JSON.stringify(source)), cover);
  for (const key of ['auraArtistTrackOrder', 'auraArtistHiddenTracks', 'recentQueries']) {
    assert.equal(target.local.get(key), local.get(key));
  }
  assert.equal(saved.get('lastPlaybackPosition'), 17);
  assert.equal(restored.player.currentTime, 17);
  assert.deepEqual(Array.from(saved.get('queue'), t => t.filePath), ['Music/new', 'Music/b', 'Music/new']);
  assert.equal(restored.state.queueIndex, 2);
  assert.equal(restored.state.repeatMode, 'one');
  assert.equal(restored.state.isShuffle, true);
  assert.deepEqual(Array.from(restored.shuffleSource), ['a', 'b', 'a']);
  assert.deepEqual(Array.from(restored.shufflePositions), [2, 1, 0]);
});

test('a good backup reconnects its playlist to recovered tracks and restores edited metadata', async () => {
  const { launch } = androidLibraryFixture();
  const app = launch();
  await app.storage.init();
  app.state.tracks = await app.storage.getAllTracks();
  const recovered = app.state.tracks[0];
  app.renderAll = app.updateSettingsUI = app.backupProgress.showImportSummary = () => {};
  const playlist = { id: 'original', name: 'Previous name', trackIds: [app.state.tracks[1].id, recovered.id] };
  await app.handleBackupResult('imported', JSON.stringify({
    tracks: [{ id: recovered.id, title: 'Custom title', filePath: recovered.filePath }],
    playlists: [playlist]
  }));
  const tracks = await app.storage.getAllTracks();
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].title, 'Custom title');
  assert.equal(tracks[0].recoveredFromFile, undefined);
  assert.deepEqual(Array.from((await app.storage.getAllPlaylists())[0].trackIds), playlist.trackIds);
});

test('a backup restores the custom cover and order for the correct album when titles match', async () => {
  const { app, window, local } = loadApp();
  const { app: restored, local: restoredLocal } = loadApp();
  const title = '첫 앨범';
  const customCover = 'data:image/jpeg;base64,Y292ZXI=';
  const ownAlbum = JSON.stringify([title, '가수']);
  const otherAlbum = JSON.stringify([title, '다른 가수']);
  const tracks = [
    { id: 'a', album: title, artist: '가수', artworkData: 'embedded' },
    { id: 'b', album: title, artist: '가수' },
    { id: 'c', album: title, artist: '다른 가수', artworkData: 'other-embedded' }
  ];
  local.set('auraAlbumCovers', JSON.stringify({ [ownAlbum]: customCover }));
  local.set('auraAlbumTrackOrder', JSON.stringify({ [ownAlbum]: ['b', 'a'] }));
  restoredLocal.set('auraAlbumCovers', JSON.stringify({ [otherAlbum]: 'other-custom' }));
  app.storage.getAllTracks = async () => tracks;
  app.storage.getAllPlaylists = app.storage.getAllState = async () => [];
  let payload;
  window.AuraSoundNative = {
    beginImport() {},
    exportBackup(json) { payload = json; }
  };
  restored.storage.saveTrack = async () => {};
  restored.renderAll = restored.updateSettingsUI = restored.backupProgress.showImportSummary = () => {};

  await app.exportBackup();
  await restored.handleBackupResult('imported', payload);
  const albums = new Map(restored.getAlbumGroups().map(album => [album.id, album]));
  assert.equal(albums.get(ownAlbum).coverData, customCover);
  assert.deepEqual(Array.from(albums.get(ownAlbum).tracks, track => track.id), ['b', 'a']);
  assert.equal(albums.get(otherAlbum).coverData, 'other-custom');
  assert.equal(restored.getTrackArtworkData(tracks[0]), customCover);

  await restored.handleBackupResult('imported', '{"albumCovers":{},"albumTrackOrder":{}}');
  assert.equal(restored.getTrackArtworkData(tracks[0]), customCover);
});

test('album dates use Korean year-month-day order and omit only the current year', () => {
  const label = {};
  const { app } = loadApp({ document: { getElementById: id => id === 'album-release-info' ? label : {} } });
  const year = new Date().getFullYear();
  for (const [date, expected] of [
    [`${year}-03-07`, '3월 7일'],
    [`${year - 1}-12-31`, `${year - 1}년 12월 31일`],
    [`${year + 1}-01-01`, `${year + 1}년 1월 1일`]
  ]) {
    app.albumReleases.set('test', { type: 'ep', date });
    app.renderAlbumRelease('test');
    assert.equal(label.textContent, 'EP • ' + expected);
  }
  app.albumReleases.delete('test');
  app.renderAlbumRelease('test');
  assert.equal(label.hidden, true);
});

test('album release metadata round-trips by artist and tolerates older or malformed backups', async () => {
  const source = androidLibraryFixture();
  const app = source.launch();
  await app.storage.init();
  const id = JSON.stringify(['first', 'artist one']);
  const otherId = JSON.stringify(['first', 'artist two']);
  const key = 'albumRelease:' + id;
  const otherKey = 'albumRelease:' + otherId;
  const leapDay = { type: 'ep', date: '2024-02-29' };
  await app.storage.saveStateKey(key, leapDay);
  let payload;
  source.files.beginImport = () => {};
  source.files.exportBackup = json => { payload = json; };
  await app.exportBackup();

  const restored = androidLibraryFixture().launch();
  await restored.storage.init();
  restored.renderAll = restored.updateSettingsUI = restored.backupProgress.showImportSummary = () => {};
  const existing = { type: 'single', date: '2020-10-12' };
  await restored.storage.saveStateKey(otherKey, existing);
  await restored.handleBackupResult('imported', payload);
  assert.deepEqual({ ...await restored.storage.getStateKey(key) }, leapDay);
  assert.deepEqual({ ...restored.albumReleases.get(id) }, leapDay);
  await restored.restoreBackupPreferences({ appState: [
    { key: otherKey, value: { type: 'album', date: '2026-05-05' } },
    { key: 'albumRelease:invalid', value: { type: 'unknown', date: '2023-02-29' } }
  ] });
  assert.deepEqual({ ...restored.albumReleases.get(otherId) }, { type: 'album', date: '2026-05-05' });
  assert.deepEqual({ ...restored.albumReleases.get('invalid') }, { type: '', date: '' });
  await restored.restoreBackupPreferences({});
  assert.deepEqual({ ...await restored.storage.getStateKey(key) }, leapDay);
});

test('Android Back uses the left pane with a docked player and collapses an expanded player first', () => {
  const classes = new Set(['active']);
  const full = { classList: { contains: name => classes.has(name) } };
  const { app, window } = loadApp({ document: { getElementById: id => id === 'full-player' ? full : null } });
  let wide = true;
  window.matchMedia = () => ({ matches: wide });
  app.overlayStack = ['full-player'];
  app.state.activeView = 'album-detail';
  app.navigateBackFromDetail = () => { app.state.activeView = 'library'; };
  app.setPlayerExpanded = () => classes.delete('player-expanded');
  app.closeFullPlayer = () => classes.delete('active');
  classes.add('player-expanded');
  assert.equal(app.handleBackNavigation(), true);
  assert.equal(app.state.activeView, 'album-detail');
  assert.equal(classes.has('player-expanded'), false);
  assert.equal(app.handleBackNavigation(), true);
  assert.equal(app.state.activeView, 'library');
  assert.equal(app.handleBackNavigation(), false);
  assert.equal(classes.has('active'), true);
  wide = false;
  assert.equal(app.handleBackNavigation(), true);
  assert.equal(classes.has('active'), false);
});

test('album membership and empty albums survive backup alongside legacy tags and ordering', async () => {
  const source = androidLibraryFixture();
  const app = source.launch();
  await app.storage.init();
  app.state.tracks = await app.storage.getAllTracks();
  const [first, second] = app.state.tracks;
  Object.assign(first, { album: 'Original', artist: 'Artist', artworkData: 'embedded' });
  await app.storage.saveTrack(first);
  const original = app.getAlbumForTrack(first);
  const collection = { name: 'My album', artist: '', trackIds: [second.id, first.id], createdAt: 10 };
  await app.saveAlbumCollection('album_custom', collection);
  assert.equal(app.albumIdForTrack(first), original.id);
  assert.equal(app.albumIdForTrack(first, { type: 'album', id: 'album_custom' }), 'album_custom');
  await app.saveAlbumCollection(original.id, { ...collection, name: 'Original', trackIds: [] });
  assert.equal(app.getAlbumForTrack(first).id, 'album_custom');
  const { launch } = androidLibraryFixture();
  const restored = launch();
  await restored.storage.init();
  restored.state.tracks = await restored.storage.getAllTracks();
  restored.renderAll = restored.updateSettingsUI = restored.backupProgress.showImportSummary = () => {};
  let payload;
  source.files.beginImport = () => {};
  source.files.exportBackup = json => { payload = json; };
  await app.exportBackup();
  await restored.handleBackupResult('imported', payload);
  assert.deepEqual(Array.from(restored.getVisibleAlbumTracks('album_custom'), t => t.id), collection.trackIds);
  assert.equal(restored.getAlbumGroups().find(a => a.id === original.id).tracks.length, 0);
  assert.equal(restored.getTrackArtworkData(second, restored.buildArtworkLookup()), 'embedded');
  restored.storage.saveStateKey = async () => { throw Error('storage full'); };
  await assert.rejects(restored.saveAlbumCollection('album_custom', { ...collection, trackIds: [] }));
  assert.deepEqual(Array.from(restored.getVisibleAlbumTracks('album_custom'), t => t.id), collection.trackIds);
});

test('deleting custom and tagged albums preserves their songs through backup and restore', async () => {
  const source = androidLibraryFixture();
  const app = source.launch();
  await app.storage.init();
  app.state.tracks = await app.storage.getAllTracks();
  const [song] = app.state.tracks;
  Object.assign(song, { album: 'Original', artist: 'Artist', artworkData: 'embedded' });
  await app.storage.saveTrack(song);
  const original = app.getAlbumForTrack(song).id;
  const custom = 'album_custom';
  await app.saveAlbumCollection(custom, { name: 'My album', trackIds: [song.id], createdAt: 10 });
  await app.deleteAlbum(original);
  assert.equal(app.getAlbumForTrack(song).id, custom);
  await app.deleteAlbum(custom);
  assert.equal(app.getAlbumForTrack(song), null);
  assert.equal(app.getTrackArtworkData(song), 'embedded');
  assert.ok((await app.storage.getAllTracks()).some(track => track.id === song.id));

  let payload;
  source.files.beginImport = () => {};
  source.files.exportBackup = json => { payload = json; };
  await app.exportBackup();
  const restored = androidLibraryFixture().launch();
  await restored.storage.init();
  restored.renderAll = restored.updateSettingsUI = restored.backupProgress.showImportSummary = () => {};
  await restored.handleBackupResult('imported', payload);
  const restoredSong = restored.state.tracks.find(track => track.id === song.id);
  assert.equal(restoredSong.album, 'Original');
  assert.equal(restored.getAlbumForTrack(restoredSong), null);
  assert.equal(restored.getAlbumGroups().some(album => album.id === custom), false);
});

test('rapid export taps open one Android picker and cancelling allows another export', async () => {
  const { app, window } = loadApp();
  let pickers = 0;
  window.AuraSoundNative = {
    beginImport() {},
    exportBackup(json) {
      assert.equal(JSON.parse(json).tracks[0].id, 'song');
      pickers++;
    }
  };
  app.storage.getAllTracks = async () => [{ id: 'song' }];
  app.storage.getAllPlaylists = app.storage.getAllState = async () => [];

  await Promise.all([app.exportBackup(), app.exportBackup()]);
  assert.equal(pickers, 1);
  await app.handleBackupResult('cancel', '');
  await app.exportBackup();
  assert.equal(pickers, 2);
});

test('an artist cover storage error preserves the completed backup result and continues restoring settings', async () => {
  const local = new Map([['auraArtistCovers', '{"Existing":"cover"}']]);
  const { app } = loadApp({ globals: {
    console: { warn() {}, error(error) { assert.fail(error); } },
    localStorage: {
      getItem: key => local.get(key) ?? null,
      setItem(key, value) {
        if (key === 'auraArtistCovers') throw new Error('Storage quota exceeded');
        local.set(key, value);
      }
    }
  } });
  let savedTrack;
  let savedPlaylist;
  const settings = new Map();
  app.storage.saveTrack = async track => { savedTrack = track; };
  app.storage.savePlaylist = async playlist => { savedPlaylist = playlist; };
  app.storage.getStateKey = async key => settings.get(key);
  app.storage.saveStateKey = async (key, value) => { settings.set(key, value); };
  app.renderAll = app.updateSettingsUI = () => {};
  let summary;
  app.backupProgress.showImportSummary = (...args) => { summary = args; };

  await app.handleBackupResult('imported', JSON.stringify({
    tracks: [{ id: 'track' }],
    playlists: [{ id: 'playlist', trackIds: ['track'] }],
    artistCovers: { Imported: 'cover' },
    appState: [{ key: 'volume', value: 0 }]
  }));

  assert.equal(savedTrack.id, 'track');
  assert.deepEqual(Array.from(savedPlaylist.trackIds), ['track']);
  assert.equal(settings.get('volume'), 0);
  assert.equal(local.get('auraArtistCovers'), '{"Existing":"cover"}');
  assert.deepEqual(summary.slice(1, 3), [1, 1]);
  assert.match(summary[3].join(' '), /아티스트 커버/);
});

test('invalid existing cover data and a screen refresh error do not report a failed backup', async () => {
  const { app, local } = loadApp({ globals: {
    console: { warn() {}, error(error) { assert.fail(error); } }
  } });
  local.set('auraArtistCovers', '{invalid');
  app.renderAll = () => { throw new Error('Screen refresh failed'); };
  let warnings;
  app.backupProgress.showImportSummary = (_results, _tracks, _playlists, messages) => { warnings = messages; };

  await app.handleBackupResult('imported', JSON.stringify({ artistCovers: { Imported: 'cover' } }));

  assert.equal(local.get('auraArtistCovers'), '{"Imported":"cover"}');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /화면을 갱신하지 못했습니다/);
});

test('interrupted Android migration retries and preserves later playlist edits after WebView storage loss', async () => {
  const { launch, catalog, files } = androidLibraryFixture();
  const id = 'track_123_abcde';
  const legacy = {
    tracks: [{ id, title: 'Edited title', filePath: 'Music/track_123_abcde_song.mp3' }],
    playlists: [{ id: 'p', name: 'My playlist', trackIds: [id, id] }],
    appState: [{ key: 'volume', value: 0 }]
  };
  const read = files.describeMusicFile;
  files.describeMusicFile = () => { throw new Error('interruption'); };
  await assert.rejects(launch(legacy).storage.init(), /interruption/);
  assert.equal(catalog.isInitialized(), false);
  files.describeMusicFile = read;
  const { storage } = launch(legacy);
  await storage.init();
  assert.equal((await storage.getAllTracks())[0].title, 'Edited title');
  const [playlist] = await storage.getAllPlaylists();
  assert.deepEqual(Array.from(playlist.trackIds), [id, id]);
  playlist.trackIds.unshift('track_456_fghij');
  await storage.savePlaylist(playlist);
  const next = launch().storage;
  next.openWebDatabase = async () => { throw new Error('web database unavailable'); };
  await next.init();
  assert.deepEqual(Array.from((await next.getAllPlaylists())[0].trackIds), ['track_456_fghij', id, id]);
  assert.equal(await next.getStateKey('volume'), 0);
  assert.equal((await next.getAllTracks()).length, 2);
});

test('an intentional Android reset does not reimport stale web records and an empty export cannot mask remaining files', async () => {
  const { launch, files, names } = androidLibraryFixture();
  const legacy = { playlists: [{ id: 'old', trackIds: [] }] };
  const { storage } = launch(legacy);
  await storage.init();
  await storage.clearAll();
  names.length = 0;
  const app = launch(legacy);
  await app.storage.init();
  assert.equal((await app.storage.getAllPlaylists()).length, 0);
  names.push('track_123_abcde_song.mp3');
  let warned = false;
  let exported = false;
  files.beginImport = () => {};
  files.exportBackup = () => { exported = true; };
  const { app: exporter, window } = loadApp({ globals: { alert: () => { warned = true; } } });
  window.AuraSoundNative = files;
  exporter.storage = app.storage;
  await exporter.exportBackup();
  assert.equal(exported, false);
  assert.equal(warned, true);
  const next = launch(legacy).storage;
  await next.init();
  assert.equal((await next.getAllTracks())[0].id, 'track_123_abcde');
  assert.equal((await next.getAllPlaylists()).length, 0);
});

test('read errors and aborted writes reject instead of leaving callers waiting', async () => {
  const { storage, transactions } = controlledStorage();
  const readPromise = storage.getAllTracks();
  const failure = new Error('Quota or I/O failure');
  const rejectedRead = assert.rejects(readPromise, failure);
  transactions[0].error = failure;
  transactions[0].onerror({ target: { error: failure } });
  await rejectedRead;
  const writePromise = storage.savePlaylist({ id: 'p' });
  const rejectedWrite = assert.rejects(writePromise, /aborted/);
  transactions[1].onabort();
  await rejectedWrite;
});

test('playlist deletion and reset defer their separate actions until confirmation', async () => {
  const { app, context, window } = loadApp();
  const playlist = { id: 'p', name: '내 플레이리스트 #2', trackIds: ['song'] };
  app.state.playlists = [playlist, { id: 'keep' }];
  app.state.tracks = [{ id: 'song' }];
  const writes = [];
  let prompt;
  app.showActionConfirmation = options => { prompt = options; };
  app.switchView = () => {};
  app.updateSettingsUI = () => {};
  app.storage.deletePlaylist = async id => writes.push(id);
  app.storage.clearAll = async () => writes.push('database');
  window.AuraSoundNative = { clearMusicFiles: () => writes.push('files') };
  context.localStorage.clear = () => writes.push('settings');
  app.sendNativeMessage = type => writes.push(type);
  window.location = { reload: () => writes.push('reload') };

  app.confirmPlaylistDeletion(playlist);
  assert.equal(prompt.message, '내 플레이리스트 #2을(를) 삭제하시겠어요?');
  assert.equal(prompt.accept, '삭제');
  assert.deepEqual(writes, []);
  await prompt.run();
  assert.deepEqual(writes, ['p']);
  assert.deepEqual(app.state.playlists.map(item => item.id), ['keep']);
  assert.equal(app.state.tracks[0].id, 'song');

  app.resetAppData();
  assert.equal(prompt.accept, '초기화');
  assert.match(prompt.message, /복구할 수 없습니다/);
  assert.deepEqual(writes, ['p']);
  await prompt.run();
  assert.deepEqual(writes, ['p', 'database', 'files', 'settings', 'resetPlayback', 'reload']);
});

test('multiple playlist destinations commit together on web and Android', async () => {
  const { storage, transactions } = controlledStorage();
  const changes = [{ id: 'first', trackIds: ['a'] }, { id: 'second', trackIds: ['a', 'b'] }];
  await storage.savePlaylists([]);
  const write = storage.savePlaylists(changes);
  assert.equal(transactions.length, 1);
  const [tx] = transactions;
  assert.deepEqual(tx.stores, ['playlists']);
  assert.deepEqual(tx.operations.map(op => op.value), changes);
  tx.oncomplete();
  await write;

  const native = [];
  storage.library = { putRecords(store, records) { native.push([store, JSON.parse(records)]); } };
  await storage.savePlaylists(changes);
  assert.deepEqual(native, [['playlists', changes]]);
});

test('state entries and reset each use one transaction across the required stores', async () => {
  const { storage, transactions } = controlledStorage();
  const state = storage.saveStateEntries([
    { key: 'lastTrackId', value: 'a' }, { key: 'lastPlaybackPosition', value: 15.3 },
    { key: 'queue', value: [{ id: 'a' }] }, { key: 'queueIndex', value: 0 }
  ]);
  assert.equal(transactions.length, 1);
  assert.equal(transactions[0].operations.length, 4);
  transactions[0].oncomplete(); await state;
  const reset = storage.clearAll();
  assert.deepEqual(transactions[1].stores, ['tracks', 'playlists', 'appState', 'coverSources']);
  assert.equal(transactions[1].operations.length, 4);
  transactions[1].oncomplete(); await reset;
});

test('native playback advances at normal speed even with a legacy rate argument', () => {
  const { app, window, advance } = loadApp();
  app.state.currentTrackId = 'a';
  window.__auraSoundNativePlaybackState(true, 1000, 60000, 2, 'a');
  advance(500);
  assert.equal(app.player.getCurrentTime(), 1.5);
  assert.equal(app.player.cycleSpeed, undefined);
  assert.equal(app.player.setPlaybackRate, undefined);
});

test('collection pull stays within the visible song region and releases cleanly', () => {
  const { app } = loadApp();
  const props = new Map();
  const content = { getBoundingClientRect: () => ({ top: 0, bottom: 600 }) };
  const region = {
    closest: () => content,
    getBoundingClientRect: () => ({ top: -1000, height: 1600 }),
    classList: { toggle() {} },
    style: { setProperty: (key, value) => props.set(key, value), removeProperty: key => props.delete(key) }
  };
  app.setDetailPull(region, -2000, 600);
  assert.ok(Number(props.get('--list-stretch')) <= 1.03);
  assert.equal(props.get('--list-anchor'), '1600px');
  app.setDetailPull(region, 0);
  assert.equal(props.has('--list-stretch'), false);
});

function deletionFixture() {
  const fixture = loadApp();
  const { app } = fixture;
  app.state.tracks = ['a', 'b', 'c'].map(id => ({ id, title: id.toUpperCase() }));
  app.state.playlists = [{ id: 'p', trackIds: ['a', 'b', 'a'] }, { id: 'other', trackIds: ['b'] }];
  app.albumCollections.set('album_custom', { name: '테스트', trackIds: ['a', 'b', 'c'] });
  app.state.currentTrackId = 'b';
  app.state.queue = [0, 1, 0, 2].map(i => app.state.tracks[i]);
  app.state.queueIndex = 1;
  app.state.playbackContext = { id: 'p', trackIds: ['a', 'b', 'a'] };
  app.shuffleSource = ['b', 'c', 'a'];
  app.syncNativeQueue = app.refreshTrackViews = app.updateSettingsUI = () => {};
  fixture.writes = [];
  app.storage.removeTracks = async (...args) => fixture.writes.push(args);
  app.showActionConfirmation = options => { fixture.prompt = options; };
  return fixture;
}

test('album and track deletion require confirmation and leave tracks untouched until accepted', async () => {
  const f = deletionFixture();
  const { app, writes } = f;
  const deleted = [];
  app.deleteAlbum = async id => deleted.push(id);
  app.renderAll = app.updatePlayerUI = app.updateMediaSession = () => {};
  app.confirmAlbumDeletion({ id: 'album_custom', name: '테스트' });
  assert.equal(f.prompt.title, '앨범 삭제하기');
  assert.match(f.prompt.message, /테스트.*수록곡/);
  assert.deepEqual(deleted, []);
  await f.prompt.run();
  assert.deepEqual(deleted, ['album_custom']);
  assert.equal(app.state.tracks.length, 3);
  app.confirmTrackDeletion('a');
  assert.equal(f.prompt.title, '노래 삭제하기');
  assert.match(f.prompt.message, /A.*기기/);
  assert.equal(writes.length, 0);
});

test('bulk deletion commits once and preserves current position, unaffected playlists and queue order', async () => {
  const f = deletionFixture();
  const { app, writes } = f;
  await app.deleteTracks(app.tracksByIds(['a', 'c']));
  assert.equal(writes.length, 1);
  const [ids, playlists, entries] = writes[0];
  assert.deepEqual(Array.from(ids), ['a', 'c']);
  assert.deepEqual(Array.from(playlists, p => p.id), ['p']);
  assert.deepEqual(app.state.playlists[0].trackIds, ['b']);
  assert.deepEqual(app.albumCollections.get('album_custom').trackIds, ['b']);
  assert.deepEqual(app.shuffleSource, ['b']);
  assert.deepEqual(app.state.playbackContext.trackIds, ['b']);
  assert.deepEqual(app.state.queue.map(t => t.id), ['b']);
  assert.equal(app.state.queueIndex, 0);
  assert.equal(app.state.currentTrackId, 'b');
  assert.equal(entries.find(e => e.key === 'queueIndex').value, 0);
});

test('deleting the current song clears resume state and releases playback', async () => {
  const f = deletionFixture();
  const { app, document, writes } = f;
  document.getElementById = id => id === 'mini-player' ? { classList: { add() {} } } : null;
  app.closeFullPlayer = () => {};
  const released = [];
  app.player.releaseTrack = id => released.push(id);
  app.confirmTrackDeletion('b');
  await f.prompt.run();
  assert.deepEqual(released, ['b']);
  assert.equal(app.state.currentTrackId, null);
  assert.equal(app.state.queueIndex, -1);
  const state = Object.fromEntries(writes[0][2].map(e => [e.key, e.value]));
  assert.equal(state.lastTrackId, null);
  assert.equal(state.lastPlaybackPosition, 0);
  assert.equal(state.sourcePlaylist, null);
});

test('native partial failure retains failed tracks and skips successful deletions on retry', async () => {
  const f = deletionFixture();
  const { app, window } = f;
  const calls = [];
  window.AuraSoundNative = { deleteMusicFile(path) { calls.push(path); return calls.length !== 2; } };
  for (const track of app.state.tracks) track.filePath = track.id;
  const tracks = app.tracksByIds(['a', 'c']);
  await assert.rejects(app.deleteTracks(tracks), /삭제 실패/);
  assert.deepEqual(app.state.tracks.map(t => t.id), ['b', 'c']);
  await app.deleteTracks(tracks);
  assert.deepEqual(calls, ['a', 'c', 'c']);
  assert.deepEqual(app.state.tracks.map(t => t.id), ['b']);
});

test('storage groups track, audio, cover, playlist and state changes in one transaction', async () => {
  const { storage, transactions } = controlledStorage();
  const args = [['a', 'b'], [{ id: 'p', trackIds: [] }], [{ key: 'queue', value: [] }]];
  storage.browserAudio = true;
  const pending = storage.removeTracks(...args);
  assert.equal(transactions.length, 1);
  const tx = transactions[0];
  assert.deepEqual(tx.operations.filter(op => op.type === 'delete').map(op => op.value).sort(),
    ['a', 'a', 'b', 'b', 'track:a', 'track:b']);
  assert.deepEqual(tx.operations.filter(op => op.type === 'put').map(op => op.name), ['playlists', 'appState']);
  tx.oncomplete();
  await pending;
  storage.db = null;
  let native;
  storage.library = { removeTracks(...input) { native = input.map(value => JSON.parse(value)); } };
  await storage.removeTracks(...args);
  assert.deepEqual(native, args);
});

test('unsupported native catalog never deletes a file', async () => {
  const f = deletionFixture();
  let calls = 0;
  f.app.storage.library = {};
  f.window.AuraSoundNative = { deleteMusicFile() { calls++; return true; } };
  f.app.state.tracks[0].filePath = 'song';
  f.app.confirmTrackDeletion('a');
  await assert.rejects(f.prompt.run(), /보관함/);
  assert.equal(calls, 0);
  assert.equal(f.app.state.tracks.length, 3);
});

test('failed browser transaction preserves collection and playback for retry', async () => {
  const f = deletionFixture();
  const { app } = f;
  app.storage.removeTracks = async () => { throw new Error('aborted'); };
  app.confirmTrackDeletion('b');
  await assert.rejects(f.prompt.run(), /aborted/);
  assert.equal(app.state.currentTrackId, 'b');
  assert.equal(app.state.tracks.length, 3);
  assert.equal(app.state.queue.length, 4);
  assert.deepEqual(app.state.playlists[0].trackIds, ['a', 'b', 'a']);
  assert.deepEqual(app.albumCollections.get('album_custom').trackIds, ['a', 'b', 'c']);
});
