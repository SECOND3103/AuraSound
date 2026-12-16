import { bindBrowse, browseItems } from './browse.js';
import { bindPlayerTools, bindPlayerDismiss, createDockMotion } from './player-tools.js';
import { openNameDialog, openPlaylistPicker } from './collection-creation.js';
import { bindQueueSheet } from './queue-sheet.js';
import { bindOutputs } from './outputs.js';
import { openCollectionDetails } from './collection-details.js';
import { openCollectionWorkspace } from './playlist-workspace.js';
import { BackupProgress } from './backup-progress.js';
import { StorageManager } from './storage.js';
import { AudioPlayer } from './audio-player.js';
import { WebAudioPlayer } from './web-audio-player.js';
import { NativeMusicStorage } from './native-storage.js';
import { escapeHtml, formatTime, formatTotalTime } from './utils.js';

window.__auraSoundNativeAction = function (action, value, queueIndex) {
  try {
    const app = window.app;
    if (!app?.player) return;

    switch (action) {
      case 'ended': {
        const endedTrackId = String(value || '');
        const current = app.getCurrentTrack();
        if (!current || (endedTrackId && endedTrackId !== app.state.currentTrackId)) break;

        if (app.state.repeatMode === 'one') {
          if (app._repeatRestarting) break;
          app._repeatRestarting = true;
          app.player.seekTo(0);
          app.player.play();
          setTimeout(() => {
            app._repeatRestarting = false;
          }, 100);
        } else {
          app.playNext(false);
          app.refreshQueueIfOpen();
        }
        break;
      }
      case 'sleepTimerEnded':
        app.queueSheet?.syncTimer();
        break;
      case 'error': {
        const errorTrackId = String(value || '');
        if (errorTrackId && errorTrackId !== app.state.currentTrackId) break;
        app.player.paused = true;
        app.player.clockRunning = false;
        app.player.stopTimeUpdates();
        app.player.emit('playstate', false);
        break;
      }
      case 'nativeTransition': {
        const trackId = String(value || '');
        const queue = app.state.queue;
        const index = queue[queueIndex]?.id === trackId ? queueIndex : queue.findIndex(track => track.id === trackId);
        if (index < 0) break;
        // A seek initiated by playTrack can echo the same slot back from Android.
        if (index === app.state.queueIndex && app.state.currentTrackId === trackId) break;
        const track = app.state.queue[index];
        if (!track) break;
        app.state.queueIndex = index;
        app.state.currentTrackId = track.id;
        app.state.currentPlaybackPosition = 0;
        app.player.currentTrackId = track.id;
        app.player.src = `native://${track.id}`;
        app.player.duration = Number(track.duration) || 0;
        app.player.currentTime = 0;
        app.player.lastStatePosition = 0;
        app.player.lastStateAt = performance.now();
        void app.recordTrackPlay(track, app.state.playbackContext);
        void app.storage.saveStateEntries([
          { key: 'lastTrackId', value: track.id },
          { key: 'lastPlaybackPosition', value: 0 },
          { key: 'queueIndex', value: index }
        ]);
        app.updatePlayerUI(track);
        app.refreshQueueIfOpen();
        app.renderHome();
        break;
      }
      case 'back':
        app.handleBackNavigation();
        break;
    }
  } catch (err) {
    console.warn('[AuraSound Native Media]', err);
  }
};

const APP_VERSION = '1.1.0';

// Track IDs can repeat. Each queue slot has its own position in the unshuffled list.
// Rebuild dense positions after removals and when loading older ID-only backups.
function restoreShuffleOrder(queue, source, positions) {
  const ids = Array.isArray(source) ? source : [];
  const byPosition = [];
  if (Array.isArray(positions) && positions.length === queue.length &&
      positions.every((p, i) => Number.isInteger(p) && p >= 0 && p < ids.length && ids[p] === queue[i].id) &&
      new Set(positions).size === queue.length) {
    positions.forEach((position, i) => { byPosition[position] = i; });
  } else {
    const available = new Map();
    for (let i = ids.length - 1; i >= 0; i--) {
      if (!available.has(ids[i])) available.set(ids[i], []);
      available.get(ids[i]).push(i);
    }
    let appended = ids.length;
    queue.forEach((track, i) => {
      const position = available.get(track.id)?.pop() ?? appended++;
      byPosition[position] = i;
    });
  }
  const shuffleSource = [];
  const shufflePositions = [];
  byPosition.forEach(i => {
    shufflePositions[i] = shuffleSource.length;
    shuffleSource.push(queue[i].id);
  });
  return { shuffleSource, shufflePositions };
}

const SPLIT_PLAYER_QUERY = '(min-width: 840px)';
const TOUCH_DRAG_SLOP = 12;
const ALBUM_RELEASE_PREFIX = 'albumRelease:';
const ALBUM_COLLECTION_PREFIX = 'albumCollection:';
const BACKUP_LOCAL_MAPS = [
  ['auraArtistCovers', 'artistCovers', '아티스트 커버'],
  ['auraAlbumCovers', 'albumCovers', '앨범 커버'],
  ['auraAlbumTrackOrder', 'albumTrackOrder', '앨범 곡 순서'],
  ['auraArtistTrackOrder', 'artistTrackOrder', '아티스트 곡 순서'],
  ['auraArtistHiddenTracks', 'artistHiddenTracks', '아티스트 숨긴 곡']
];
const ALBUM_TYPES = new Map([
  ['album', '앨범'],
  ['ep', 'EP'],
  ['single', '싱글'],
  ['compilation', '컴필레이션']
]);

function albumReleaseInfo(value) {
  const type = ALBUM_TYPES.has(value?.type) ? value.type : '';
  const date = typeof value?.date === 'string' ? value.date : '';
  const parsed = /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date) && new Date(date + 'T00:00:00Z');
  const validDate = parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
  const release = { type, date: validDate ? date : '' };
  if (typeof value?.description === 'string' && value.description.trim()) release.description = value.description.trim();
  return release;
}

function smoothProgress(value) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

// Track edits can change either tag in place. Keep derived IDs out of saved records.
const albumTagIds = new WeakMap();
function albumTagId(track) {
  if (!track?.album) return '';
  const cached = albumTagIds.get(track);
  if (cached && cached.album === track.album && cached.artist === track.artist) return cached.id;

  const name = track.album.trim();
  const artist = track.artist?.trim() || 'Unknown Artist';
  const id = !name || name.toLowerCase() === 'local file'
    ? ''
    : JSON.stringify([name.toLocaleLowerCase(), artist.toLocaleLowerCase()]);
  albumTagIds.set(track, { album: track.album, artist: track.artist, id });
  return id;
}

function orderAlbumTracks(tracks, savedOrder) {
  if (tracks.length < 2) return tracks;
  if (Array.isArray(savedOrder) && savedOrder.length) {
    const rank = new Map(savedOrder.map((id, index) => [id, index]));
    const last = savedOrder.length;
    return tracks.sort((a, b) => (rank.get(a.id) ?? last) - (rank.get(b.id) ?? last));
  }
  if (!tracks.some(t => t.discNumber != null || t.trackNumber != null)) return tracks;

  // Stable sort keeps import order for equal or missing numbers.
  return tracks.map(track => {
    const disc = Number.parseInt(track.discNumber, 10);
    const number = Number.parseInt(track.trackNumber, 10);
    return {
      track,
      disc: Number.isFinite(disc) ? disc : 1,
      number: Number.isFinite(number) ? number : Number.MAX_SAFE_INTEGER
    };
  }).sort((a, b) => a.disc - b.disc || a.number - b.number).map(item => item.track);
}

function readAlbumCollection(value) {
  if (value?.deleted === true) return { deleted: true, trackIds: [] };
  if (typeof value?.name !== 'string' || !value.name.trim() || !Array.isArray(value.trackIds)) return null;
  return {
    name: value.name.trim(),
    artist: typeof value.artist === 'string' ? value.artist.trim() : '',
    trackIds: [...new Set(value.trackIds.filter(id => typeof id === 'string' && id))],
    createdAt: Number(value.createdAt) || 0
  };
}

window.alert = message => {
  const previous = document.getElementById('aura-native-dialog-overlay');
  previous?._dismiss();
  const overlay = document.createElement('div');
  overlay.id = 'aura-native-dialog-overlay';
  overlay.className = 'aura-native-dialog-overlay';
  overlay.innerHTML = `
    <section class="aura-native-dialog" role="alertdialog" aria-modal="true" aria-labelledby="aura-native-dialog-title" aria-describedby="aura-native-dialog-message">
      <div class="aura-native-dialog-mark"><span class="material-symbols-rounded">graphic_eq</span></div>
      <h2 id="aura-native-dialog-title">AuraSound</h2>
      <p id="aura-native-dialog-message"></p>
      <div class="aura-native-dialog-actions">
        <button type="button" class="aura-native-dialog-accept">확인</button>
      </div>
    </section>`;
  overlay.querySelector('p').textContent = String(message ?? '');
  const dismiss = () => {
    document.removeEventListener('keydown', onKeyDown, true);
    overlay.classList.remove('visible');
    overlay.removeAttribute('id');
    setTimeout(() => overlay.remove(), 160);
  };
  const onKeyDown = event => {
    if (event.key !== 'Escape' && event.key !== 'Enter') return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };
  overlay._dismiss = dismiss;
  const button = overlay.querySelector('button');
  button.onclick = dismiss;
  document.addEventListener('keydown', onKeyDown, true);
  document.body.appendChild(overlay);
  requestAnimationFrame(() => {
    if (!overlay.id) return;
    overlay.classList.add('visible');
    button.focus();
  });
};

class App {
  constructor() {
    this.browserAudio = !NativeMusicStorage.isAvailable() && typeof window.Audio === 'function';
    this.storage = new StorageManager({ browserAudio: this.browserAudio });
    this.player = this.browserAudio ? new WebAudioPlayer(id => this.storage.getBrowserAudioFile(id)) : new AudioPlayer();
    if (this.browserAudio) {
      this.player.on('ended', id => {
        if (!this.queueSheet?.consumeTrackEnd()) window.__auraSoundNativeAction('ended', id);
      });
      this.player.on('playbackerror', error => {
        alert(
          error.name === 'NotAllowedError'
            ? '브라우저에서 재생을 시작하지 못했습니다. 재생 버튼을 다시 눌러 주세요.'
            : '이 음악 파일을 재생할 수 없습니다. 파일이 저장되어 있는지와 브라우저가 지원하는 형식인지 확인해 주세요.'
        );
      });
    }
    this.playbackRequest = 0;
    this.backupProgress = new BackupProgress();
    this.overlayStack = [];
    this.coverIconResizeObserver = null;
    this.coverIconMutationObserver = null;
    this.coverIconObserved = new WeakSet();
    this.lastPlaybackPositionPersistAt = 0;
    this.localStorageObjectCache = new Map();
    this.albumReleases = new Map();
    this.artistDetails = new Map();
    this.libraryPreferences = { name: '나', pins: [], members: new Set() };
    this.shortcutHistory = new Map();
    this.albumCollections = new Map();

    this.state = {
      tracks: [],
      playlists: [],

      currentTrackId: null,
      currentPlaybackPosition: 0,

      queue: [],
      queueIndex: -1,
      playbackContext: null,

      isPlaying: false,
      isShuffle: false,
      repeatMode: 'off',

      activeView: 'home',
      activeTab: 'home',
      previousView: 'home',
      detailBackView: 'home',
      detailBackStack: [],

      activeFilter: 'all',
      activeSort: 'addedAt_desc',
      librarySortMode: 'addedAt_desc',
      activeViewMode: 'list',

      activePlaylistId: null,

      detailTrackId: null,

      artistDetailId: null,
      albumDetailId: null,


      playlistSortMode: 'default',
      artistSortMode: 'default',
      albumSortMode: 'default',


      settings: {
        theme: 'dark'
      }
    };

    this.sortOptions = {
      recent_desc: '최근',
      addedAt_desc: '최근 추가순',
      title_asc: '알파벳 순',
      creator_asc: '크리에이터 순'
    };

    this.collectionSortOptions = {
      default: '맞춤형 순서',
      title_asc: '제목',
      artist_asc: '아티스트',
      album_asc: '앨범',
      addedAt_desc: '최근 추가됨'
    };
  }

  async init() {
    this.initCoverIconSizing();
    await this.storage.init();

    [this.state.tracks, this.state.playlists] = await Promise.all([this.storage.getAllTracks(), this.storage.getAllPlaylists()]);

    this.migrateTrackData();
    await this.migratePlaylistData();
    await this.migrateTracksToNativeStorage();
    await this.ensureTrackDurations();

    const savedState = new Map((await this.storage.getAllState()).map(entry => [entry.key, entry.value]));
    for (const [key, value] of savedState) {
      this.readCollectionPreference(key, value);
      if (key.startsWith(ALBUM_RELEASE_PREFIX))
        this.albumReleases.set(key.slice(ALBUM_RELEASE_PREFIX.length), albumReleaseInfo(value));
      if (key.startsWith(ALBUM_COLLECTION_PREFIX)) {
        const record = readAlbumCollection(value);
        if (record) this.albumCollections.set(key.slice(ALBUM_COLLECTION_PREFIX.length), record);
      }
    }
    const getSavedState = key => (savedState.has(key) ? savedState.get(key) : null);

    this.setTheme(getSavedState('theme'));

    const savedVolume = getSavedState('volume');

    const vol = savedVolume !== null ? savedVolume : 15;

    this.player.setVolume(vol);

    const volumeBar = document.getElementById('volume-bar');
    volumeBar.value = vol;
    volumeBar.style.setProperty('--volume-progress', volumeBar.value + '%');

    const savedViewMode = getSavedState('viewMode');

    if (savedViewMode) {
      this.state.activeViewMode = savedViewMode;
    }

    this.applyViewModeUI();

    const savedSort = getSavedState('activeSort');

    if (savedSort) {
      this.state.activeSort = savedSort === 'artist_asc' ? 'title_asc' : savedSort;
    }
    if (!Object.hasOwn(this.sortOptions, this.state.activeSort)) {
      this.state.activeSort = 'addedAt_desc';
    }
    this.state.librarySortMode = this.state.activeSort;

    const savedRepeat = getSavedState('repeatMode');

    if (savedRepeat) {
      this.state.repeatMode = savedRepeat;
    }

    const savedShuffle = getSavedState('isShuffle');

    if (savedShuffle !== null) {
      this.state.isShuffle = savedShuffle;
    }

    this.initializeDynamicUI();
    this.bindEvents();
    this.setupMarqueeObserver();
    this.setupSwipeDismissals();

    const lastTrackId = getSavedState('lastTrackId');

    const savedPlaybackPosition = getSavedState('lastPlaybackPosition');

    let restoredPlaybackPosition = Number.isFinite(Number(savedPlaybackPosition))
      ? Math.max(0, Number(savedPlaybackPosition))
      : 0;

    try {
      const nativeBridge = window.AuraSoundNative;
      if (nativeBridge && typeof nativeBridge.getSavedPlaybackState === 'function') {
        const nativeState = JSON.parse(nativeBridge.getSavedPlaybackState() || '{}');
        if (nativeState.trackId && nativeState.trackId === lastTrackId) {
          const nativePosition = Number(nativeState.position);
          if (Number.isFinite(nativePosition) && nativePosition >= 0) {
            restoredPlaybackPosition = nativePosition;
          }
        }
      }
    } catch (_) {}

    this.state.currentPlaybackPosition = restoredPlaybackPosition;

    const savedQueue = getSavedState('queue');

    const savedQueueIdx = getSavedState('queueIndex');

    const savedPlaybackContext = getSavedState('sourcePlaylist');

    if (Array.isArray(savedQueue)) {
      // Reuse the library records so playing a restored duplicate cannot overwrite newer edits or counts.
      this.state.queue = savedQueue.map(track => this.getTrackById(track.id) || track);
    }
    if (this.state.isShuffle) {
      Object.assign(this, restoreShuffleOrder(this.state.queue, getSavedState('shuffleSource'), getSavedState('shufflePositions')));
    }
    if (lastTrackId) {
      this.state.currentTrackId = lastTrackId;
      if (Number.isInteger(savedQueueIdx)) this.state.queueIndex = savedQueueIdx;

      if (savedPlaybackContext) {
        const currentForContext = this.getCurrentTrack();
        this.state.playbackContext = this.normalizePlaybackContext(savedPlaybackContext, currentForContext);
      }

      const track = this.getCurrentTrack();

      if (track) {
        await this.player.loadTrack(track, this.state.currentPlaybackPosition, { skipNativeLoad: true });
        this.syncNativeQueue();
        this.sendNativeMessage('repeat', { mode: this.state.repeatMode });

        this.updatePlayerUI(track);
        this.updateMediaSession(track);
      }
    }
    this.renderAll();
    this.updateSettingsUI();
  }

  async persistPlaybackPosition(position = this.player.getCurrentTime()) {
    if (!this.state.currentTrackId) return;

    const numericPosition = Number(position);
    if (!Number.isFinite(numericPosition) || numericPosition < 0) return;

    this.state.currentPlaybackPosition = numericPosition;
    this.lastPlaybackPositionPersistAt = performance.now();

    const trackId = this.state.currentTrackId;
    await this.storage.savePlaybackState(trackId, numericPosition);
  }

  queueStateEntries() {
    const { queue, queueIndex, isShuffle } = this.state;
    return [
      { key: 'queue', value: queue },
      { key: 'queueIndex', value: queueIndex },
      { key: 'isShuffle', value: isShuffle },
      { key: 'shuffleSource', value: isShuffle ? this.shuffleSource : null },
      { key: 'shufflePositions', value: isShuffle ? this.shufflePositions : null }
    ];
  }

  async appendToQueue(tracks) {
    if (!tracks.length) return;
    const { queue, isShuffle } = this.state;
    if (isShuffle) {
      this.shuffleSource = this.shuffleSource.concat(tracks.map(track => track.id));
      this.shufflePositions = this.shufflePositions.concat(tracks.map((_, i) => queue.length + i));
    }
    this.state.queue = queue.concat(tracks);
    this.syncNativeQueue();
    this.refreshQueueIfOpen();
    await this.storage.saveStateEntries(this.queueStateEntries());
  }

  async editUpcomingQueue(indices) {
    const { queue, queueIndex, isShuffle } = this.state;
    const split = queueIndex + 1;
    const next = queue.slice(0, split).concat(indices.map(i => queue[i]));
    if (isShuffle) {
      const positions = this.shufflePositions;
      const kept = positions.slice(0, split).concat(indices.map(i => positions[i]));
      Object.assign(this, restoreShuffleOrder(next, this.shuffleSource, kept));
    }
    this.state.queue = next;
    this.syncNativeQueue();
    await this.storage.saveStateEntries(this.queueStateEntries());
  }

  syncNativeQueue({ restart = false } = {}) {
    let nativeQueue = this.state.queue;
    let nativeIndex = this.state.queueIndex;
    const currentTrack = this.getCurrentTrack();

    const currentIndex =
      currentTrack && nativeQueue[nativeIndex]?.id === currentTrack.id
        ? nativeIndex
        : nativeQueue.findIndex(track => track.id === currentTrack?.id);
    if (currentTrack && currentIndex < 0) {
      if (this.state.isShuffle) {
        this.shuffleSource = [currentTrack.id, ...this.shuffleSource];
        this.shufflePositions = [0, ...this.shufflePositions.map(p => p + 1)];
      }
      nativeQueue = [currentTrack, ...nativeQueue];
      this.state.queue = nativeQueue;
      this.state.queueIndex = nativeIndex = 0;
    } else if (currentTrack) {
      this.state.queueIndex = nativeIndex = currentIndex;
    }

    this.sendNativeMessage('queue', {
      items: this.nativeQueueItems(nativeQueue),
      index: nativeIndex,
      currentTrackId: currentTrack?.id || '',
      repeatMode: this.state.repeatMode,
      shuffle: false,
      restart,
      position: restart ? 0 : this.state.currentPlaybackPosition
    });
  }

  nativeQueueItems(queue) {
    const context = this.state.playbackContext;
    const lookup = this.buildArtworkLookup();
    // References are local to this message. The legacy Android bridge needs inline covers.
    const covers = typeof window.AuraSoundNative?.postMessage === 'function' ? new Map() : null;
    return queue.map((track, index) => {
      const item = {
        trackId: track.id,
        title: track.title || 'AuraSound',
        artist: track.artist || '',
        album: this.trackAlbumName(track, context),
        filePath: track.filePath || ''
      };
      const artwork = this.getTrackArtworkData(track, lookup, context);
      const first = covers?.get(artwork);
      if (first !== undefined) {
        item.artworkIndex = first;
      } else {
        item.artworkData = artwork;
        if (artwork) covers?.set(artwork, index);
      }
      return item;
    });
  }

  sendNativeMessage(type, payload = {}) {
    try {
      if (typeof window.AuraSoundNative?.postMessage === 'function') {
        window.AuraSoundNative.postMessage(JSON.stringify({ type, ...payload }));
        return true;
      }

      if (typeof window.Android?.handleMediaEvent === 'function') {
        window.Android.handleMediaEvent(JSON.stringify({ type, ...payload }));
        return true;
      }
    } catch (err) {
      console.warn('[AuraSound Native Bridge]', err);
    }

    return false;
  }

  setTheme(savedTheme) {
    this.state.settings.theme = 'dark';
    if (localStorage.getItem('theme') !== 'dark') localStorage.setItem('theme', 'dark');
    if (savedTheme !== 'dark') void this.storage.saveStateKey('theme', 'dark');
    document.documentElement.setAttribute('data-theme', 'dark');
  }

  bindEvents() {
    const updateHoverInput = event => {
      const hovering = event.pointerType === 'mouse' || (event.pointerType === 'pen' && event.buttons === 0);
      document.documentElement.classList.toggle('can-hover', hovering);
    };
    for (const type of ['pointerover', 'pointerdown', 'pointermove']) {
      document.addEventListener(type, updateHoverInput, { capture: true, passive: true });
    }
    document.querySelectorAll('.nav-btn[data-target-view]').forEach(btn => {
      btn.addEventListener('click', e => {
        this.closeCreateMenu();
        const target = e.currentTarget.dataset.targetView;
        if (target === 'search' && this.state.activeView === 'search') {
          document.getElementById('global-search').focus();
          return;
        }
        if (target === 'home' && this.state.activeView === 'home') {
          document.getElementById('content-area').scrollTo({
            top: 0,
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
          });
          return;
        }
        this.switchView(target);
      });
    });

    document.getElementById('btn-profile')?.addEventListener('click', () => this.openProfileDrawer());
    document.getElementById('btn-close-profile-drawer')?.addEventListener('click', () => this.closeProfileDrawer());
    document.getElementById('profile-drawer-overlay')?.addEventListener('click', event => {
      if (event.target === event.currentTarget) this.closeProfileDrawer();
    });
    document.getElementById('btn-profile-settings')?.addEventListener('click', () => {
      this.closeProfileDrawer();
      this.switchView('settings');
    });
    document.getElementById('btn-settings-back')?.addEventListener('click', () => this.backFromSettings());
    document.getElementById('btn-nav-create')?.addEventListener('click', () => this.toggleCreateMenu());
    const libraryActions = document.querySelector('#library-add-sheet-overlay .sheet-menu-list');
    for (const button of document.querySelectorAll('#create-sheet-overlay .create-menu-item')) {
      const option = button.cloneNode(true);
      option.id = button.id.replace('btn-create-', 'btn-library-add-');
      libraryActions.appendChild(option);
    }
    document.getElementById('btn-library-add')?.addEventListener('click', () => {
      document.getElementById('library-add-sheet-overlay').classList.add('active');
    });
    for (const [prefix, close] of [
      ['btn-create-', () => this.closeCreateMenu()],
      ['btn-library-add-', () => this.closeOverlayWithAnimation('library-add-sheet-overlay')]
    ]) {
      document.getElementById(prefix + 'playlist')?.addEventListener('click', () => {
        close();
        this.openCreatePlaylistModal();
      });
      document.getElementById(prefix + 'music')?.addEventListener('click', () => {
        close();
        document.getElementById('audio-file-input')?.click();
      });
      document.getElementById(prefix + 'album')?.addEventListener('click', () => {
        close();
        this.openCreateAlbumModal();
      });
      document.getElementById(prefix + 'import')?.addEventListener('click', () => {
        close();
        this.importBackup();
      });
    }
    this.bindProfileDrawerGestures();

    document.querySelectorAll('.view .btn-back, .detail-navigation .btn-back').forEach(button => {
      button.addEventListener('click', () => this.navigateBackFromDetail());
    });

    document.getElementById('btn-modal-cancel').addEventListener('click', () => this.closeMusicImport());

    document.getElementById('audio-file-input').addEventListener('change', e => this.handleFileImport(e));

    document.getElementById('btn-export-backup').addEventListener('click', () => this.exportBackup());

    document.getElementById('btn-import-backup').addEventListener('click', () => this.importBackup());

    const libSearchInput = document.getElementById('library-search-input');

    const libClearBtn = document.getElementById('btn-clear-lib-search');

    document.getElementById('btn-library-search')?.addEventListener('click', event => {
      const box = document.getElementById('library-search-box');
      const opening = box.classList.toggle('hidden') === false;
      event.currentTarget.setAttribute('aria-expanded', String(opening));
      if (opening) {
        this.scrollMainContentToTop();
        libSearchInput.focus();
      } else {
        libClearBtn.click();
      }
    });

    libSearchInput.addEventListener('input', e => {
      libClearBtn.classList.toggle('hidden', !e.target.value);

      this.renderLibrary(e.target.value);
    });

    libClearBtn.addEventListener('click', () => {
      libSearchInput.value = '';
      libClearBtn.classList.add('hidden');

      this.renderLibrary('');
    });

    this.browse = bindBrowse(this);

    this.bindDetailSearch('playlist-search-input', 'btn-clear-playlist-search', query => {
      if (this.state.activePlaylistId) {
        this.renderPlaylistTracks(this.getPlaylist(this.state.activePlaylistId), query);
      }
    });
    this.bindCollectionDetailScroll();
    this.bindPlaylistSelection();

    document.getElementById('btn-open-sort').addEventListener('click', () => this.openSortSheet('library'));

    document.getElementById('btn-open-pl-sort').addEventListener('click', () => this.openSortSheet('playlist'));

    const playlistTools = {
      'btn-detail-pl-add': playlist => this.openPlaylistWorkspace(playlist, 'add'),
      'btn-detail-pl-edit': playlist => this.openPlaylistWorkspace(playlist, 'edit'),
      'btn-detail-pl-info': playlist => this.openPlaylistDetailsEditor(playlist)
    };
    for (const [id, open] of Object.entries(playlistTools)) {
      document.getElementById(id)?.addEventListener('click', () => {
        const playlist = this.getPlaylist(this.state.activePlaylistId);
        if (playlist) open(playlist);
      });
    }

    document.getElementById('btn-library-layout').addEventListener('click', () => {
      this.setViewMode(this.state.activeViewMode === 'grid' ? 'list' : 'grid');
    });


    document.getElementById('mini-player-clickable').addEventListener('click', () => this.openFullPlayer());

    document.getElementById('btn-close-full-player').addEventListener('click', () => this.closeFullPlayer());

    document.getElementById('btn-full-more').addEventListener('click', () => {
      const current = this.getCurrentTrack();
      if (current) this.openTrackContextMenu(current);
    });
    this.outputs = bindOutputs(this);
    bindPlayerTools(this);
    window.AuraSoundNative?.requestAudioOutput?.();
    const playerLayout = window.matchMedia(SPLIT_PLAYER_QUERY);
    const fullPlayer = document.getElementById('full-player');
    this.dockMotion = createDockMotion(fullPlayer, playerLayout);
    this.resetPlayerGesture = bindPlayerDismiss(fullPlayer, this.dockMotion, () => this.closeFullPlayer());
    document.getElementById('btn-expand-player').addEventListener('click', () => {
      if (playerLayout.matches && fullPlayer.classList.contains('active') && !fullPlayer.classList.contains('is-dismissing')) {
        this.setPlayerExpanded(!fullPlayer.classList.contains('player-expanded'));
      }
    });
    document.getElementById('full-artist-card').addEventListener('click', () => {
      const artist = this.getCurrentTrack()?.artist;
      if (!artist) return;
      this.closeFullPlayer();
      this.openArtistDetail(artist);
    });
    const syncPlayerLayout = () => {
      if (fullPlayer.classList.contains('is-dismissing')) return;
      const expanded = fullPlayer.classList.contains('player-expanded');
      if (fullPlayer.classList.contains('active') && !expanded && !playerLayout.matches) {
        this.restoreDock = true;
        fullPlayer.classList.remove('active', 'is-opening');
      } else if (this.restoreDock && playerLayout.matches) {
        this.restoreDock = false;
        if (this.getCurrentTrack()) fullPlayer.classList.add('active');
      } else {
        return;
      }
      this.setPlayerExpanded(false);
    };
    playerLayout.addEventListener('change', syncPlayerLayout);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) syncPlayerLayout();
    });
    fullPlayer.addEventListener('transitionend', event => {
      if (event.target === fullPlayer && event.propertyName === 'width') this.safeApplyMarquee();
    });

    const toggle = e => {
      e.stopPropagation();
      this.player.togglePlay();
    };

    document.getElementById('btn-mini-play').addEventListener('click', toggle);

    document.getElementById('btn-full-play').addEventListener('click', toggle);

    document.getElementById('btn-next').addEventListener('click', () => this.playNext(true));

    document.getElementById('btn-prev').addEventListener('click', () => this.playPrev());

    document.getElementById('btn-shuffle').addEventListener('click', () => this.toggleShuffle());

    document.getElementById('btn-repeat').addEventListener('click', () => this.toggleRepeat());

    document.getElementById('full-seek-bar').addEventListener('input', e => this.player.seek(e.target.value));

    document.getElementById('volume-bar').addEventListener('input', e => {
      const vol = e.target.value;
      e.target.style.setProperty('--volume-progress', vol + '%');

      this.player.setVolume(vol);

      this.storage.saveStateKey('volume', vol);
    });

    let timeUiFrame = 0;
    let lastMediaPositionUpdate = 0;
    let latestTimeUiState = null;
    const seekBar = document.getElementById('full-seek-bar');
    const progress = document.getElementById('mini-progress-fill');
    const currentLabel = document.getElementById('time-current');
    const durationLabel = document.getElementById('time-duration');

    this.player.on('timeupdate', ({ currentTime, duration }) => {
      const pct = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
      latestTimeUiState = { currentTime, duration, pct };

      if (!timeUiFrame) {
        timeUiFrame = requestAnimationFrame(() => {
          timeUiFrame = 0;
          const latest = latestTimeUiState;
          if (!latest) return;

          if (seekBar) {
            seekBar.value = latest.pct;
            seekBar.style.setProperty('--seek-progress', `${latest.pct}%`);
          }
          if (progress) progress.style.setProperty('--mini-progress', String(latest.pct / 100));
          const currentText = formatTime(latest.currentTime);
          const durationText = formatTime(latest.duration);
          if (currentLabel && currentLabel.textContent !== currentText) currentLabel.textContent = currentText;
          if (durationLabel && durationLabel.textContent !== durationText) durationLabel.textContent = durationText;
        });
      }

      const now = performance.now();
      this.state.currentPlaybackPosition = Math.max(0, currentTime);

      if (now - this.lastPlaybackPositionPersistAt >= 1000 && this.state.currentTrackId) {
        void this.persistPlaybackPosition(currentTime);
      }

      if (duration > 0 && now - lastMediaPositionUpdate >= 500) {
        lastMediaPositionUpdate = now;
        this.updateMediaPosition(currentTime, duration);
      }
    });

    this.player.on('loadedmetadata', duration => {
      document.getElementById('time-duration').textContent = formatTime(duration);

      if (this.state.currentTrackId) {
        const track = this.getCurrentTrack();

        if (track && track.duration !== duration) {
          track.duration = duration;

          this.storage.saveTrack(track);
        }
      }
    });

    this.player.on('playstate', isPlaying => {
      this.state.isPlaying = isPlaying;

      const miniPlay = document.getElementById('btn-mini-play');
      miniPlay.querySelector('use').setAttribute('href', isPlaying ? '#icon-pause' : '#icon-play');
      miniPlay.setAttribute('aria-label', isPlaying ? '일시정지' : '재생');

      const fullPlay = document.getElementById('btn-full-play');
      fullPlay.querySelector('use').setAttribute('href', isPlaying ? '#icon-pause' : '#icon-play');
      fullPlay.setAttribute('aria-label', isPlaying ? '일시정지' : '재생');

      this.updatePlaylistPlayButton();

      this.updateActiveTrackHighlights();
      this.updateHomeNowPlayingIndicators();

      if (!isPlaying && this.state.currentTrackId) {
        void this.persistPlaybackPosition(this.player.getCurrentTime());
      }

      const current = this.getCurrentTrack();

      if (current) {
        this.updateMediaSession(current);
      }
    });

    document.querySelectorAll('.bottom-sheet-overlay').forEach(overlay => {
      const backdrop = document.createElement('div');
      backdrop.className = 'sheet-backdrop';
      backdrop.setAttribute('aria-hidden', 'true');
      overlay.prepend(backdrop);
      backdrop.addEventListener('pointerdown', event => {
        if (event.isPrimary && event.button === 0) backdrop.setPointerCapture(event.pointerId);
      });
      backdrop.addEventListener('pointerup', event => {
        if (backdrop.hasPointerCapture(event.pointerId)) this.closeOverlayWithAnimation(overlay.id);
      });
      backdrop.addEventListener('click', () => this.closeOverlayWithAnimation(overlay.id));
    });
    document.getElementById('modal-overlay').addEventListener('click', event => {
      if (event.target === event.currentTarget) this.closeMusicImport();
    });

    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (
        this.dismissConfirmation ||
        this.closeNameDialog ||
        this.closeCollectionWorkspace ||
        this._backFromCoverEditor ||
        this.closeCollectionDetails ||
        document.querySelector('.bottom-sheet-overlay.active, #modal-overlay.active, #profile-drawer-overlay.active')
      ) {
        event.preventDefault();
        this.handleBackNavigation();
      }
    });

    this.queueSheet = bindQueueSheet(this);
    document.getElementById('btn-open-queue').onclick = () => this.queueSheet.open();

    document.getElementById('btn-playlist-more').addEventListener('click', () => this.openPlaylistMenu());

    document.getElementById('btn-reset-data').addEventListener('click', () => this.resetAppData());

    window.addEventListener('resize', () => this.safeApplyMarquee());
  }

  async ensureTrackDurations() {
    const tracksWithMissingDuration = this.state.tracks.filter(
      track => !Number.isFinite(Number(track.duration)) || Number(track.duration) <= 0
    );

    for (const track of tracksWithMissingDuration) {
      try {
        const duration = await this.resolveTrackDuration(track);
        if (duration > 0 && duration !== track.duration) {
          track.duration = duration;
          await this.storage.saveTrack(track);
        }
      } catch (error) {
        console.warn('[AuraSound Duration] 곡 길이 확인 실패:', track.fileName, error);
      }
    }
  }

  async resolveTrackDuration(track) {
    let blob = track.fileBlob || (this.browserAudio ? await this.storage.getBrowserAudioFile(track.id) : null);

    if (!blob && track.filePath && NativeMusicStorage.isAvailable()) {
      const duration = NativeMusicStorage.getDuration(track.filePath);
      if (duration > 0) return duration;
      blob = await NativeMusicStorage.readAsBlob(track.filePath, track.fileType || 'audio/*');
    }

    if (!blob) return 0;

    const url = URL.createObjectURL(blob);

    try {
      const audio = document.createElement('audio');
      audio.preload = 'metadata';

      return await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timeout);
          audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
          audio.removeEventListener('error', handleError);
          audio.removeAttribute('src');
          audio.load();
        };

        const handleLoadedMetadata = () => {
          const duration = Number(audio.duration);
          cleanup();
          resolve(Number.isFinite(duration) && duration > 0 ? duration : 0);
        };

        const handleError = () => {
          cleanup();
          reject(new Error('오디오 메타데이터를 읽을 수 없습니다.'));
        };

        const timeout = setTimeout(() => {
          cleanup();
          resolve(0);
        }, 5000);
        audio.addEventListener('loadedmetadata', handleLoadedMetadata, { once: true });
        audio.addEventListener('error', handleError, { once: true });
        audio.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  getRecentQueries() {
    try {
      const terms = JSON.parse(localStorage.getItem('recentQueries'));
      return Array.isArray(terms) ? terms.filter(term => typeof term === 'string' && term.trim()).slice(0, 12) : [];
    } catch {
      return [];
    }
  }

  async exportBackup() {
    if (!NativeMusicStorage.isAvailable() || typeof window.AuraSoundNative?.exportBackup !== 'function') {
      alert('이 기능은 AuraSound Android 앱에서 사용할 수 있습니다.');
      return;
    }

    if (window.__auraSoundBackupBusy) return;
    window.__auraSoundBackupBusy = true;
    try {
      const [tracks, playlists, appState, coverSources] = await Promise.all([
        this.storage.getAllTracks(),
        this.storage.getAllPlaylists(),
        this.storage.getAllState(),
        this.storage.getAllCoverSources()
      ]);
      if (!tracks.length && window.AuraSoundNative.listMusicFiles && JSON.parse(window.AuraSoundNative.listMusicFiles()).length) {
        window.__auraSoundBackupBusy = false;
        alert('음악 폴더에 파일이 남아 있어 빈 백업을 저장할 수 없습니다. 기존 백업을 보관해 주세요.');
        return;
      }
      const exportTracks = tracks.map((track, index) => ({
        ...track,
        backupFile: `${String(index + 1).padStart(4, '0')}_${(track.id || `track_${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_')}_${(track.fileName || 'audio').replace(/[^a-zA-Z0-9._-]/g, '_')}`
      }));

      // Defaults may never have been written on devices where the setting was left untouched.
      const snapshot = new Map([
        ['volume', Math.round(this.player.volume * 100)],
        ['viewMode', this.state.activeViewMode],
        ['activeSort', this.state.activeSort],
        ['repeatMode', this.state.repeatMode],
        ['libraryProfile', this.libraryPreferences.name],
        ['libraryMembers', [...this.libraryPreferences.members]],
        ['libraryPins', this.libraryPreferences.pins],
        ...appState.map(({ key, value }) => [key, value])
      ]);
      // The native player may be several seconds ahead of the last periodic write.
      if (this.state.currentTrackId) {
        snapshot.set('lastTrackId', this.state.currentTrackId);
        snapshot.set('lastPlaybackPosition', this.player.currentTrackId === this.state.currentTrackId
          ? this.player.getCurrentTime() : this.state.currentPlaybackPosition);
        snapshot.set('queue', this.state.queue);
        snapshot.set('queueIndex', this.state.queueIndex);
        snapshot.set('sourcePlaylist', this.state.playbackContext);
        snapshot.set('isShuffle', this.state.isShuffle);
        snapshot.set('shuffleSource', this.shuffleSource ?? null);
        snapshot.set('shufflePositions', this.shufflePositions ?? null);
        snapshot.set('repeatMode', this.state.repeatMode);
      }
      window.AuraSoundNative.exportBackup(
        JSON.stringify({
          tracks: exportTracks,
          playlists,
          appState: Array.from(snapshot, ([key, value]) => ({ key, value })),
          coverSources,
          recentQueries: this.getRecentQueries(),
          ...Object.fromEntries(BACKUP_LOCAL_MAPS.map(([key, field]) => [field, this.getStoredLocalObject(key)]))
        })
      );
    } catch (error) {
      window.__auraSoundBackupBusy = false;
      console.error('[AuraSound Backup] 내보내기 준비 실패:', error);
      alert('백업을 준비하지 못했습니다.');
    }
  }

  async importBackup() {
    if (!NativeMusicStorage.isAvailable() || typeof window.AuraSoundNative?.importBackup !== 'function') {
      alert('이 기능은 AuraSound Android 앱에서 사용할 수 있습니다.');
      return;
    }

    if (window.__auraSoundBackupBusy) return;
    window.__auraSoundBackupBusy = true;
    try {
      window.AuraSoundNative.importBackup();
    } catch (error) {
      await this.handleBackupResult('error', error.message);
    }
  }

  async handleBackupResult(type, payload) {
    if (type === 'progress') {
      this.backupProgress.updateImportProgress(payload);
      return;
    }
    if (type === 'imported') {
      try {
        await this.applyImportedBackup(payload);
      } finally {
        window.__auraSoundBackupBusy = false;
      }
      return;
    }
    window.__auraSoundBackupBusy = false;
    if (type === 'cancel') {
      document.getElementById('aura-import-progress')?.remove();
      return;
    }
    if (type === 'error') {
      const panel = document.getElementById('aura-import-progress');
      if (panel) panel.querySelector('#aura-import-message').textContent = `불러오기 실패: ${payload || '알 수 없는 오류'}`;
      console.error('[AuraSound Backup]', payload);
      if (panel) {
        panel.querySelector('#aura-import-close').hidden = false;
        panel.querySelector('#aura-import-progress-fill').style.width = '100%';
      } else alert(`백업 처리에 실패했습니다.\n${payload || ''}`.trim());
      return;
    }
    if (type === 'exported') alert('AuraSound 백업 파일을 저장했습니다.');
  }

  async applyImportedBackup(payload) {
    let data;
    let updatedTracks = 0;
    let updatedPlaylists = 0;
    let trackResults = [];
    let addedTracks = 0;
    let addedPlaylists = 0;
    try {
      data = JSON.parse(payload || '{}');
      const importedTracks = Array.isArray(data.tracks) ? data.tracks : [];
      const importedPlaylists = Array.isArray(data.playlists) ? data.playlists : [];
      trackResults = Array.isArray(data.trackResults) ? data.trackResults.map(item => ({ ...item })) : [];
      const resultById = new Map(trackResults.filter(item => item.id).map(item => [item.id, item]));

      const existingTracks = new Map(this.state.tracks.map(track => [track.id, track]));
      const existingPlaylists = new Map(this.state.playlists.map(playlist => [playlist.id, playlist]));
      for (const track of importedTracks) {
        if (!track?.id) continue;
        const existing = existingTracks.get(track.id);
        // Android has already resolved the audio path. Keep references held by the queue valid.
        await this.storage.saveTrack(track);
        if (existing) {
          for (const key of Object.keys(existing)) if (!Object.hasOwn(track, key)) delete existing[key];
          Object.assign(existing, track);
          updatedTracks++;
        } else {
          this.state.tracks.push(track);
          existingTracks.set(track.id, track);
          addedTracks++;
        }
        const successfulResult = resultById.get(track.id);
        if (successfulResult) {
          successfulResult.status = 'success';
          successfulResult.reason = '불러오기 성공';
        } else {
          const addedResult = {
            id: track.id,
            title: track.title || track.fileName || '이름 없는 곡',
            status: 'success',
            reason: '불러오기 성공'
          };
          trackResults.push(addedResult);
          resultById.set(track.id, addedResult);
        }
      }

      for (const playlist of importedPlaylists) {
        if (!playlist?.id) continue;
        const existing = existingPlaylists.get(playlist.id);
        const trackIds = Array.isArray(playlist.trackIds) ? playlist.trackIds.filter(id => existingTracks.has(id)) : [];
        const nextPlaylist = { ...playlist, trackIds };
        await this.storage.savePlaylist(nextPlaylist);
        if (existing) {
          for (const key of Object.keys(existing)) if (!Object.hasOwn(nextPlaylist, key)) delete existing[key];
          Object.assign(existing, nextPlaylist);
          updatedPlaylists++;
        } else {
          this.state.playlists.push(nextPlaylist);
          existingPlaylists.set(playlist.id, nextPlaylist);
          addedPlaylists++;
        }
      }
    } catch (error) {
      console.error('[AuraSound Backup] 불러오기 적용 실패:', error);
      const message =
        addedTracks || addedPlaylists || updatedTracks || updatedPlaylists
          ? `음악 ${addedTracks + updatedTracks}곡, 플레이리스트 ${addedPlaylists + updatedPlaylists}개를 복원했습니다. 나머지 데이터를 저장하지 못했습니다.`
          : '백업 파일을 적용하지 못했습니다.';
      const panel = document.getElementById('aura-import-progress');
      if (panel) {
        panel.querySelector('#aura-import-message').textContent = message;
        panel.querySelector('#aura-import-close').hidden = false;
      } else alert(message);
      return;
    }

    const warnings = await this.restoreBackupPreferences(data);
    if (updatedTracks || updatedPlaylists)
      warnings.unshift(`음악 ${updatedTracks}곡, 플레이리스트 ${updatedPlaylists}개 갱신`);
    try {
      this.renderAll();
      this.updateSettingsUI();
    } catch (error) {
      console.warn('[AuraSound Backup] 보관함 화면 갱신 실패:', error);
      warnings.push('화면을 갱신하지 못했습니다. 앱을 다시 열면 저장된 보관함을 확인할 수 있습니다.');
    }
    this.backupProgress.showImportSummary(trackResults, addedTracks, addedPlaylists, warnings);
  }

  async restoreBackupPreferences(data) {
    const failed = [];
    for (const [key, field, label] of BACKUP_LOCAL_MAPS) {
      const values = data[field];
      const isValid = field.endsWith('Covers')
        ? value => typeof value === 'string' && value
        : value => Array.isArray(value) && value.every(id => typeof id === 'string');
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const entries = Object.entries(values).filter(([id, value]) => id && isValid(value));
      if (!entries.length) continue;
      try {
        const existing = this.getStoredLocalObject(key);
        if (entries.every(([id, value]) => existing[id] === value)) continue;
        const incoming = Object.fromEntries(entries);
        const merged = { ...existing, ...incoming };
        localStorage.setItem(key, JSON.stringify(merged));
      } catch (error) {
        console.warn('[AuraSound Backup] 복원 실패:', label, error);
        failed.push(label);
      }
    }

    if (Array.isArray(data.recentQueries) && data.recentQueries.length) {
      try {
        const terms = [...data.recentQueries, ...this.getRecentQueries()];
        const recent = [...new Set(terms.filter(q => typeof q === 'string' && q.trim()))].slice(0, 12);
        localStorage.setItem('recentQueries', JSON.stringify(recent));
      } catch {
        failed.push('최근 검색 기록');
      }
    }
    for (const source of Array.isArray(data.coverSources) ? data.coverSources : []) {
      if (typeof source?.id !== 'string' || !/^(artist|album|track|playlist):./.test(source.id) ||
          typeof source.sourceData !== 'string' || !source.sourceData.startsWith('data:image/')) continue;
      try {
        await this.storage.saveCoverSource(source);
      } catch {
        if (!failed.includes('커버 원본 및 자르기 정보')) failed.push('커버 원본 및 자르기 정보');
      }
    }

    const playback = new Map();
    const settings = new Map();
    let settingsFailed = false;
    for (const item of Array.isArray(data.appState) ? data.appState : []) {
      if (typeof item?.key !== 'string' || !item.key || !Object.hasOwn(item, 'value')) continue;
      try {
        if (['lastTrackId', 'lastPlaybackPosition', 'queue', 'queueIndex', 'sourcePlaylist', 'isShuffle', 'shuffleSource', 'shufflePositions'].includes(item.key)) {
          playback.set(item.key, item.value);
          continue;
        }
        if (item.key.startsWith(ALBUM_RELEASE_PREFIX)) {
          const release = albumReleaseInfo(item.value);
          await this.storage.saveStateKey(item.key, release);
          this.albumReleases.set(item.key.slice(ALBUM_RELEASE_PREFIX.length), release);
        } else if (item.key.startsWith(ALBUM_COLLECTION_PREFIX)) {
          const record = readAlbumCollection(item.value);
          if (!record) continue;
          await this.storage.saveStateKey(item.key, record);
          this.albumCollections.set(item.key.slice(ALBUM_COLLECTION_PREFIX.length), record);
          this._assignedAlbums = null;
        } else {
          const value = item.value;
          await this.storage.saveStateKey(item.key, value);
          this.readCollectionPreference(item.key, value);
          settings.set(item.key, value);
        }
      } catch (error) {
        console.warn('[AuraSound Backup] 설정 복원 실패:', item.key, error);
        settingsFailed = true;
      }
    }
    try {
      this.applyBackupSettings(settings);
      await this.restorePlayback(playback);
    } catch (error) {
      console.warn('[AuraSound Backup] 재생 상태 복원 실패:', error);
      failed.push('재생 상태');
    }
    if (settingsFailed) failed.push('일부 설정');
    return failed.length ? [`복원하지 못한 항목: ${failed.join(', ')}`] : [];
  }

  applyBackupSettings(settings) {
    const volume = settings.get('volume');
    if (Number.isFinite(volume)) {
      this.player.setVolume(volume);
      const bar = document.getElementById('volume-bar');
      if (bar) {
        bar.value = volume;
        bar.style.setProperty('--volume-progress', bar.value + '%');
      }
    }
    const mode = settings.get('viewMode');
    if (mode === 'list' || mode === 'grid') {
      this.state.activeViewMode = mode;
      if (document.getElementById('btn-library-layout')) this.applyViewModeUI();
    }
    const sort = settings.get('activeSort') === 'artist_asc' ? 'title_asc' : settings.get('activeSort');
    if (Object.hasOwn(this.sortOptions, sort)) this.state.activeSort = this.state.librarySortMode = sort;
    const repeat = settings.get('repeatMode');
    if (['all', 'one', 'off'].includes(repeat)) {
      this.state.repeatMode = repeat;
      this.sendNativeMessage('repeat', { mode: repeat });
    }
  }

  async restorePlayback(values) {
    if (!values.size) return;
    // Map old paths and artwork to the actual restored songs, retaining duplicate queue entries.
    const track = this.getTrackById(values.get('lastTrackId'));
    const source = values.get('queue');
    const positions = values.get('shufflePositions');
    const keptPositions = [];
    const queue = [];
    let index = -1;
    if (Array.isArray(source)) {
      source.forEach((entry, i) => {
        const song = this.getTrackById(typeof entry === 'string' ? entry : entry?.id);
        if (!song) return;
        if (i === values.get('queueIndex') && song === track) index = queue.length;
        queue.push(song);
        if (Array.isArray(positions)) keptPositions.push(positions[i]);
      });
    }
    if (track && index < 0) index = queue.indexOf(track);
    if (track && index < 0) {
      queue.unshift(track);
      index = 0;
    }
    const seconds = values.get('lastPlaybackPosition');
    const position = track && Number.isFinite(seconds) ? Math.max(0, Math.min(seconds, track.duration || Infinity)) : 0;
    const context = values.get('sourcePlaylist');
    const playbackContext = track ? this.normalizePlaybackContext(context, track) : null;
    const replaceQueue = Boolean(track || (!this.getCurrentTrack() && queue.length));
    const isShuffle = values.get('isShuffle') === true;
    const restored = { isShuffle, shuffleSource: null, shufflePositions: null };
    if (isShuffle) {
      const order = replaceQueue
        ? restoreShuffleOrder(queue, values.get('shuffleSource'), keptPositions)
        : restoreShuffleOrder(this.state.queue, this.shuffleSource, this.shufflePositions);
      Object.assign(restored, order);
    }
    if (replaceQueue) {
      Object.assign(restored, { queue, queueIndex: index, lastTrackId: track?.id ?? null,
        lastPlaybackPosition: position, sourcePlaylist: playbackContext });
    }
    if (track && !this.player.paused) this.player.pause();
    await this.storage.saveStateEntries(Object.entries(restored).map(([key, value]) => ({ key, value })));
    this.state.isShuffle = isShuffle;
    this.shuffleSource = restored.shuffleSource;
    this.shufflePositions = restored.shufflePositions;
    if (restored.queue) {
      Object.assign(this.state, { queue, queueIndex: index, currentTrackId: track?.id ?? null,
        currentPlaybackPosition: position, playbackContext });
    }
    if (track) {
      await this.player.loadTrack(track, position, { skipNativeLoad: true });
      this.syncNativeQueue();
      this.sendNativeMessage('seek', { position });
      this.updatePlayerUI(track);
      this.updateMediaSession(track);
      this.refreshQueueIfOpen();
    } else if (document.getElementById('btn-repeat')) this.updatePlaybackModes();
    if (values.get('lastTrackId') && !track) throw new Error('마지막 재생 곡이 없습니다.');
  }

  async migrateTracksToNativeStorage() {
    if (!NativeMusicStorage.isAvailable()) return;

    let changed = false;

    for (const track of this.state.tracks) {
      if (track.filePath && !track.fileBlob) continue;
      if (!track.fileBlob) continue;

      try {
        const relativePath = await NativeMusicStorage.importFile(track.fileBlob, track.id);

        track.filePath = relativePath;


        track.fileSize = track.fileBlob.size;
        track.fileType = track.fileBlob.type || track.fileType || 'audio/*';
        delete track.fileBlob;

        await this.storage.saveTrack(track);
        changed = true;
      } catch (error) {
        console.error('[AuraSound Storage] 기존 음악 이전 실패:', track.fileName, error);
      }
    }

    if (changed) this.updateSettingsUI();
  }

  migrateTrackData() {
    this.state.tracks.forEach(t => {
      if (t.album === 'Local File') {
        t.album = '';
      }

      t.albumArtist = t.albumArtist || '';

      t.genre = t.genre || '';

      t.year = t.year || '';

      t.trackNumber = t.trackNumber || '';

      t.discNumber = t.discNumber || '';

      t.comment = t.comment || '';

      t.artworkData = t.artworkData || '';
      t.customCoverData = t.customCoverData || '';
      if (typeof t.coverFollowsAlbum !== 'boolean') t.coverFollowsAlbum = true;

      t.fileSize = t.fileSize || t.fileBlob?.size || 0;

      t.fileType = t.fileType || t.fileBlob?.type || 'audio/*';
    });
  }

  async migratePlaylistData() {
    for (const playlist of this.state.playlists) {
      let changed = false;
      if (!('coverData' in playlist)) {
        playlist.coverData = '';
        changed = true;
      }
      if ('pinned' in playlist) {
        delete playlist.pinned;
        changed = true;
      }
      if (changed) await this.storage.savePlaylist(playlist);
    }
  }

  initializeDynamicUI() {
    const info = document.querySelector('#view-settings .settings-section:last-child .desc');

    if (info) {
      info.textContent = `AuraSound v${APP_VERSION}`;
    }
  }

  confirmTrackDeletion(id) {
    const track = this.getTrackById(id);
    if (!track) return;
    const title = track.title || track.fileName || '이 곡';
    this.confirmDeletion('노래', `${title}을(를) 이 기기에서 완전히 삭제하시겠어요?`, () => this.deleteTracks([track]));
  }

  async deleteTracks(tracks) {
    if (this.storage.library && typeof this.storage.library.removeTracks !== 'function') {
      throw new Error('곡 삭제를 지원하지 않는 보관함입니다.');
    }
    const removed = new Set();
    let failure;
    for (const track of tracks) {
      if (!this.getTrackById(track.id)) continue;
      try {
        if (track.filePath && !NativeMusicStorage.deleteFile(track.filePath)) {
          throw new Error('음악 파일 삭제 실패');
        }
        removed.add(track.id);
      } catch (error) {
        failure = error;
        break;
      }
    }
    if (removed.size) await this.commitTrackRemoval(removed);
    if (failure) throw failure;
  }

  async commitTrackRemoval(removed) {
    const keep = id => !removed.has(id);
    const updates = [];
    for (const playlist of this.state.playlists) {
      if (playlist.trackIds.some(id => removed.has(id))) {
        updates.push({ ...playlist, trackIds: playlist.trackIds.filter(keep) });
      }
    }
    const albums = new Map();
    for (const [id, album] of this.albumCollections) {
      if (album.trackIds.some(trackId => removed.has(trackId))) {
        albums.set(id, { ...album, trackIds: album.trackIds.filter(keep) });
      }
    }

    const { currentTrackId, queue, queueIndex, playbackContext } = this.state;
    const stop = removed.has(currentTrackId);
    let nextIndex = stop ? -1 : queueIndex;
    const nextQueue = queue.filter((track, index) => {
      if (keep(track.id)) return true;
      if (!stop && index < queueIndex) nextIndex--;
      return false;
    });
    const source = stop
      ? null
      : playbackContext?.trackIds
        ? { ...playbackContext, trackIds: playbackContext.trackIds.filter(keep) }
        : playbackContext;
    const entries = Array.from(albums, ([id, value]) => ({ key: ALBUM_COLLECTION_PREFIX + id, value }));
    entries.push({ key: 'queue', value: nextQueue }, { key: 'queueIndex', value: nextIndex });
    if (source !== playbackContext) entries.push({ key: 'sourcePlaylist', value: source });
    if (stop) entries.push({ key: 'lastTrackId', value: null }, { key: 'lastPlaybackPosition', value: 0 });
    const shuffle = this.state.isShuffle
      ? restoreShuffleOrder(nextQueue, this.shuffleSource, this.shufflePositions?.filter((_, i) => keep(queue[i].id)))
      : { shuffleSource: this.shuffleSource?.filter(keep), shufflePositions: null };
    if (shuffle.shuffleSource) {
      entries.push({ key: 'shuffleSource', value: shuffle.shuffleSource },
        { key: 'shufflePositions', value: shuffle.shufflePositions });
    }
    await this.storage.removeTracks([...removed], updates, entries);

    this.state.tracks = this.state.tracks.filter(track => keep(track.id));
    const changed = new Map(updates.map(item => [item.id, item.trackIds]));
    for (const playlist of this.state.playlists) {
      if (changed.has(playlist.id)) playlist.trackIds = changed.get(playlist.id);
    }
    for (const [id, album] of albums) this.albumCollections.set(id, album);
    this._assignedAlbums = null;
    Object.assign(this, shuffle);
    this.state.queue = nextQueue;
    this.state.queueIndex = nextIndex;
    this.state.playbackContext = source;
    if (stop) {
      this.state.currentTrackId = null;
      this.state.currentPlaybackPosition = 0;
      this.playbackRequest++;
      this.player.releaseTrack(currentTrackId);
      document.getElementById('mini-player').classList.add('hidden');
      this.closeFullPlayer();
    }
    this.syncNativeQueue();
    this.refreshQueueIfOpen();
    this.refreshTrackViews();
    this.updateSettingsUI();
  }

  setAudioOutput(kind, name, canSwitch, devices) {
    this.outputs?.update(kind, name, canSwitch, devices);
  }

  updateMiniPlayerColor(artwork = '') {
    const playerStyle = document.documentElement.style;
    const artworkKey = artwork || '';
    if (this._miniPlayerColorArtwork === artworkKey) return;
    this._miniPlayerColorArtwork = artworkKey;
    const requestId = (this._miniPlayerColorRequest || 0) + 1;
    this._miniPlayerColorRequest = requestId;
    playerStyle.removeProperty('--playing-artwork-color');
    playerStyle.removeProperty('--mini-cover-color');
    if (!artworkKey) return;

    const fallback = () => {
      if (this._miniPlayerColorRequest === requestId && /^data:image\/[^,]*;base64,/i.test(artworkKey)) {
        window.AuraSoundNative?.getArtworkPaletteColor?.(artworkKey, String(requestId));
      }
    };
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      if (this._miniPlayerColorRequest !== requestId) return;
      const color = this.sampleArtworkColor(image);
      if (color) this.setMiniPlayerPaletteColor(requestId, color);
      else fallback();
    };
    image.onerror = fallback;
    image.src = artworkKey;
  }

  sampleArtworkColor(image) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 112;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return null;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const colors = new Map();
      let dominant = null;
      for (let index = 0; index < pixels.length; index += 4) {
        const alpha = pixels[index + 3] / 255;
        if (alpha < 0.08) continue;
        const red = pixels[index],
          green = pixels[index + 1],
          blue = pixels[index + 2];
        const key = ((red >> 5) * 8 + (green >> 5)) * 8 + (blue >> 5);
        let group = colors.get(key);
        if (!group) {
          group = { red: 0, green: 0, blue: 0, weight: 0 };
          colors.set(key, group);
        }
        group.red += red * alpha;
        group.green += green * alpha;
        group.blue += blue * alpha;
        group.weight += alpha;
        if (!dominant || group.weight > dominant.weight) dominant = group;
      }
      if (!dominant) return null;
      let selected = dominant;
      let best = 0;
      for (const group of colors.values()) {
        const channels = [group.red, group.green, group.blue].map(sum => sum / group.weight);
        const peak = Math.max(...channels);
        const chroma = peak - Math.min(...channels);
        if (chroma < 20 || group.weight < (pixels.length / 4) * 0.008) continue;
        const midtone = Math.min(1, peak / 80, (255 - peak) / 65);
        const score = chroma * Math.sqrt(group.weight) * midtone;
        if (score > best) {
          best = score;
          selected = group;
        }
      }
      return (
        '#' +
        ['red', 'green', 'blue']
          .map(channel =>
            Math.round(selected[channel] / selected.weight)
              .toString(16)
              .padStart(2, '0')
          )
          .join('')
      );
    } catch (_) {
      return null;
    }
  }

  setMiniPlayerPaletteColor(requestId, color) {
    if (Number(requestId) !== this._miniPlayerColorRequest || !/^#[\da-f]{6}$/i.test(color || '')) return;
    const style = document.documentElement.style;
    style.setProperty('--playing-artwork-color', color);
    const rgb = color
      .slice(1)
      .match(/../g)
      .map(pair => parseInt(pair, 16));
    const peak = Math.max(...rgb);
    const saturation = peak ? 1 - Math.min(...rgb) / peak : 0;
    const intensity = Math.max(0, Math.min(1, (saturation - 0.42) / 0.12));
    const gain = Math.min(1 / (saturation || 1), 1 + 0.1 * intensity);
    const ceiling = 84 + 8 * intensity;
    const scale = ceiling / Math.max(ceiling, peak);
    const background = rgb.map(value => Math.round((peak - (peak - value) * gain) * scale));
    style.setProperty('--mini-cover-color', 'rgb(' + background.join(',') + ')');
  }

  initCoverIconSizing() {
    const coverSelector = [
      '.quick-card-art',
      '.media-card-art',
      '.track-artwork',
      '.mini-album-art',
      '.playlist-cover-large',
      '.artist-list-art'
    ].join(',');

    const pendingCovers = new Set();
    let sizingFrame = 0;
    const resizeCoverIcon = element => {
      if (!element) return;
      pendingCovers.add(element);
      if (sizingFrame) return;
      sizingFrame = requestAnimationFrame(() => {
        sizingFrame = 0;
        const measurements = [];
        for (const cover of pendingCovers) {
          if (!cover.isConnected) continue;
          const icon = cover.querySelector(':scope > .material-symbols-rounded');
          if (!icon) continue;
          const rect = cover.getBoundingClientRect();
          const size = Math.min(rect.width, rect.height) / 2.5;
          if (size > 0) measurements.push({ icon, fontSize: `${size}px` });
        }
        pendingCovers.clear();
        for (const { icon, fontSize } of measurements) {
          if (icon.style.fontSize !== fontSize) icon.style.fontSize = fontSize;
        }
      });
    };

    const observeCover = element => {
      if (!element || this.coverIconObserved.has(element)) return;
      this.coverIconObserved.add(element);
      resizeCoverIcon(element);
      this.coverIconResizeObserver?.observe(element);
    };

    if (typeof ResizeObserver !== 'undefined') {
      this.coverIconResizeObserver = new ResizeObserver(entries => {
        entries.forEach(entry => resizeCoverIcon(entry.target));
      });
    }

    const scan = root => {
      if (!root) return;
      if (root.nodeType === Node.ELEMENT_NODE && root.matches(coverSelector)) observeCover(root);
      root.querySelectorAll?.(coverSelector).forEach(observeCover);
    };

    scan(document.body);

    if (typeof MutationObserver !== 'undefined') {
      this.coverIconMutationObserver = new MutationObserver(mutations => {
        mutations.forEach(mutation => {
          if (mutation.target.matches?.(coverSelector)) resizeCoverIcon(mutation.target);
          mutation.addedNodes.forEach(node => {
            if (node.nodeType === Node.ELEMENT_NODE) scan(node);
          });
          mutation.removedNodes.forEach(node => {
            if (node.nodeType !== Node.ELEMENT_NODE || node.isConnected) return;
            const covers = [...node.querySelectorAll(coverSelector)];
            if (node.matches(coverSelector)) covers.push(node);
            covers.forEach(cover => {
              this.coverIconResizeObserver?.unobserve(cover);
              this.coverIconObserved.delete(cover);
              pendingCovers.delete(cover);
            });
          });
        });
      });
      this.coverIconMutationObserver.observe(document.body, { childList: true, subtree: true });
    }

    if (!this.coverIconResizeObserver) {
      window.addEventListener('resize', () => {
        document.querySelectorAll(coverSelector).forEach(resizeCoverIcon);
      });
    }
  }

  setCoverElement(element, data, icon = 'music_note') {
    if (!element) return;

    element.innerHTML = '';

    if (data) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = data;
      img.addEventListener(
        'error',
        () => {
          element.innerHTML = `<span class="material-symbols-rounded">${icon}</span>`;
        },
        { once: true }
      );
      element.appendChild(img);
      return;
    }

    element.innerHTML = `
      <span class="material-symbols-rounded">
        ${icon}
      </span>
    `;
  }

  buildArtworkLookup() {
    const covers = new Map(Object.entries(this.getStoredAlbumCovers()).filter(([, cover]) => cover));
    for (const track of this.state.tracks) {
      if (!track.artworkData) continue;
      const id = albumTagId(track);
      if (id && !covers.has(id) && !this.albumCollections.has(id)) covers.set(id, track.artworkData);
    }
    for (const [id, record] of this.albumCollections) {
      if (covers.has(id)) continue;
      for (const trackId of record.trackIds) {
        const embedded = this.getTrackById(trackId)?.artworkData;
        if (embedded) {
          covers.set(id, embedded);
          break;
        }
      }
    }
    return covers;
  }

  getTrackArtworkData(track, artworkLookup = null, context = null) {
    if (!track) return '';
    if (track.coverFollowsAlbum === false) return track.customCoverData || '';
    const id = this.albumIdForTrack(track, context);
    if (!id) return this.albumCollections.get(albumTagId(track))?.deleted ? track.artworkData || '' : '';
    if (artworkLookup) return artworkLookup.get(id) || '';
    const cover = this.getStoredAlbumCovers()[id];
    if (cover) return cover;
    const collection = this.albumCollections.get(id);
    if (collection) {
      for (const trackId of collection.trackIds) {
        const embedded = this.getTrackById(trackId)?.artworkData;
        if (embedded) return embedded;
      }
      return '';
    }
    return this.state.tracks.find(item => item.artworkData && albumTagId(item) === id)?.artworkData || '';
  }

  async prepareCoverSource(file, maxDimension = 1200) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('이미지 파일을 읽지 못했습니다.'));
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.readAsDataURL(file);
    });
    const image = await this.loadCoverImage(dataUrl);
    const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('이미지 조절을 지원하지 않습니다.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', maxDimension > 1200 ? 0.92 : 0.84);
  }

  loadCoverImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('이미지를 불러오지 못했습니다.'));
      image.src = dataUrl;
    });
  }

  openCollectionCoverEditor({ title, renderPreview, hasCustomCover, sourceKey, largeArtwork = false, onChange, afterChange }) {
    const dialog = document.getElementById('collection-cover-editor');
    if (dialog.open) return;
    const lifetime = new AbortController();
    const listen = { signal: lifetime.signal };
    const action = name => dialog.querySelector(`[data-cover-action="${name}"]`);
    const header = dialog.querySelector('.collection-cover-header');
    const content = dialog.querySelector('.collection-cover-content');
    const preview = dialog.querySelector('.collection-cover-preview');
    const crop = dialog.querySelector('.collection-cover-crop');
    const canvas = crop.querySelector('canvas');
    const menu = dialog.querySelector('.collection-cover-menu-layer');
    const status = dialog.querySelector('.collection-cover-status');
    let image, sourceData, settings;
    let busy = false;
    let frame = 0;

    action('remove').hidden = !hasCustomCover;
    dialog.style.removeProperty('--cover-editor-tint');
    renderPreview(preview);
    const cover = preview.querySelector('img');
    const applyTint = () => {
      if (cover.naturalWidth) {
        const color = this.sampleArtworkColor(cover);
        if (color) dialog.style.setProperty('--cover-editor-tint', color);
      }
    };
    if (cover?.complete) applyTint();
    else cover?.addEventListener('load', applyTint, listen);

    const setStatus = message => {
      status.textContent = message;
      status.hidden = !message;
    };
    const setBusy = value => {
      busy = value;
      action('back').disabled = value;
      action('change').disabled = value;
      action('apply').disabled = value;
    };
    const panel = menu.querySelector('.collection-cover-menu');
    const showMenu = visible => {
      panel.classList.remove('is-expanded', 'is-dragging');
      panel.style.removeProperty('--sheet-height');
      panel.style.transform = '';
      menu.style.removeProperty('--sheet-backdrop-progress');
      menu.classList.toggle('is-visible', visible);
      menu.inert = !visible;
      header.inert = content.inert = visible;
      (visible ? action('camera') : action('change')).focus({ preventScroll: true });
    };
    const showCrop = visible => {
      dialog.classList.toggle('is-cropping', visible);
      dialog.setAttribute('aria-label', visible ? '사진 조절' : title);
      action('back').firstElementChild.textContent = visible ? 'close' : 'arrow_back';
      action('back').setAttribute('aria-label', visible ? '사진 조절 취소' : '뒤로가기');
      crop.hidden = action('apply').hidden = !visible;
      preview.hidden = action('change').hidden = visible;
      canvas.classList.remove('is-dragging');
    };
    const close = () => {
      lifetime.abort();
      cancelAnimationFrame(frame);
      this._backFromCoverEditor = null;
      dialog.classList.remove('active');
      dialog.close();
    };
    const back = () => {
      if (busy) return;
      setStatus('');
      if (!menu.inert) showMenu(false);
      else close();
    };
    const drawCrop = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (image) this.renderCoverCrop(image, settings, canvas);
      });
    };
    const save = async remove => {
      if (busy || (!remove && !image)) return;
      if (!menu.inert) showMenu(false);
      setBusy(true);
      setStatus(remove ? '사진 삭제 중…' : '사진 저장 중…');
      try {
        let data = '';
        if (!remove) {
          data = largeArtwork
            ? this.renderArtistCover(image, settings, 768, 88_000)
            : this.renderCoverCrop(image, settings, canvas, true);
        }
        if (!remove && !data) throw new Error('커버 사진을 만들지 못했습니다.');
        await onChange(data);
      } catch (error) {
        console.error('[AuraSound Collection Cover]', error);
        setBusy(false);
        setStatus(remove ? '사진을 삭제하지 못했습니다.' : '사진을 저장하지 못했습니다.');
        return;
      }
      try {
        if (remove) await this.storage.deleteCoverSource(sourceKey);
        else await this.storage.saveCoverSource({ id: sourceKey, sourceData, settings });
      } catch (error) {
        console.warn('[AuraSound Cover Source]', error);
      }
      if (remove) {
        await Promise.allSettled(menu.getAnimations({ subtree: true }).map(animation => animation.finished));
      }
      close();
      afterChange();
    };

    this._backFromCoverEditor = back;
    dialog.addEventListener(
      'cancel',
      event => {
        event.preventDefault();
        back();
      },
      listen
    );
    action('back').addEventListener('click', back, listen);
    action('change').addEventListener('click', () => showMenu(true), listen);
    action('dismiss').addEventListener('click', () => showMenu(false), listen);
    action('apply').addEventListener('click', () => void save(false), listen);
    action('remove').addEventListener('click', () => void save(true), listen);
    for (const kind of ['camera', 'gallery']) {
      const input = dialog.querySelector(`[data-cover-file="${kind}"]`);
      input.value = '';
      action(kind).addEventListener(
        'click',
        () => {
          showMenu(false);
          input.click();
        },
        listen
      );
      input.addEventListener(
        'cancel',
        event => {
          event.stopPropagation();
          close();
        },
        listen
      );
      input.addEventListener(
        'change',
        async () => {
          const file = input.files[0];
          if (!file) {
            close();
            return;
          }
          if (busy) return;
          input.value = '';
          setBusy(true);
          setStatus('사진 불러오는 중…');
          try {
            sourceData = await this.prepareCoverSource(file, largeArtwork ? 1800 : 1200);
            image = await this.loadCoverImage(sourceData);
            settings = { zoom: 1, x: 50, y: 50 };
            showCrop(true);
            drawCrop();
            setStatus('');
          } catch (error) {
            setStatus(error.message || '사진을 불러오지 못했습니다.');
          } finally {
            setBusy(false);
            if (image) canvas.focus();
          }
        },
        listen
      );
    }
    const zoomBy = factor => {
      settings.zoom = Math.max(1, Math.min(4, settings.zoom * factor));
      drawCrop();
    };
    canvas.addEventListener(
      'wheel',
      event => {
        if (!image || busy || !event.deltaY) return;
        event.preventDefault();
        zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
      },
      { ...listen, passive: false }
    );
    canvas.addEventListener(
      'keydown',
      event => {
        if (!image || busy || !['+', '=', '-'].includes(event.key)) return;
        event.preventDefault();
        zoomBy(event.key === '-' ? 1 / 1.1 : 1.1);
      },
      listen
    );
    this.bindCoverCropGestures(canvas, () => ({ image, settings }), drawCrop, lifetime.signal);
    showCrop(false);
    showMenu(false);
    setBusy(false);
    setStatus('');
    dialog.classList.add('active');
    dialog.showModal();
  }

  bindCoverCropGestures(canvas, getCrop, updatePreview, signal) {
    canvas.style.touchAction = 'none';
    const pointers = new Map();
    const measure = () => {
      const [first, second] = pointers.values();
      if (!second) return { ...first, distance: 0 };
      return {
        x: (first.x + second.x) / 2,
        y: (first.y + second.y) / 2,
        distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y))
      };
    };
    canvas.addEventListener(
      'pointerdown',
      event => {
        if (!getCrop().image || event.button !== 0 || pointers.size >= 2) return;
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch (_) {}
        canvas.classList.add('is-dragging');
        event.preventDefault();
      },
      { signal }
    );
    canvas.addEventListener(
      'pointermove',
      event => {
        if (!pointers.has(event.pointerId)) return;
        const { image, settings } = getCrop();
        const rect = canvas.getBoundingClientRect();
        if (!image || !rect.width || !rect.height) return;
        const before = measure();
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const after = measure();
        const { sx, sy, side } = this.getCoverCropRect(image, settings);
        if (before.distance) settings.zoom = Math.max(1, Math.min(4, (settings.zoom * after.distance) / before.distance));
        const size = Math.min(image.naturalWidth, image.naturalHeight) / settings.zoom;
        const nextX = sx + ((before.x - rect.left) * side) / rect.width - ((after.x - rect.left) * size) / rect.width;
        const nextY = sy + ((before.y - rect.top) * side) / rect.height - ((after.y - rect.top) * size) / rect.height;
        settings.x = ((Math.max(0, Math.min(nextX, image.naturalWidth - size)) + size / 2) / image.naturalWidth) * 100;
        settings.y = ((Math.max(0, Math.min(nextY, image.naturalHeight - size)) + size / 2) / image.naturalHeight) * 100;
        updatePreview();
        event.preventDefault();
      },
      { signal }
    );
    const release = event => {
      pointers.delete(event.pointerId);
      if (!pointers.size) canvas.classList.remove('is-dragging');
    };
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(name, release, { signal });
    }
  }

  getCoverCropRect(image, settings) {
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    const side = Math.min(width, height) / Math.max(1, Number(settings.zoom) || 1);
    const maxX = Math.max(0, width - side);
    const maxY = Math.max(0, height - side);
    const centerX = width * (Math.max(0, Math.min(100, Number(settings.x) || 0)) / 100);
    const centerY = height * (Math.max(0, Math.min(100, Number(settings.y) || 0)) / 100);
    const sx = Math.max(0, Math.min(maxX, centerX - side / 2));
    const sy = Math.max(0, Math.min(maxY, centerY - side / 2));
    return { sx, sy, side };
  }

  renderCoverCrop(image, settings, canvas, asDataUrl = false) {
    if (!image || !canvas) return '';
    const context = canvas.getContext('2d');
    if (!context) return '';
    const { sx, sy, side } = this.getCoverCropRect(image, settings);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, sx, sy, side, side, 0, 0, canvas.width, canvas.height);
    return asDataUrl ? canvas.toDataURL('image/jpeg', 0.9) : '';
  }

  renderArtistCover(image, settings, maxSize, dataLimit = Infinity) {
    const canvas = document.createElement('canvas');
    const sourceSize = Math.min(image.naturalWidth, image.naturalHeight) / Math.max(1, Number(settings.zoom) || 1);
    let size = Math.max(1, Math.min(maxSize, Math.floor(sourceSize)));
    for (;;) {
      canvas.width = canvas.height = size;
      const data = this.renderCoverCrop(image, settings, canvas, true);
      if (data.length <= dataLimit || size <= 320) return data;
      size = Math.max(320, Math.floor(size * 0.82));
    }
  }

  getPlaylistAutomaticCovers(playlist, artworkLookup) {
    if (!playlist.trackIds.length) return [];
    const covers = artworkLookup ?? this.buildArtworkLookup();
    const images = new Set();
    const albums = new Set();
    for (const id of playlist.trackIds) {
      const track = this.getTrackById(id);
      if (!track) continue;
      const albumId = this.albumIdForTrack(track);
      if (albumId && albums.has(albumId)) continue;
      const image = (albumId && covers.get(albumId)) || track.artworkData || '';
      if (!image || images.has(image)) continue;
      images.add(image);
      if (albumId) albums.add(albumId);
      if (images.size === 4) break;
    }
    return [...images];
  }

  getPlaylistCoverTiles(playlist) {
    const tiles = playlist.coverTiles;
    return Array.from({ length: 4 }, (_, index) =>
      Array.isArray(tiles) && typeof tiles[index] === 'string' ? tiles[index] : ''
    );
  }

  playlistCoverMarkup(playlist, artworkLookup) {
    const imageMarkup = data =>
      data
        ? `<img src="${escapeHtml(data)}" alt="">`
        : '<span class="material-symbols-rounded" aria-hidden="true">queue_music</span>';
    if (typeof playlist.coverData === 'string' && playlist.coverData) return imageMarkup(playlist.coverData);
    const tiles = this.getPlaylistCoverTiles(playlist);
    const automatic = this.getPlaylistAutomaticCovers(playlist, artworkLookup);
    if (!tiles.some(Boolean) && automatic.length < 4) return imageMarkup(automatic[0]);
    return `<div class="playlist-cover-grid">${tiles
      .map((data, index) => `<div>${imageMarkup(data || automatic[index] || automatic[0])}</div>`)
      .join('')}</div>`;
  }

  refreshPlaylistCover(playlist) {
    const artwork = this._collectionDetail?.artwork;
    if (this.state.activeView === 'playlist-detail' && this.state.activePlaylistId === playlist.id && artwork) {
      artwork.innerHTML = this.playlistCoverMarkup(playlist);
      this.updateCollectionDetailArtworkColor(this._collectionDetail);
    }
    this.renderAll();
  }

  openPlaylistCoverEditor(playlist) {
    this.openCollectionCoverEditor({
      title: '플레이리스트 커버 편집',
      renderPreview: preview => {
        preview.innerHTML = this.playlistCoverMarkup(playlist);
      },
      hasCustomCover: Boolean(playlist.coverData) || this.getPlaylistCoverTiles(playlist).some(Boolean),
      sourceKey: `playlist:${playlist.id}`,
      onChange: async coverData => {
        const coverTiles = coverData ? playlist.coverTiles : [];
        await this.storage.savePlaylist({ ...playlist, coverData, coverTiles });
        Object.assign(playlist, { coverData, coverTiles });
      },
      afterChange: () => this.refreshPlaylistCover(playlist)
    });
  }

  openTrackCoverEditor(track, context) {
    const current = this.getTrackById(track.id);
    if (!current) return;
    this.openCollectionCoverEditor({
      title: '노래 커버 편집',
      renderPreview: preview => this.setCoverElement(preview, this.getTrackArtworkData(current, null, context), 'music_note'),
      hasCustomCover: current.coverFollowsAlbum === false && Boolean(current.customCoverData),
      sourceKey: `track:${current.id}`,
      onChange: async data => {
        const changes = { customCoverData: data, coverFollowsAlbum: !data };
        await this.storage.saveTrack({ ...current, ...changes });
        Object.assign(current, changes);
        for (const queued of this.state.queue) {
          if (queued.id === current.id) Object.assign(queued, changes);
        }
      },
      afterChange: () => {
        this.renderAll();
        document.querySelectorAll('.track-row[data-id]').forEach(row => {
          if (row.dataset.id === current.id) {
            this.setCoverElement(
              row.querySelector('.track-artwork'),
              this.getTrackArtworkData(current, null, { type: row.dataset.contextType, id: row.dataset.contextId }),
              'music_note'
            );
          }
        });
        this.syncNativeQueue();
        this.refreshQueueIfOpen();
        if (this.state.currentTrackId === current.id) {
          this.updatePlayerUI(current);
          this.updateMediaSession(current);
        }
      }
    });
  }

  openTrackEditor(track, context) {
    const initial = { name: track.title || '', artist: track.artist || '', genre: track.genre || '', date: track.releaseDate || '' };
    openCollectionDetails(this, {
      ...initial,
      title: '노래 정보 편집',
      nameLabel: '제목',
      showDescription: false,
      drawCover: art => this.setCoverElement(art, this.getTrackArtworkData(track, null, context), 'music_note'),
      editCover: () => this.openTrackCoverEditor(track, context),
      extraFields: `<label>아티스트 이름<input name="artist" value="${escapeHtml(initial.artist)}"></label>
        <label>장르<input name="genre" value="${escapeHtml(initial.genre)}"></label>
        <label>발매일<input type="date" name="date" min="0001-01-01" max="9999-12-31" value="${escapeHtml(initial.date)}"></label>`,
      save: async values => {
        const patch = {};
        for (const [field, key] of Object.entries({ name: 'title', artist: 'artist', genre: 'genre', date: 'releaseDate' })) {
          const value = values[field].trim();
          if (value !== initial[field] && (field !== 'name' || value)) patch[key] = value;
        }
        const current = this.getTrackById(track.id);
        if (!current) return;
        const edited = { ...current, ...patch };
        await this.storage.saveTrack(edited);
        const replace = item => item.id === edited.id ? edited : item;
        this.state.tracks = this.state.tracks.map(replace);
        this.state.queue = this.state.queue.map(replace);
        await this.storage.saveStateEntries([{ key: 'queue', value: this.state.queue }]);
        this.syncNativeQueue();
        this.refreshQueueIfOpen();
        if (this.state.currentTrackId === edited.id) {
          this.updatePlayerUI(edited);
          this.updateMediaSession(edited);
        }
        this.refreshTrackViews();
      }
    });
  }

  refreshTrackViews() {
    const view = this.state.activeView;
    if (!view.endsWith('-detail')) return this.renderAll();
    const options = { rememberBack: false, restore: this.captureViewPosition() };
    if (view === 'album-detail') {
      if (!this.openAlbumDetail(this.state.albumDetailId, options)) this.navigateBackFromDetail();
    } else if (view === 'artist-detail') this.openArtistDetail(this.state.artistDetailId, options);

    else if (view === 'playlist-detail') {
      const playlist = this.getPlaylist(this.state.activePlaylistId);
      if (playlist) this.openPlaylistDetail(playlist, options);
    }
  }

  async setViewMode(mode) {
    this.state.activeViewMode = mode;

    await this.storage.saveStateKey('viewMode', mode);

    this.applyViewModeUI();

    this.renderLibrary(document.getElementById('library-search-input').value);
  }

  applyViewModeUI() {
    const toggle = document.getElementById('btn-library-layout');
    const grid = this.state.activeViewMode === 'grid';
    toggle.setAttribute('aria-label', grid ? '목록 보기' : '그리드 보기');
    toggle.querySelector('use').setAttribute('href', grid ? '#icon-list' : '#icon-grid');
  }

  handleFileImport(e) {
    if (this.musicImportInProgress) {
      e.target.value = '';
      return;
    }
    const files = Array.from(e.target.files);

    if (!files.length) {
      return;
    }

    const usedIds = new Set(this.state.tracks.map(track => track.id));
    const timestamp = Date.now();
    const suffixCount = 36 ** 5;
    let suffix = Math.floor(Math.random() * suffixCount);
    const pendingTracks = files.map(file => {
      let id;
      do {
        id = `track_${timestamp}_${suffix.toString(36)}`;
        suffix = (suffix + 1) % suffixCount;
      } while (usedIds.has(id));
      usedIds.add(id);
      let title = file.name.replace(/\.[^/.]+$/, '');

      let artist = 'Unknown Artist';

      if (title.includes('-')) {
        const parts = title.split('-');

        artist = parts[0].trim();

        title = parts.slice(1).join('-').trim();
      }

      return {
        id,

        title,
        artist,

        album: '',
        albumArtist: '',
        genre: '',
        year: '',
        trackNumber: '',
        discNumber: '',
        comment: '',

        artworkData: '',

        duration: 0,

        addedAt: Date.now(),

        playCount: 0,
        lastPlayedAt: null,

        fileName: file.name,

        fileType: file.type || 'audio/*',

        fileSize: file.size,


        filePath: file.webkitRelativePath || file.name,


        fileBlob: file,

        _checked: true
      };
    });

    this.openAddMusicModal(pendingTracks);

    e.target.value = '';
  }

  openAddMusicModal(pendingTracks) {
    const renderList = tracks => {
      if (!tracks.length) {
        return `
            <p class="empty-state">
              검색 결과가 없습니다.
            </p>
          `;
      }

      return tracks
        .map(
          t => `
              <label class="custom-checkbox-label">

                <input
                  type="checkbox"
                  value="${t.id}"
                  class="pending-track-checkbox"
                  ${t._checked ? 'checked' : ''}>

                <div
                  class="track-artwork"
                  style="
                    width:40px;
                    height:40px;
                    flex-shrink:0">

                  <span
                    class="material-symbols-rounded">
                    music_note
                  </span>

                </div>

                <div
                  style="
                    flex:1;
                    overflow:hidden">

                  <div
                    class="truncate"
                    style="font-weight:500">

                    ${escapeHtml(t.title)}

                  </div>

                  <div
                    class="truncate"
                    style="
                      font-size:.8rem;
                      color:var(--text-secondary)">

                    ${escapeHtml(t.artist)}

                  </div>

                </div>

              </label>
            `
        )
        .join('');
    };

    const bodyHtml = `
      <div
        class="modal-body-scroll"
        style="
          max-height:400px;
          display:flex;
          flex-direction:column;
          gap:12px">

        <div
          class="library-search-wrapper"
          style="
            margin-bottom:0;
            flex-shrink:0">

          <span
            class="material-symbols-rounded search-icon">
            search
          </span>

          <input
            type="text"
            id="pending-search-input"
            placeholder="곡 제목, 아티스트 검색">

        </div>

        <div
          id="pending-list-container"
          style="
            display:flex;
            flex-direction:column;
            gap:8px;
            overflow-y:auto">

          ${renderList(pendingTracks)}

        </div>

      </div>
    `;

    const byId = new Map(pendingTracks.map(track => [track.id, track]));
    const saveSelection = async () => {
      if (this.musicImportInProgress) return;
      const selectedTracks = pendingTracks.filter(track => track._checked);
      if (!selectedTracks.length) {
        alert('추가할 음악을 선택해 주세요.');
        return;
      }

      const confirm = document.getElementById('btn-modal-confirm');
      const cancel = document.getElementById('btn-modal-cancel');
      const search = document.getElementById('pending-search-input');
      const list = document.getElementById('pending-list-container');
      this.musicImportInProgress = true;
      confirm.disabled = cancel.disabled = search.disabled = list.inert = true;
      const failures = [];
      try {
        for (const [index, track] of selectedTracks.entries()) {
          confirm.textContent = `저장 중 (${index + 1}/${selectedTracks.length})`;
          try {
            await this.saveSelectedMusic(track);
          } catch (error) {
            console.error('[AuraSound Storage] 음악 저장 실패:', track.fileName, error);
            failures.push(`${track.fileName} — ${error.message || '파일 저장 오류'}`);
          }
        }
      } finally {
        this.musicImportInProgress = false;
        confirm.disabled = cancel.disabled = search.disabled = list.inert = false;
        this.closeMusicImport();
      }

      this.renderAll();
      this.updateSettingsUI();
      if (failures.length) {
        const savedCount = selectedTracks.length - failures.length;
        alert(`음악 ${savedCount}곡을 추가했습니다. ${failures.length}곡을 저장하지 못했습니다.\n${failures.join('\n')}`);
      }
    };

    this.showMusicImport(bodyHtml, saveSelection);
    const list = document.getElementById('pending-list-container');
    list.addEventListener('change', event => {
      const input = event.target;
      const track = byId.get(input.value);
      if (track) track._checked = input.checked;
    });
    document.getElementById('pending-search-input').addEventListener('input', event => {
      const query = event.target.value.toLowerCase();
      const filtered = pendingTracks.filter(
        track => track.title.toLowerCase().includes(query) || track.artist.toLowerCase().includes(query)
      );
      list.innerHTML = renderList(filtered);
    });
  }

  async saveSelectedMusic(pendingTrack) {
    const { fileBlob, _checked, ...track } = pendingTrack;
    if (!fileBlob?.size) throw new Error('파일이 비어 있습니다.');

    let importedPath;
    try {
      if (NativeMusicStorage.isAvailable()) {
        importedPath = await NativeMusicStorage.importFile(fileBlob, track.id);
        track.filePath = importedPath;


        track.duration = NativeMusicStorage.getDuration(importedPath);
      } else {
        try {
          track.duration = await this.resolveTrackDuration({ ...track, fileBlob });
        } catch (error) {
          console.warn('[AuraSound Duration] 곡 길이 확인 실패:', track.fileName, error);
        }
      }

      if (this.browserAudio) await this.storage.saveBrowserTrack({ ...track, fileBlob });
      else await this.storage.saveTrack(track);
    } catch (error) {
      if (importedPath) {
        try {
          if (!NativeMusicStorage.deleteFile(importedPath)) {
            console.warn('[AuraSound Storage] 추가되지 않은 음악 파일을 정리하지 못했습니다:', importedPath);
          }
        } catch (cleanupError) {
          console.warn('[AuraSound Storage] 음악 파일 정리 실패:', cleanupError);
        }
      }
      throw error;
    }
    this.state.tracks.push(track);
  }

  async recordTrackPlay(track, source) {
    track.playCount = (track.playCount || 0) + 1;
    track.lastPlayedAt = Date.now();
    await this.storage.saveTrack(track);
    this.recordShortcutPlay(source, track);
  }

  normalizePlaybackContext(sourceContext, track) {
    const source = sourceContext && typeof sourceContext === 'object' ? sourceContext : {};
    const trackTitle = (track?.title || '').trim();
    const trackArtist = (track?.artist || '').trim();
    const trackAlbum = (track?.album || '').trim();
    let type = source.type;

    if (!['playlist', 'artist', 'album', 'library', 'search'].includes(type)) {
      const playlist = this.getPlaylist(source.id);
      if (Array.isArray(source.trackIds) || playlist) type = 'playlist';

      else if (String(source.id || '').startsWith('artist:') || (source.name && source.name === trackArtist)) type = 'artist';
      else if (source.name && source.name === trackAlbum) type = 'album';
      else type = 'library';
    }

    let name = (source.name || '').trim();
    if (type === 'playlist') {
      const playlist = this.getPlaylist(source.id);
      name = (playlist?.name || name || '플레이리스트').trim();
    } else if (type === 'artist') {
      name = (name || trackArtist || trackTitle).trim();
    } else if (type === 'album') {
      const album = this.getAlbumById(source.id);
      name = (album?.name || name || trackAlbum || trackTitle).trim();
    } else {
      name = trackTitle;
    }

    return { ...source, type, name, id: source.id ?? null };
  }

  async playTrack(track, queueList = [], index = 0, sourceContext = null, startShuffled = false) {
    const request = ++this.playbackRequest;
    const loaded = await this.player.loadTrack(track, 0, { skipNativeLoad: true });
    if (loaded === false || request !== this.playbackRequest) return;
    this.state.currentTrackId = track.id;
    this.state.currentPlaybackPosition = 0;
    if (startShuffled) this.state.isShuffle = true;

    if (!queueList.length) {
      queueList = [track];
      index = 0;
    }
    if (startShuffled || (this.state.isShuffle && queueList !== this.state.queue)) {
      this.shuffleSource = queueList.map(item => item.id);
      const positions = queueList.map((_, i) => i);
      positions.splice(index, 1);
      this.shuffleTracks(positions);
      this.shufflePositions = [index, ...positions];
      queueList = this.shufflePositions.map(i => queueList[i]);
      index = 0;
    }
    this.state.queue = queueList;
    this.state.queueIndex = index;

    let normalizedPlaybackContext = this.normalizePlaybackContext(sourceContext, track);
    this.state.playbackContext = normalizedPlaybackContext;

    if (normalizedPlaybackContext.type === 'playlist') {
      const sourcePlaylist = this.getPlaylist(normalizedPlaybackContext.id);
      if (sourcePlaylist) {
        sourcePlaylist.lastPlayedAt = Date.now();
        normalizedPlaybackContext = { ...sourcePlaylist, type: 'playlist' };
        this.state.playbackContext = normalizedPlaybackContext;
        await this.storage.savePlaylist(sourcePlaylist);
        if (request !== this.playbackRequest) return;
      }
    }

    this.syncNativeQueue({ restart: true });

    await this.recordTrackPlay(track, normalizedPlaybackContext);

    if (request !== this.playbackRequest) return;
    await this.storage.saveStateEntries([
      { key: 'lastTrackId', value: track.id },
      { key: 'lastPlaybackPosition', value: 0 },
      { key: 'sourcePlaylist', value: this.state.playbackContext },
      ...this.queueStateEntries()
    ]);

    if (request !== this.playbackRequest) return;
    this.player.play();

    this.updatePlayerUI(track);
    this.refreshQueueIfOpen();

    this.updateMediaSession(track);

    this.renderHome();
  }

  playNext(force = false) {
    if (!this.state.queue.length) {
      return;
    }

    let nextIdx = this.state.queueIndex + 1;

    if (nextIdx >= this.state.queue.length) {
      if (this.state.repeatMode === 'all') {
        nextIdx = 0;
      } else if (force) {
        nextIdx = 0;
      } else {
        return;
      }
    }

    this.playTrack(this.state.queue[nextIdx], this.state.queue, nextIdx, this.state.playbackContext);
  }

  playPrev() {
    if (!this.state.queue.length) {
      return;
    }

    let prevIdx = this.state.queueIndex - 1;

    if (prevIdx < 0) {
      prevIdx = this.state.queue.length - 1;
    }

    this.playTrack(this.state.queue[prevIdx], this.state.queue, prevIdx, this.state.playbackContext);
  }

  getTrackById(id) {
    const tracks = this.state.tracks;
    if (this._indexedTracks !== tracks || this._indexedTrackCount !== tracks.length) {
      this._trackById = new Map();
      for (const track of tracks) {
        if (!this._trackById.has(track.id)) this._trackById.set(track.id, track);
      }
      this._indexedTracks = tracks;
      this._indexedTrackCount = tracks.length;
    }
    return this._trackById.get(id);
  }

  getCurrentTrack() {
    return this.getTrackById(this.state.currentTrackId);
  }

  getPlaylist(id) {
    return this.state.playlists.find(p => p.id === id);
  }

  switchView(viewName, { restore } = {}) {
    const isBrowseTab = ['home', 'library', 'search'].includes(viewName);
    if (viewName !== 'playlist-detail' && this.playlistSelection) this.setPlaylistSelecting(false);
    if (viewName === 'settings' && this.state.activeView !== 'settings') {
      this.settingsReturnView = this.captureViewPosition();
    }
    if (this.state.activeView !== viewName) {
      this.state.previousView = this.state.activeView;
    }

    if (!restore && isBrowseTab && this.state.activeView !== viewName) {
      this.state.detailBackStack = [];
      this.state.detailBackView = viewName;
    }

    this.state.activeView = viewName;

    this.sendNativeMessage('view', { view: viewName });

    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));

    if (isBrowseTab) this.state.activeTab = viewName;
    const activeTab = this.state.activeTab || 'home';
    document.querySelectorAll('.nav-btn[data-target-view]').forEach(button => {
      const active = button.dataset.targetView === activeTab;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });

    const settings = viewName === 'settings';
    document.getElementById('app-header')?.classList.toggle('hidden', settings);
    document.getElementById('settings-app-header')?.classList.toggle('hidden', !settings);
    const browseTitle = document.getElementById('browse-header-title');
    if (browseTitle) browseTitle.textContent = activeTab === 'library' ? '내 라이브러리' : activeTab === 'search' ? '검색' : '홈';
    if (viewName === 'search') this.browse.search();
    document.getElementById('library-header-actions')?.classList.toggle('hidden', viewName !== 'library');
    document.getElementById('library-header-filters')?.classList.toggle('hidden', viewName !== 'library');

    const view = document.getElementById(`view-${viewName}`);
    view?.classList.add('active');
    this.setCollectionDetailView(view);

    if (viewName === 'home') {
      this.renderHome();
    }

    if (viewName === 'library') {
      this.renderLibrary(document.getElementById('library-search-input').value);
    }

    if (viewName === 'settings') {
      this.updateSettingsUI();
    }

    if (restore) this.restoreViewPosition(restore);
    else this.scrollMainContentToTop();

    setTimeout(() => this.safeApplyMarquee(), 30);
  }

  openProfileDrawer() {
    const overlay = document.getElementById('profile-drawer-overlay');
    if (!overlay) return;
    document.getElementById('playback-shell')?.classList.add('profile-drawer-open');
    overlay.classList.add('active');
    this.sendNativeMessage('overlay', { open: true, type: 'profile-drawer' });
  }

  closeProfileDrawer(dragged = false) {
    const overlay = document.getElementById('profile-drawer-overlay');
    if (!overlay?.classList.contains('active')) return;
    const drawer = overlay.querySelector('.profile-drawer');
    const appShell = document.getElementById('playback-shell');
    if (dragged && drawer && appShell) {
      drawer.style.transition = 'transform .28s cubic-bezier(.32,.72,0,1)';
      drawer.style.transform = `translate3d(-${drawer.clientWidth}px,0,0)`;
      appShell.style.transition = 'transform .28s cubic-bezier(.32,.72,0,1)';
      appShell.style.transform = 'translate3d(0,0,0) scale(1)';
      overlay.classList.remove('active');
      appShell.classList.remove('profile-drawer-open');
      window.setTimeout(() => {
        drawer.style.transition = '';
        drawer.style.transform = '';
        appShell.style.transition = '';
        appShell.style.transform = '';
      }, 320);
    } else {
      overlay.classList.remove('active');
      appShell?.classList.remove('profile-drawer-open');
    }
    this.sendNativeMessage('overlay', { open: false, type: 'profile-drawer' });
  }

  bindProfileDrawerGestures() {
    const overlay = document.getElementById('profile-drawer-overlay');
    const drawer = overlay?.querySelector('.profile-drawer');
    const appShell = document.getElementById('playback-shell');
    if (!overlay || !drawer || !appShell) return;

    const bindDismissSwipe = (target, canStart) => {
      let pointerId = null;
      let startX = 0;
      let startY = 0;
      let width = 0;
      let dragging = false;

      target.addEventListener('pointerdown', event => {
        if (!overlay.classList.contains('active') || event.button !== 0 || !canStart(event)) return;
        pointerId = event.pointerId;
        startX = event.clientX;
        startY = event.clientY;
        width = drawer.clientWidth;
        dragging = false;
      });

      target.addEventListener(
        'pointermove',
        event => {
          if (event.pointerId !== pointerId) return;
          const dx = event.clientX - startX;
          const dy = event.clientY - startY;
          if (!dragging) {
            if (dx > -8 || Math.abs(dx) <= Math.abs(dy)) return;
            dragging = true;
            try {
              target.setPointerCapture(pointerId);
            } catch (_) {}
          }
          const progress = Math.min(1, Math.max(0, -dx / Math.max(1, width)));
          const shift = Math.min(0, Math.max(-width, dx));
          const appShift = width * (1 - progress);
          const appScale = 1 - 0.015 * (1 - progress);
          drawer.style.transition = 'none';
          appShell.style.transition = 'none';
          drawer.style.transform = `translate3d(${shift}px,0,0)`;
          appShell.style.transform = `translate3d(${appShift}px,0,0) scale(${appScale})`;
          event.preventDefault();
        },
        { passive: false }
      );

      const finish = event => {
        if (event.pointerId !== pointerId) return;
        const dx = event.clientX - startX;
        pointerId = null;
        try {
          target.releasePointerCapture(event.pointerId);
        } catch (_) {}
        if (dragging && dx < -Math.min(96, width * 0.22)) {
          this.closeProfileDrawer(true);
        } else if (dragging) {
          drawer.style.transition = 'transform .28s cubic-bezier(.32,.72,0,1)';
          appShell.style.transition = 'transform .28s cubic-bezier(.32,.72,0,1)';
          drawer.style.transform = '';
          appShell.style.transform = '';
          window.setTimeout(() => {
            drawer.style.transition = '';
            appShell.style.transition = '';
          }, 300);
        }
        dragging = false;
      };

      target.addEventListener('pointerup', finish);
      target.addEventListener('pointercancel', finish);
    };

    bindDismissSwipe(drawer, event => drawer.contains(event.target));
    bindDismissSwipe(overlay, event => event.target === overlay);
  }

  toggleCreateMenu() {
    const overlay = document.getElementById('create-sheet-overlay');
    if (overlay?.classList.contains('active') && !overlay.querySelector('.is-dismissing')) this.closeCreateMenu();
    else this.openCreateMenu();
  }

  closeCreateMenu() {
    this.closeOverlayWithAnimation('create-sheet-overlay');
  }

  openCreateMenu() {
    const overlay = document.getElementById('create-sheet-overlay');
    const sheet = overlay?.querySelector('.bottom-sheet');
    if (!overlay || !sheet) return;
    window.clearTimeout(this._createMenuTimer);
    if (sheet.classList.contains('is-dismissing')) {
      const { transform } = getComputedStyle(sheet);
      sheet.style.setProperty('--sheet-entry-transform', transform);
      sheet.classList.add('is-opening');
    }
    sheet.classList.remove('is-dismissing');
    sheet.style.transform = '';
    sheet.style.opacity = '';
    overlay.style.removeProperty('--sheet-backdrop-progress');
    document.getElementById('btn-nav-create')?.classList.add('is-open');
    document.getElementById('btn-nav-create')?.setAttribute('aria-label', '만들기 메뉴 닫기');
    overlay.classList.add('active');
    this.sendNativeMessage('overlay', { open: true, type: 'create-sheet' });
  }

  scrollMainContentToTop() {
    const content = document.querySelector('.content-area');
    const activeView = document.querySelector('.view.active');
    const search = this._collectionDetail?.searchAboveCover;
    const input = search?.querySelector('input');
    const showSearch = input?.value.trim() || (input && input === document.activeElement);
    if (content) content.scrollTop = search && !showSearch ? search.offsetHeight : 0;
    if (activeView) activeView.scrollTop = 0;
    this.updateCollectionDetailScroll();
  }

  setCollectionDetailView(view) {
    this._collectionDetail?.pendingArtworkLoad?.abort();
    if (this._collectionDetail) this._collectionDetail.navigation.hidden = true;
    this._collectionDetail = null;
    const isDetail = Boolean(view?.classList.contains('collection-detail'));
    document.getElementById('app')?.classList.toggle('detail-view-open', isDetail);
    if (!isDetail) return;

    const navigation = document.querySelector(`[data-detail-view="${this.state.activeView}"]`);
    navigation.hidden = false;
    navigation.querySelector('.detail-navigation-title').textContent = view.querySelector('h2').textContent;
    const search = view.querySelector('.detail-search-panel');
    if (search) search.querySelector('button').classList.toggle('hidden', !search.querySelector('input').value.trim());
    const artwork = view.querySelector('.playlist-cover-large, .detail-artist-banner');
    const detail = {
      view,
      navigation,
      artwork,
      searchAboveCover: view.querySelector('.detail-search-panel--above-cover'),
      isArtist: view.classList.contains('collection-detail--artist'),
      actions: navigation.querySelector('.detail-nav-right'),
      more: navigation.querySelector('.detail-more'),
      playButton: navigation.querySelector('.btn-primary-play'),
      scrollDrivenPlay: CSS.supports('timeline-scope: --detail-scroll') && CSS.supports('animation-range: 0px 1px'),
      scroller: view.closest('.content-area'),
      playAnchor: view.querySelector('.detail-play-slot, .playlist-action-btns .btn-primary-play'),
      title: view.querySelector('.playlist-meta-info .track-title-viewport'),
      cover: view.querySelector('.playlist-detail-header')
    };
    this._collectionDetail = detail;
    this.updateCollectionDetailArtworkColor(detail);
    if (detail.isArtist) void this.loadArtistBanner(detail, this.state.artistDetailId);
  }

  async loadArtistBanner(detail, artistName) {
    const image = detail.artwork.querySelector('img');
    if (!image || image.dataset.bannerResolution) return;
    try {
      const source = await this.storage.getCoverSource(`artist:${artistName}`);
      if (!source?.sourceData || this._collectionDetail !== detail) return;
      const original = await this.loadCoverImage(source.sourceData);
      if (this._collectionDetail !== detail || image.parentElement !== detail.artwork) return;
      const settings = source.settings || {};
      const savedCrop = image.getAttribute('src');
      const preview = document.createElement('canvas');
      preview.width = preview.height = 320;
      if (
        savedCrop !== this.renderArtistCover(original, settings, 768, 88_000) &&
        savedCrop !== this.renderCoverCrop(original, settings, preview, true)
      )
        return;
      const banner = await this.loadCoverImage(this.renderArtistCover(original, settings, 1200));
      if (
        this._collectionDetail !== detail ||
        image.parentElement !== detail.artwork ||
        banner.naturalWidth <= image.naturalWidth
      )
        return;
      banner.alt = '';
      banner.dataset.bannerResolution = 'true';
      image.replaceWith(banner);
      this.updateCollectionDetailArtworkColor(detail);
    } catch {}
  }

  updateCollectionDetailArtworkColor(detail) {
    detail.pendingArtworkLoad?.abort();
    const { view, artwork, navigation } = detail;
    view.style.removeProperty('--detail-artwork-color');
    navigation.style.removeProperty('--detail-artwork-color');
    const image = artwork.querySelector('img');
    if (!image) return;
    const applyColor = () => {
      if (this._collectionDetail !== detail || !artwork.contains(image) || !image.naturalWidth) return;
      const color = this.sampleArtworkColor(image);
      if (color) {
        view.style.setProperty('--detail-artwork-color', color);
        navigation.style.setProperty('--detail-artwork-color', color);
      }
    };
    if (image.complete) applyColor();
    else {
      detail.pendingArtworkLoad = new AbortController();
      image.addEventListener('load', applyColor, { once: true, signal: detail.pendingArtworkLoad.signal });
    }
  }

  updateCollectionDetailScroll() {
    if (!this._collectionDetail) return;
    const {
      view,
      navigation,
      actions,
      more,
      playAnchor,
      playButton,
      scroller,
      cover,
      artwork,
      title,
      isArtist,
      searchAboveCover
    } = this._collectionDetail;
    const bar = navigation.getBoundingClientRect();
    const destination = actions.getBoundingClientRect();
    const origin = playAnchor.getBoundingClientRect();
    const hero = (isArtist ? view : cover).getBoundingClientRect();
    const titleRect = title.firstElementChild.getBoundingClientRect();
    const artworkHeight = Math.max(1, artwork.offsetHeight);
    const destinationY = bar.bottom;
    const remainingY = origin.top + origin.height / 2 - destinationY;
    const collapse = Math.max(0, Math.min(1, 1 - remainingY / 72));
    const heroOffset = Math.max(0, bar.top - hero.top);
    const overlap = bar.bottom - titleRect.top;
    const titleHeight = Math.max(1, titleRect.height);
    const titleProgress = smoothProgress(overlap / titleHeight);
    const titleCenter = titleRect.top + titleHeight / 2;
    const barCenter = destination.top + destination.height / 2;
    const titleOffset = Math.min(bar.height, Math.max(0, titleCenter - barCenter));
    const artworkTravel = Math.min(1, heroOffset / artworkHeight);
    let coverProgress = isArtist ? smoothProgress(artworkTravel) : Math.min(1, heroOffset / (artworkHeight * 0.82));
    if (searchAboveCover) {
      if (scroller)
        searchAboveCover.style.setProperty(
          '--playlist-search-opacity',
          String(1 - smoothProgress(scroller.scrollTop / Math.max(1, searchAboveCover.offsetHeight)))
        );
      const shrinkLimit = artworkHeight * 0.64;
      const shrink = Math.min(heroOffset, shrinkLimit);
      coverProgress = smoothProgress((heroOffset - shrinkLimit) / (artworkHeight - shrinkLimit));
      if (this._collectionDetail.scrollDrivenPlay) {
        artwork.style.setProperty('--shrink-distance', `${shrinkLimit}px`);
        artwork.style.setProperty('--shrink-start', `${searchAboveCover.offsetHeight}px`);
        artwork.style.setProperty('--shrink-end', `${searchAboveCover.offsetHeight + artworkHeight}px`);
      } else {
        view.style.setProperty('--playlist-cover-offset', `${shrink}px`);
        view.style.setProperty('--playlist-cover-scale', String(1 - shrink / artworkHeight));
      }
    }
    const travel = searchAboveCover ? collapse : Math.min(1, heroOffset / Math.max(1, remainingY + heroOffset));
    navigation.style.setProperty('--detail-nav-travel', String(travel));
    navigation.style.setProperty('--detail-collapse', String(collapse));
    navigation.style.setProperty('--detail-bar-opacity', String(smoothProgress((overlap + 10) / (titleHeight + 10))));
    navigation.style.setProperty('--detail-title-progress', String(titleProgress));
    view.style.setProperty('--detail-title-progress', String(titleProgress));
    navigation.style.setProperty('--detail-title-offset', `${titleOffset}px`);
    view.style.setProperty('--detail-cover-progress', String(coverProgress));
    if (isArtist) {
      artwork.style.setProperty('--artist-cover-clip', `${artworkTravel * 100}%`);
      view.style.setProperty('--artist-cover-scale', String(1.1 - 0.22 * artworkTravel));
    } else {
      more.inert = collapse >= 0.98;
      if (playButton) {
        const distance = Math.max(0, remainingY + scroller.scrollTop);
        playButton.classList.toggle('is-pinned', remainingY <= 0);
        playButton.style.setProperty('--play-right', `${bar.right - origin.right}px`);
        playButton.style.setProperty('--play-distance', `${distance}px`);
        const offset = this._collectionDetail.scrollDrivenPlay
          ? distance
          : Math.max(0, distance - Math.max(0, scroller.scrollTop));
        playButton.style.setProperty('--play-offset', `${offset}px`);
      }
    }
  }

  detailPullRegion(content, target, y) {
    if (target.closest('.playlist-detail-header, .playlist-detail-tools, .detail-search-panel, .detail-artist-banner'))
      return null;
    const active = content.querySelector('.collection-detail.active .detail-track-region');
    return active && content.contains(target) && y >= active.getBoundingClientRect().top ? active : null;
  }

  setDetailPull(region, distance, height) {
    if (!region) return;
    region.classList.toggle('is-pulling', !!distance);
    if (distance && height > 0) {
      const bounds = region.getBoundingClientRect();
      const viewport = region.closest('.content-area').getBoundingClientRect();
      const top = Math.max(0, viewport.top - bounds.top);
      const bottom = Math.min(bounds.height, viewport.bottom - bounds.top);
      const visible = Math.max(1, bottom - top);
      const stretch = 0.03 * (1 - Math.exp(-Math.abs(distance) / Math.max(96, visible * 0.45)));
      region.style.setProperty('--list-anchor', (distance > 0 ? top : bottom) + 'px');
      region.style.setProperty('--list-stretch', String(1 + stretch));
    } else {
      region.style.removeProperty('--list-stretch');
    }
  }

  bindDetailListBounce(content) {
    let region;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let lastY = null;
    let startX = 0;
    let pull = 0;
    let releaseTimer;
    const release = () => {
      clearTimeout(releaseTimer);
      pull = 0;
      lastY = null;
      this.setDetailPull(region, 0);
      region = null;
    };
    const move = delta => {
      const top = content.scrollTop <= 1;
      const bottom = content.scrollTop + content.clientHeight >= content.scrollHeight - 1;
      if ((!top || delta <= 0) && (!bottom || delta >= 0) && !pull) return;
      const next = pull + delta;
      pull = next > 0 && top ? next : next < 0 && bottom ? next : 0;
      this.setDetailPull(region, pull, content.clientHeight);
    };
    content.addEventListener(
      'touchstart',
      event => {
        release();
        if (event.touches.length !== 1 || reducedMotion.matches) return;
        region = this.detailPullRegion(content, event.target, event.touches[0].clientY);
        if (!region) return;
        lastY = event.touches[0].clientY;
        startX = event.touches[0].clientX;
      },
      { passive: true }
    );
    content.addEventListener(
      'touchmove',
      event => {
        if (lastY === null || !region) return;
        const touch = event.touches[0];
        if (event.touches.length !== 1 || (Math.abs(touch.clientX - startX) > 48 && !pull)) return release();
        move(touch.clientY - lastY);
        lastY = touch.clientY;
      },
      { passive: true }
    );
    for (const type of ['touchend', 'touchcancel']) content.addEventListener(type, release, { passive: true });
    content.addEventListener(
      'wheel',
      event => {
        if (event.ctrlKey || reducedMotion.matches || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
        const targetRegion = this.detailPullRegion(content, event.target, event.clientY);
        if (region !== targetRegion) release();
        region = targetRegion;
        if (!region) return;
        move(-event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? content.clientHeight : 1));
        clearTimeout(releaseTimer);
        releaseTimer = setTimeout(release, 80);
      },
      { passive: true }
    );
  }

  bindCollectionDetailScroll() {
    const content = document.getElementById('content-area');
    if (!content) return;
    this.bindDetailListBounce(content);
    let frame = 0;
    const requestUpdate = () => {
      if (!this._collectionDetail || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        this.updateCollectionDetailScroll();
      });
    };
    let previousTop = content.scrollTop;
    let movingTowardTop = false;
    let scrollEndTimer;
    const supportsScrollEnd = 'onscrollend' in content;
    const settleDetailScroll = () => {
      if (content.scrollTop === this._collectionDetail?.restoredScrollTop) return;
      const search = this._collectionDetail?.searchAboveCover;
      if (search) {
        const height = search.offsetHeight;
        const top = content.scrollTop;
        if (top <= 0 || top >= height || search.contains(document.activeElement)) return;
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        content.scrollTo({ top: top < height / 2 ? 0 : height, behavior: reducedMotion ? 'instant' : 'smooth' });
        return;
      }
      if (!this._collectionDetail?.isArtist || !movingTowardTop || content.scrollTop <= 0 || content.scrollTop > 56) return;
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      content.scrollTo({ top: 0, behavior: reducedMotion ? 'instant' : 'smooth' });
    };
    content.addEventListener(
      'scroll',
      () => {
        const top = content.scrollTop;
        if (this._collectionDetail && top !== this._collectionDetail.restoredScrollTop) {
          this._collectionDetail.restoredScrollTop = undefined;
        }
        if (top !== previousTop) movingTowardTop = top < previousTop;
        previousTop = top;
        requestUpdate();
        if (!supportsScrollEnd) {
          clearTimeout(scrollEndTimer);
          if (this._collectionDetail) scrollEndTimer = setTimeout(settleDetailScroll, 160);
        }
      },
      { passive: true }
    );
    if (supportsScrollEnd) content.addEventListener('scrollend', settleDetailScroll);
    window.addEventListener('resize', requestUpdate, { passive: true });
    if (typeof ResizeObserver === 'function') new ResizeObserver(requestUpdate).observe(content);
    document.fonts?.ready.then(requestUpdate);
  }

  beginSplitScroll(id, x, y) {
    this._splitScroll = null;
    const unit = window.visualViewport?.width || window.innerWidth;
    const target = document.elementFromPoint(x * unit, y * unit);
    if (!target || document.hidden || target.closest('input, textarea, select, [contenteditable], .drag-handle')) return 0;
    let horizontal, vertical;
    for (let el = target; el && el !== document.body; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.touchAction === 'none') return 0;
      if (!horizontal && /^(auto|scroll)$/.test(style.overflowX) && el.scrollWidth > el.clientWidth) horizontal = el;
      if (!vertical && /^(auto|scroll)$/.test(style.overflowY) && el.scrollHeight > el.clientHeight) vertical = el;
    }
    const content = document.getElementById('content-area');
    const region =
      content && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? this.detailPullRegion(content, target, y * unit)
        : null;
    if (!vertical && region) vertical = content;
    this._splitScroll = {
      id,
      unit,
      horizontal,
      vertical,
      region: vertical === content ? region : null,
      left: horizontal?.scrollLeft,
      top: vertical?.scrollTop
    };
    return (horizontal ? 1 : 0) | (vertical ? 2 : 0);
  }

  moveSplitScroll(id, axis, distance, fling = 0) {
    const drag = this._splitScroll;
    if (drag?.id !== id) return;
    const horizontal = axis === 1;
    const el = horizontal ? drag.horizontal : drag.vertical;
    if (!el?.isConnected || !el.clientHeight || document.hidden) return;
    const prop = horizontal ? 'left' : 'top';
    const end = drag[prop] + distance * drag.unit;
    el.scrollTo({ [prop]: end, behavior: 'instant' });
    if (!horizontal && drag.region) {
      const maximum = Math.max(0, el.scrollHeight - el.clientHeight);
      this.setDetailPull(drag.region, Math.min(maximum, Math.max(0, end)) - end, el.clientHeight);
    }
    if (fling && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.scrollTo({ [prop]: end + fling * drag.unit, behavior: 'smooth' });
    }
  }

  endSplitScroll(id) {
    if (this._splitScroll?.id !== id) return;
    this.setDetailPull(this._splitScroll.region, 0);
    this._splitScroll = null;
  }

  setupMarqueeObserver() {
    if (this._marqueeObserver) return;
    const root = document.getElementById('app') || document.body;
    let timer = 0;
    this._marqueeObserver = new MutationObserver(mutations => {
      if (
        document.visibilityState === 'hidden' ||
        mutations.every(({ target }) => target.id === 'time-current' || target.id === 'time-duration')
      )
        return;
      clearTimeout(timer);
      timer = setTimeout(() => this.safeApplyMarquee(), 40);
    });
    this._marqueeObserver.observe(root, { childList: true, subtree: true, characterData: true });
  }

  openFullPlayer() {
    const full = document.getElementById('full-player');
    if (!full || full.classList.contains('active')) return;

    this.updateTrackSaveButtons();
    this.restoreDock = false;
    full.scrollTop = 0;
    full.classList.remove('closing', 'is-dismissing', 'is-dragging');
    full.style.transition = 'none';
    full.style.transform = window.matchMedia(SPLIT_PLAYER_QUERY).matches ? '' : 'translate3d(0, 100%, 0)';
    full.style.opacity = '1';
    void full.offsetHeight;
    full.classList.add('active', 'is-opening');
    this.setPlayerExpanded(!window.matchMedia(SPLIT_PLAYER_QUERY).matches);
    full.style.transform = '';
    full.style.transition = '';

    const entry = full
      .getAnimations()
      .find(animation => ['auraFullPlayerSlideUp', 'open-docked-player'].includes(animation.animationName));
    if (entry)
      entry.finished.then(
        () => full.classList.remove('is-opening'),
        () => {}
      );
    else full.classList.remove('is-opening');

    this.sendNativeMessage('overlay', { open: true, type: 'full-player' });
    this.safeApplyMarquee();
  }

  setPlayerExpanded(expanded) {
    const full = document.getElementById('full-player');
    this.resetPlayerGesture?.();
    this.dockMotion?.reset();
    full.classList.toggle('player-expanded', expanded);
    const modalPlayer = full.classList.contains('active') && (expanded || !window.matchMedia(SPLIT_PLAYER_QUERY).matches);
    document.getElementById('app').inert = modalPlayer;
    document.querySelector('.bottom-nav').inert = modalPlayer;
    document.getElementById('mini-player').inert = full.classList.contains('active');
    const button = document.getElementById('btn-expand-player');
    button.setAttribute('aria-pressed', String(expanded));
    button.setAttribute('aria-label', expanded ? '오른쪽 플레이어로 접기' : '전체 화면으로 펼치기');
    full.scrollTop = 0;
    this.safeApplyMarquee();
  }

  closeFullPlayer() {
    this.restoreDock = false;
    const full = document.getElementById('full-player');
    if (!full || !full.classList.contains('active') || full.classList.contains('is-dismissing')) return;

    const style = getComputedStyle(full);
    const { transform, opacity, clipPath } = style;
    const duration = parseFloat(style.getPropertyValue('--player-motion-duration'));
    const easing = style.getPropertyValue('--player-motion-easing').trim();
    const docked = this.dockMotion?.enabled;
    if (!docked) full.style.clipPath = clipPath;
    full.classList.remove('is-opening', 'is-dragging');
    full.classList.add('is-dismissing');
    const finish = () => {
      full.classList.remove('active', 'is-dismissing');
      full.style.transition = '';
      full.style.transform = '';
      full.style.opacity = '';
      full.style.clipPath = '';
      this.setPlayerExpanded(false);
      this.sendNativeMessage('overlay', { open: false, type: 'full-player' });
      this.safeApplyMarquee();
    };
    if (docked) {
      this.dockMotion.settle(true, duration, finish);
      return;
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finish();
      return;
    }

    const animation = full.animate(
      [
        { transform, opacity },
        { transform: 'translateY(100%)', opacity }
      ],
      { duration, easing, fill: 'both' }
    );
    const complete = () => {
      finish();
      animation.cancel();
    };
    animation.finished.then(complete, complete);
  }

  setupSwipeDismissals() {
    const notifyOverlayState = () => {
      const anyOverlay = !!document.querySelector('.bottom-sheet-overlay.active, .modal-overlay.active, #full-player.active');
      this.sendNativeMessage('overlay', { open: anyOverlay, type: 'overlay' });
    };

    const overlayObserver = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        if (mutation.type !== 'attributes' || mutation.attributeName !== 'class') continue;
        const el = mutation.target;
        const id = el.id;
        const isActive = el.classList.contains('active');
        if (id === 'create-sheet-overlay') {
          const createButton = document.getElementById('btn-nav-create');
          const createSheet = el.querySelector('.bottom-sheet');
          const isOpening = isActive && !createSheet?.classList.contains('is-dismissing');
          createButton?.classList.toggle('is-open', isOpening);
          createButton?.setAttribute('aria-expanded', String(isOpening));
          createButton?.setAttribute('aria-label', isOpening ? '만들기 메뉴 닫기' : '만들기 메뉴 열기');
        }
        if (isActive && !this.overlayStack.includes(id)) {
          el.querySelector(':scope > .bottom-sheet')?.classList.add('is-opening');
          el.scrollTop = 0;
          el.querySelectorAll(
            '.bottom-sheet, .sheet-menu-list, .create-sheet-options, .modal-dialog, .modal-body-scroll, .queue-list'
          ).forEach(scrollable => {
            scrollable.scrollTop = 0;
          });
        }
        const index = this.overlayStack.indexOf(id);
        if (isActive && index === -1) this.overlayStack.push(id);
        if (!isActive && index !== -1) this.overlayStack.splice(index, 1);
        if (!isActive) {
          const sheet = el.querySelector(':scope > .bottom-sheet, :scope > .modal-dialog');
          if (id === 'playlist-picker-overlay') {
            el.onclick = null;
            document.getElementById('picker-playlists').replaceChildren();
          }
          sheet?.classList.remove('is-opening', 'is-expanded');
          sheet?.style.removeProperty('--sheet-height');
          if (sheet?.classList.contains('modal-dialog')) sheet.style.transform = '';
        }
      }
      notifyOverlayState();
    });
    document.querySelectorAll('.bottom-sheet-overlay, .modal-overlay, #profile-drawer-overlay, #full-player').forEach(el => {
      overlayObserver.observe(el, { attributes: true, attributeFilter: ['class'] });
    });

    document.querySelectorAll('.bottom-sheet-overlay, .collection-cover-menu-layer, #modal-overlay').forEach(overlay => {
      const sheet = overlay.querySelector('.bottom-sheet, .collection-cover-menu, .modal-dialog');
      if (!sheet) return;
      const coverMenu = sheet.classList.contains('collection-cover-menu');
      const formDialog = sheet.classList.contains('modal-dialog');
      const canDrag = () => !formDialog || (matchMedia('(max-width: 420px)').matches && !this.musicImportInProgress);
      const fullHeightList = overlay.id === 'playlist-picker-overlay';
      const scrollers = '.sheet-menu-list, .queue-list, .create-sheet-options, #modal-body, .modal-body-scroll';
      const scrollBody = target =>
        target.closest(scrollers) ||
        Array.from(sheet.querySelectorAll(scrollers)).find(el => el.scrollHeight > el.clientHeight + 1) ||
        sheet;
      const createButton = overlay.id === 'create-sheet-overlay' ? document.getElementById('btn-nav-create') : null;
      if (createButton) {
        const alignWithButton = () => {
          const bounds = createButton.getBoundingClientRect();
          sheet.style.setProperty('--create-anchor', bounds.left + bounds.width / 2 + 'px');
        };
        const observer = new ResizeObserver(alignWithButton);
        observer.observe(createButton.closest('nav'));
        observer.observe(overlay);
      }
      sheet.addEventListener('animationend', event => {
        if (event.target === sheet && event.animationName === 'auraSheetSlideUp') {
          sheet.classList.remove('is-opening');
          sheet.style.removeProperty('--sheet-entry-transform');
        }
      });
      let gesture = null;
      let pointerId = null;
      let touchId = null;
      let suppressClick = false;

      const overflow = el => Math.max(0, el.scrollHeight - el.clientHeight);
      const expandedHeight = base => {
        const bounds = overlay.getBoundingClientRect();
        const available =
          bounds.height -
          (parseFloat(getComputedStyle(sheet).marginBottom) || 0) -
          (parseFloat(getComputedStyle(overlay).paddingTop) || 0) -
          16;
        const hidden = Math.max(overflow(sheet), ...Array.from(sheet.querySelectorAll(scrollers), overflow));
        return Math.max(base, Math.min(sheet.offsetHeight + hidden, available));
      };
      sheet.addEventListener(
        'wheel',
        event => {
          if (
            createButton ||
            !canDrag() ||
            event.ctrlKey ||
            !event.deltaY ||
            Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
            sheet.classList.contains('is-dismissing')
          )
            return;
          if (sheet.classList.contains('is-expanded')) {
            const scroller = scrollBody(event.target);
            const travel = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? sheet.offsetHeight : 1);
            if (travel < 0 && -travel > scroller.scrollTop) {
              scroller.scrollTop = 0;
              sheet.classList.remove('is-expanded');
              sheet.style.removeProperty('--sheet-height');
              event.preventDefault();
            }
            return;
          }
          if (event.deltaY < 0) return;
          const base = sheet.offsetHeight;
          const limit = expandedHeight(base);
          if (limit <= base + 1) return;
          sheet.dataset.restHeight = String(base);
          sheet.style.setProperty('--sheet-height', limit + 'px');
          sheet.classList.add('is-expanded');
          const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? base : 1);
          scrollBody(event.target).scrollTop += Math.max(0, delta - (limit - base));
          event.preventDefault();
        },
        { passive: false }
      );

      const start = (target, point) => {
        suppressClick = false;
        if (
          !canDrag() ||
          !overlay.classList.contains(coverMenu ? 'is-visible' : 'active') ||
          sheet.classList.contains('is-dismissing')
        )
          return;
        if (target.closest('input, textarea, select, [draggable="true"], .drag-handle')) return;
        const scroller = fullHeightList ? target.closest(scrollers) || sheet : scrollBody(target);
        gesture = {
          x: point.clientX,
          y: point.clientY,
          scroller,
          distance: 0,
          dragging: false,
          lastY: point.clientY,
          lastTime: performance.now(),
          velocity: 0
        };
      };

      const move = (point, event) => {
        if (!gesture || sheet.classList.contains('is-dismissing')) return;
        const dy = point.clientY - gesture.y;
        const dx = Math.abs(point.clientX - gesture.x);
        if (!gesture.dragging) {
          if (Math.max(dx, Math.abs(dy)) < 5) return;
          const scroller = gesture.scroller;
          const expanded = sheet.classList.contains('is-expanded');
          const insideQueue = scroller.id === 'queue-list-container';
          let canScroll = (expanded || fullHeightList) && (dy < 0 || ((insideQueue || fullHeightList) && scroller.scrollTop > 1));
          if (createButton) {
            canScroll = dy < 0 ? scroller.scrollTop < overflow(scroller) - 1 : scroller.scrollTop > 1;
          }
          const nativeScroll = canScroll && event.type === 'touchmove' && scroller.contains(event.target);
          if (Math.abs(dy) <= dx || nativeScroll) {
            gesture = null;
            return;
          }
          gesture.dragging = true;
          gesture.resizing = !createButton && (dy < 0 || expanded || scroller.scrollTop > 0);
          if (gesture.resizing) {
            gesture.height = sheet.offsetHeight;
            gesture.base = expanded ? Number(sheet.dataset.restHeight) : gesture.height;
            sheet.dataset.restHeight = String(gesture.base);
            gesture.limit = expandedHeight(gesture.base);
            if (dy < 0 && gesture.limit <= gesture.height + 1 && !overflow(scroller)) {
              gesture = null;
              return;
            }
            gesture.scrollStart = scroller.scrollTop;
            gesture.lastHeight = gesture.height;
          }
          suppressClick = true;
          const { transform, opacity } = getComputedStyle(sheet);
          gesture.position = new DOMMatrix(transform === 'none' ? undefined : transform);
          gesture.startOffset = gesture.position.m42;
          if (createButton) {
            gesture.fadeDistance = Math.max(1, sheet.offsetHeight);
            createButton.classList.add('is-dragging');
          }
          if (sheet.classList.contains('is-opening')) sheet.style.opacity = opacity;
          sheet.classList.remove('is-opening');
          sheet.classList.add('is-dragging');
          if (pointerId !== null) {
            try {
              sheet.setPointerCapture(pointerId);
            } catch (_) {}
          }
        }
        if (gesture.resizing) {
          const resizeDistance = dy > 0 ? Math.max(0, dy - gesture.scrollStart) : dy;
          gesture.distance = resizeDistance;
          const now = performance.now();
          gesture.velocity = (point.clientY - gesture.lastY) / Math.max(1, now - gesture.lastTime);
          gesture.lastY = point.clientY;
          gesture.lastTime = now;
          const height = Math.min(gesture.limit, Math.max(gesture.base, gesture.height - resizeDistance));
          if (height !== gesture.lastHeight) {
            sheet.style.setProperty('--sheet-height', height + 'px');
            gesture.lastHeight = height;
          }
          const offset =
            dy > 0 ? Math.max(0, gesture.scrollStart - dy) : gesture.scrollStart + Math.max(0, gesture.height - dy - height);
          if (offset || gesture.lastScroll) gesture.scroller.scrollTop = offset;
          gesture.lastScroll = offset;
          if (event.cancelable) event.preventDefault();
          return;
        }
        gesture.distance = createButton ? dy : Math.max(0, dy);
        gesture.position.m42 = gesture.startOffset + gesture.distance;
        sheet.style.transform = gesture.position.toString();
        const progress = Math.max(0, 1 - Math.abs(gesture.distance) / (gesture.fadeDistance || 260));
        overlay.style.setProperty('--sheet-backdrop-progress', String(progress));
        if (createButton) {
          const opacity = String(Math.max(0, 1 - Math.abs(dy) / (gesture.fadeDistance * 0.75)));
          sheet.style.opacity = opacity;
          createButton.style.setProperty('--create-circle-opacity', opacity);
          createButton.style.setProperty('--create-progress', String(progress));
          createButton.style.setProperty('--create-turn', (dy < 0 ? 90 - 45 * progress : 45 * progress) + 'deg');
        }
        if (event.cancelable) event.preventDefault();
      };

      const finish = (cancelled = false) => {
        const ended = gesture;
        gesture = null;
        if (!ended?.dragging || sheet.classList.contains('is-dismissing')) return;
        const releaseHeight = sheet.offsetHeight;
        sheet.classList.remove('is-dragging');
        if (ended.resizing) {
          let expand = sheet.classList.contains('is-expanded');
          if (!cancelled && Math.abs(ended.distance) >= 8) {
            const fling = performance.now() - ended.lastTime < 120 && Math.abs(ended.velocity) >= 0.4;
            expand = fling ? ended.velocity < 0 : releaseHeight >= (ended.base + ended.limit) / 2;
          }
          sheet.classList.toggle('is-expanded', expand);
          if (expand) sheet.style.setProperty('--sheet-height', ended.limit + 'px');
          else {
            ended.scroller.scrollTop = 0;
            sheet.style.removeProperty('--sheet-height');
          }
          sheet.style.transform = '';
          sheet.style.opacity = '';
          return;
        }
        const threshold = Math.max(36, Math.min(96, sheet.clientHeight * 0.2));
        if (!cancelled && Math.abs(ended.distance) >= threshold) {
          if (formDialog) {
            sheet.style.transform = '';
            document.getElementById('btn-modal-cancel').click();
          } else if (coverMenu) overlay.querySelector('[data-cover-action="dismiss"]').click();
          else this.closeOverlayWithAnimation(overlay.id, ended.distance < 0 ? 'up' : 'down');
        } else {
          if (createButton) {
            createButton.classList.remove('is-dragging');
            createButton.style.removeProperty('--create-circle-opacity');
            createButton.style.removeProperty('--create-progress');
            createButton.style.removeProperty('--create-turn');
          }
          sheet.style.transform = '';
          sheet.style.opacity = '';
          overlay.style.removeProperty('--sheet-backdrop-progress');
        }
      };

      sheet.addEventListener('pointerdown', event => {
        if (event.pointerType === 'touch' || !event.isPrimary || event.button !== 0) return;
        start(event.target, event);
        if (gesture) pointerId = event.pointerId;
      });
      sheet.addEventListener('pointermove', event => {
        if (event.pointerId === pointerId) move(event, event);
      });
      const finishPointer = event => {
        if (event.pointerId !== pointerId) return;
        pointerId = null;
        finish(event.type === 'pointercancel');
      };
      sheet.addEventListener('pointerup', finishPointer);
      sheet.addEventListener('pointercancel', finishPointer);
      sheet.addEventListener('pointerleave', event => {
        if (!gesture?.dragging) finishPointer(event);
      });

      sheet.addEventListener(
        'touchstart',
        event => {
          if (event.touches.length !== 1) {
            touchId = null;
            finish(true);
            return;
          }
          const touch = event.touches[0];
          start(event.target, touch);
          if (gesture) touchId = touch.identifier;
        },
        { passive: true }
      );
      sheet.addEventListener(
        'touchmove',
        event => {
          const touch = event.touches[0];
          if (event.touches.length === 1 && touch.identifier === touchId) move(touch, event);
        },
        { passive: false }
      );
      const finishTouch = event => {
        const touch = Array.from(event.changedTouches).find(item => item.identifier === touchId);
        if (!touch) return;
        if (createButton && gesture && event.type === 'touchend' &&
            (gesture.dragging || Math.abs(touch.clientY - gesture.y) >= TOUCH_DRAG_SLOP)) {
          move(touch, event);
        }
        touchId = null;
        finish(event.type === 'touchcancel');
      };
      sheet.addEventListener('touchend', finishTouch, { passive: !createButton });
      sheet.addEventListener('touchcancel', finishTouch, { passive: true });
      sheet.addEventListener(
        'click',
        event => {
          if (!suppressClick || !event.detail) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        true
      );
    });
  }

  getDetailId(view) {
    return {
      'playlist-detail': this.state.activePlaylistId,
      'album-detail': this.state.albumDetailId,
      'artist-detail': this.state.artistDetailId

    }[view];
  }

  captureViewPosition() {
    const view = this.state.activeView;
    const active = document.getElementById(`view-${view}`);
    return {
      view,
      detailId: this.getDetailId(view),
      scrollTop: document.getElementById('content-area').scrollTop,
      scrollLeft: Array.from(
        active?.querySelectorAll('.horizontal-scroll, .playlist-detail-tools') || [],
        rail => rail.scrollLeft
      ),
      playlistSearch: view === 'playlist-detail' ? document.getElementById('playlist-search-input').value : '',
      sortMode: this.state[view.replace('-detail', '') + 'SortMode']
    };
  }

  restoreViewPosition(entry) {
    const content = document.getElementById('content-area');
    const active = document.getElementById(`view-${entry.view}`);
    active?.querySelectorAll('.horizontal-scroll, .playlist-detail-tools').forEach((rail, index) => {
      rail.scrollLeft = entry.scrollLeft[index] || 0;
    });
    content.scrollTo({ top: entry.scrollTop, behavior: 'instant' });
    if (this._collectionDetail) this._collectionDetail.restoredScrollTop = content.scrollTop;
    this.updateCollectionDetailScroll();
  }

  rememberDetailBackView(targetView, targetId) {
    const currentView = this.state.activeView;
    if (!currentView || (currentView === targetView && targetId === this.getDetailId(currentView))) return;
    const stack = this.state.detailBackStack || (this.state.detailBackStack = []);
    stack.push(this.captureViewPosition());
    this.state.detailBackView = currentView;
  }

  navigateBackFromDetail() {
    const stack = this.state.detailBackStack || (this.state.detailBackStack = []);
    const entry = stack.pop();
    const previousView = entry?.view || this.state.previousView || 'library';
    this.state.detailBackView = stack[stack.length - 1]?.view || previousView;
    if (!entry) {
      this.switchView(previousView);
      return;
    }
    this.returnToView(entry);
  }

  returnToView(entry) {
    const playlistSearch = document.getElementById('playlist-search-input');
    const playlistChanged =
      entry.view === 'playlist-detail' &&
      (entry.playlistSearch !== playlistSearch.value || entry.sortMode !== this.state.playlistSortMode);
    const orderChanged =
      (entry.view === 'artist-detail' && entry.sortMode !== this.state.artistSortMode) ||
      (entry.view === 'album-detail' && entry.sortMode !== this.state.albumSortMode);
    if (entry.detailId !== this.getDetailId(entry.view) || playlistChanged || orderChanged) {
      const options = { rememberBack: false, restore: entry };
      if (entry.view === 'album-detail' && this.openAlbumDetail(entry.detailId, options)) return;
      if (entry.view === 'artist-detail') return this.openArtistDetail(entry.detailId, options);

      if (entry.view === 'playlist-detail') {
        const playlist = this.getPlaylist(entry.detailId);
        if (playlist) return this.openPlaylistDetail(playlist, options);
      }
      return this.switchView(this.state.activeTab || 'library');
    }
    this.switchView(entry.view, { restore: entry });
  }

  backFromSettings() {
    const entry = this.settingsReturnView;
    this.settingsReturnView = null;
    if (entry) this.returnToView(entry);
    else this.switchView(this.state.activeTab || 'home');
  }

  handleBackNavigation() {
    const progress = document.getElementById('aura-import-progress');
    if (progress) {
      const close = progress.querySelector('#aura-import-close');
      if (!close.hidden) close.click();
      return true;
    }
    const alert = document.getElementById('aura-native-dialog-overlay');
    if (alert?._dismiss) {
      alert._dismiss();
      return true;
    }
    if (this.dismissConfirmation) {
      this.dismissConfirmation();
      return true;
    }
    if (this.closeNameDialog) {
      this.closeNameDialog();
      return true;
    }
    if (this.closeCollectionWorkspace) {
      this.closeCollectionWorkspace();
      return true;
    }
    if (this._backFromCoverEditor) {
      this._backFromCoverEditor();
      return true;
    }
    if (this.closeCollectionDetails) {
      this.closeCollectionDetails();
      return true;
    }
    const modal = document.getElementById('modal-overlay');
    if (modal?.classList.contains('active')) {
      this.closeMusicImport();
      return true;
    }

    this.overlayStack = this.overlayStack.filter(id => document.getElementById(id)?.classList.contains('active'));

    const docked =
      window.matchMedia(SPLIT_PLAYER_QUERY).matches &&
      !document.getElementById('full-player').classList.contains('player-expanded');
    const lastOverlayId = this.overlayStack
      .slice()
      .reverse()
      .find(id => id !== 'full-player' || !docked);
    if (this.state.activeView === 'settings' && !lastOverlayId) {
      this.backFromSettings();
      return true;
    }
    if (lastOverlayId) {
      if (
        lastOverlayId === 'full-player' &&
        window.matchMedia(SPLIT_PLAYER_QUERY).matches &&
        document.getElementById('full-player').classList.contains('player-expanded')
      ) {
        this.setPlayerExpanded(false);
        return true;
      }
      if (lastOverlayId === 'full-player') {
        this.closeFullPlayer();
      } else if (lastOverlayId === 'profile-drawer-overlay') {
        this.closeProfileDrawer();
      } else {
        this.closeOverlayWithAnimation(lastOverlayId);
      }
      return true;
    }

    if (this.browse?.back()) return true;
    const detailViews = new Set(['playlist-detail', 'artist-detail', 'album-detail']);
    if (detailViews.has(this.state.activeView)) {
      this.navigateBackFromDetail();
      return true;
    }
    return false;
  }

  closeOverlayWithAnimation(id, direction = 'down') {
    const overlay = document.getElementById(id);
    const sheet = overlay?.querySelector('.bottom-sheet');
    if (overlay?.inert || !overlay?.classList.contains('active') || !sheet || sheet.classList.contains('is-dismissing')) return;

    const isCreateMenu = id === 'create-sheet-overlay';
    const { transform, opacity } = getComputedStyle(sheet);
    const position = new DOMMatrix(transform === 'none' ? undefined : transform);
    sheet.style.transition = 'none';
    sheet.style.transform = position.toString();
    sheet.style.opacity = opacity;
    sheet.classList.remove('is-opening', 'is-dragging');
    sheet.classList.add('is-dismissing');
    void sheet.offsetWidth;

    if (isCreateMenu) {
      window.clearTimeout(this._createMenuTimer);
      const createButton = document.getElementById('btn-nav-create');
      if (direction === 'up') {
        const restAngle = parseFloat(createButton.style.getPropertyValue('--create-rest-angle')) || 0;
        createButton.style.setProperty('--create-rest-angle', restAngle + 90 + 'deg');
      }
      createButton.classList.remove('is-dragging', 'is-open');
      createButton.style.removeProperty('--create-circle-opacity');
      createButton.style.removeProperty('--create-progress');
      createButton.style.removeProperty('--create-turn');
      createButton.setAttribute('aria-expanded', 'false');
      createButton.setAttribute('aria-label', '만들기 메뉴 열기');
      sheet.style.opacity = '0';
    }
    sheet.style.transition = '';
    sheet.style.removeProperty('--sheet-entry-transform');
    sheet.style.transform =
      isCreateMenu && direction === 'up'
        ? `translateY(${Math.min(-sheet.offsetHeight, position.m42)}px)`
        : `translateY(max(${position.m42}px, calc(100% + var(--sheet-bottom-gap, 0px))))`;
    overlay.style.setProperty('--sheet-backdrop-progress', '0');

    const closeTimer = window.setTimeout(
      () => {
        overlay.classList.remove('active');
        sheet.classList.remove('is-dismissing');
        overlay.style.removeProperty('--sheet-backdrop-progress');
        sheet.style.transform = '';
        sheet.style.opacity = '';
        this.sendNativeMessage('overlay', { open: false, type: id });
      },
      isCreateMenu ? 220 : 290
    );
    if (isCreateMenu) this._createMenuTimer = closeTimer;
  }

  renderAll() {
    this.updateTrackSaveButtons();
    if (this.state.activeView === 'search') this.browse.search();
    if (this.state.activeView === 'home') this.renderHome();
    if (this.state.activeView === 'library') {
      this.renderLibrary(document.getElementById('library-search-input').value);
    }

    setTimeout(() => this.safeApplyMarquee(), 50);
  }

  updateHomeNowPlayingIndicators() {
    const context = this.state.playbackContext;
    const contextType = context?.type;
    let contextId = String(context?.id ?? '').trim();
    if (contextType === 'artist') {
      contextId ||= (context.name || this.getCurrentTrack()?.artist || '').trim();
      if (contextId && !contextId.startsWith('artist:')) contextId = `artist:${contextId}`;
    }

    document.querySelectorAll('#home-quick-grid .quick-card').forEach(card => {
      const matchesContext =
        Boolean(this.state.currentTrackId && contextId) &&
        card.dataset.homeContextType === contextType &&
        card.dataset.homeContextId === contextId;
      card.classList.toggle('is-context-active', matchesContext);
      card.classList.toggle('is-now-playing', matchesContext && this.state.isPlaying);
      if (matchesContext) card.setAttribute('aria-current', 'true');
      else card.removeAttribute('aria-current');
    });
  }

  getCollectionSubtitle(type, item) {
    if (type === 'album') return item.artist || '알 수 없는 아티스트';
    if (type === 'artist') return `아티스트 · ${item.trackCount}곡`;
    return `플레이리스트 · ${this.getTracksForPlaylist(item).length}곡`;
  }

  readCollectionPreference(key, value) {
    if (key === 'libraryProfile' && typeof value === 'string' && value.trim()) {
      this.libraryPreferences.name = value.trim();
      this.browse?.profile();
    }
    if (key === 'libraryMembers' && Array.isArray(value)) {
      this.libraryPreferences.members = new Set(value.filter(id => typeof id === 'string' && /^(album|artist):./.test(id)));
    }
    if (key === 'libraryPins' && Array.isArray(value)) {
      this.libraryPreferences.pins = value.filter(id => typeof id === 'string');
    }
    if (key.startsWith('artistDetails:') && typeof value?.name === 'string') {
      this.artistDetails.set(key.slice('artistDetails:'.length), {
        name: value.name,
        description: typeof value.description === 'string' ? value.description : ''
      });
    }
    if (
      key.startsWith('shortcut:') &&
      Number.isFinite(value?.last) &&
      Number.isFinite(value?.weight) &&
      Number.isFinite(value?.first)
    ) {
      this.shortcutHistory.set(key.slice('shortcut:'.length), value);
    }
  }

  recordShortcutPlay(context, track) {
    let key;
    if (context?.type === 'artist' && context.id) key = context.id;
    else if (['playlist', 'album'].includes(context?.type) && context.id) key = context.type + ':' + context.id;
    else {
      const album = this.albumIdForTrack(track, context);
      if (album) key = 'album:' + album;
      else if (track.artist) key = 'artist:' + track.artist;
    }
    if (!key) return;
    const now = track.lastPlayedAt || Date.now();
    const previous = this.shortcutHistory.get(key);
    const weight = previous ? previous.weight * this.shortcutDecay(now - previous.last) : 0;
    const entry = { first: previous?.first ?? now, last: now, weight: 1 + weight };
    this.shortcutHistory.set(key, entry);
    void this.storage.saveStateKey('shortcut:' + key, entry).catch(error => console.warn('홈 재생 기록 저장 실패', error));
  }

  shortcutDecay(age) {
    return Math.pow(0.5, Math.max(0, age) / (14 * 86400000));
  }

  renderHome() {
    // switchView renders the latest history when the home tab becomes visible.
    if (this.state.activeView !== 'home') return;
    const quickGrid = document.getElementById('home-quick-grid');
    if (!quickGrid) return;

    const artistCovers = this.getStoredLocalObject('auraArtistCovers');
    const artistMap = new Map();
    for (const track of this.state.tracks) {
      const name = track.artist?.trim() || 'Unknown Artist';
      let artist = artistMap.get(name);
      if (!artist) {
        artist = { name, trackCount: 0, lastPlayedAt: 0, playCount: 0, coverData: artistCovers[name] || '' };
        artistMap.set(name, artist);
      }
      artist.trackCount++;
      artist.lastPlayedAt = Math.max(artist.lastPlayedAt, track.lastPlayedAt || 0);
      artist.playCount += track.playCount || 0;
      if (!artist.coverData && track.artworkData) artist.coverData = track.artworkData;
    }
    const artistItems = [...artistMap.values()];

    const albumItems = this.getAlbumGroups({ sortTracks: false }).map(album => ({
      id: album.id,
      name: album.name,
      artist: album.artist,
      coverData: album.coverData,
      lastPlayedAt: album.lastPlayedAt,
      playCount: album.tracks.reduce((sum, track) => sum + (track.playCount || 0), 0)
    }));

    const recentPlaylists = this.state.playlists.filter(playlist => playlist.lastPlayedAt);

    const recentEntities = [
      ...albumItems
        .filter(album => album.lastPlayedAt)
        .map(item => ({ type: 'album', item, lastPlayedAt: item.lastPlayedAt, key: `album:${item.id}` })),
      ...artistItems
        .filter(artist => artist.lastPlayedAt)
        .map(item => ({ type: 'artist', item, lastPlayedAt: item.lastPlayedAt, key: `artist:${item.name}` })),
      ...recentPlaylists.map(item => ({
        type: 'playlist',
        item,
        lastPlayedAt: item.lastPlayedAt || 0,
        key: `playlist:${item.id}`
      }))
    ].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);

    const now = Date.now();
    const candidates = [
      ...albumItems.map(item => ({ type: 'album', item, key: 'album:' + item.id })),
      ...artistItems.map(item => ({ type: 'artist', item, key: 'artist:' + item.name })),
      ...this.state.playlists.map(item => ({ type: 'playlist', item, key: 'playlist:' + item.id }))
    ];
    let historyStart = Infinity;
    for (const entry of this.shortcutHistory.values()) historyStart = Math.min(historyStart, entry.first);
    const quickItems = candidates
      .flatMap(entity => {
        const history = this.shortcutHistory.get(entity.key);
        const last = history?.last ?? entity.item.lastPlayedAt;
        if (!last || (!history && last >= historyStart) || now - last > 90 * 86400000) return [];
        const frequency = history?.weight ?? Math.min(entity.item.playCount || 1, 8);
        return [{ ...entity, last, score: this.shortcutDecay(now - last) * (1 + Math.log1p(frequency)) }];
      })
      .sort((a, b) => b.score - a.score || b.last - a.last || a.key.localeCompare(b.key))
      .slice(0, 8);

    let playlistArtworkLookup;
    const createEntityCard = (entry, section) => {
      const compact = section === 'quick';
      const card = document.createElement('div');
      card.className = compact
        ? `quick-card clickable${entry.type === 'artist' ? ' artist-home-quick-card' : ''}`
        : 'media-card clickable';
      if (section === 'recent') card.classList.add('home-recent-card');
      const item = entry.item;
      if (compact) {
        card.dataset.homeContextType = entry.type;
        card.dataset.homeContextId = entry.type === 'artist' ? `artist:${item.name}` : String(item.id ?? '').trim();
      }
      let title = '';
      let art = '';
      let fallback = 'album';
      let cover = '';

      if (entry.type === 'artist') {
        title = this.artistDisplayName(item.name);
        cover = item.coverData;
        fallback = 'person';
      } else if (entry.type === 'album') {
        title = item.name;
        cover = item.coverData || '';
        fallback = 'album';
      } else {
        title = item.name || '';
      }

      art =
        entry.type === 'playlist'
          ? this.playlistCoverMarkup(item, (playlistArtworkLookup ??= this.buildArtworkLookup()))
          : cover
            ? `<img loading="lazy" src="${escapeHtml(cover)}" alt="">`
            : `<span class="material-symbols-rounded">${fallback}</span>`;

      if (compact) {
        const nowPlayingIndicator = ['album', 'playlist', 'artist'].includes(entry.type)
          ? '<span class="home-now-playing-indicator" aria-hidden="true"><i></i><i></i><i></i></span>'
          : '';
        card.innerHTML = `
          <div class="quick-card-art${entry.type === 'artist' ? ' artist-home-quick-art artist-artwork' : ''}">${art}</div>
          <div class="quick-title-viewport track-title-viewport"><span class="title marquee-content">${escapeHtml(title)}</span></div>
          ${nowPlayingIndicator}
        `;
      } else {
        const subtitle = section === 'artists' ? '' : this.getCollectionSubtitle(entry.type, item);
        card.innerHTML = `
          <div class="media-card-art${entry.type === 'artist' ? ' artist-home-quick-art artist-artwork' : ''}">${art}</div>
          <div class="track-title-viewport home-media-title"><div class="title marquee-content">${escapeHtml(title)}</div></div>
          ${subtitle ? `<div class="track-artist-viewport home-media-title"><div class="subtitle marquee-content">${escapeHtml(subtitle)}</div></div>` : ''}
        `;
      }

      const id = entry.type === 'artist' ? item.name : item.id;
      this.bindLongPress(card, () => this.browse.more({ type: entry.type, id }));
      card.onclick = () => {
        if (entry.type === 'artist') this.openArtistDetail(item.name);
        else if (entry.type === 'album') this.openAlbumDetail(item.id);
        else this.openPlaylistDetail(item);
      };
      return card;
    };

    const followedArtists = artistItems
      .filter(item => this.libraryPreferences.members.has('artist:' + item.name))
      .map(item => ({ type: 'artist', item }));
    const topAlbums = albumItems
      .filter(album => album.playCount > 0)
      .sort((a, b) => b.playCount - a.playCount || b.lastPlayedAt - a.lastPlayedAt || a.name.localeCompare(b.name, 'ko'))
      .slice(0, 10)
      .map(item => ({ type: 'album', item }));

    const renderSection = (id, entries, section) => {
      const list = document.getElementById(id);
      list.parentElement.hidden = !entries.length;
      list.replaceChildren(...entries.map(entry => createEntityCard(entry, section)));
    };
    quickGrid.replaceChildren(...quickItems.map(entry => createEntityCard(entry, 'quick')));
    this.updateHomeNowPlayingIndicators();
    renderSection('home-recently-played', recentEntities.slice(0, 10), 'recent');
    renderSection('home-followed-artists', followedArtists, 'artists');
    renderSection('home-top-played', topAlbums, 'albums');
    document.getElementById('home-empty').hidden = Boolean(
      quickItems.length || recentEntities.length || followedArtists.length || topAlbums.length
    );
  }

  renderLibrary(query = '') {
    document.getElementById('current-sort-label').textContent = this.sortOptions[this.state.activeSort] || '최근 추가순';
    const rows = browseItems(this, this.state.activeFilter, query);
    document.getElementById('library-list').classList.toggle('grid-view', rows.length > 0 && this.state.activeViewMode === 'grid');
    this.browse.library(rows);
  }

  albumTypeLabel(id) {
    return ALBUM_TYPES.get(this.albumReleases.get(id)?.type);
  }

  getAlbumById(onlyId) {
    if (!onlyId) return null;
    return this.getAlbumGroups({ onlyId })[0] || null;
  }

  getAlbumDetailGroups(albumId) {
    // Related cards only need metadata. Order the tracks of the open album alone.
    const albums = this.getAlbumGroups({ sortTracks: false });
    const current = albums.find(album => album.id === albumId);
    if (current && !this.albumCollections.has(albumId)) {
      current.tracks = orderAlbumTracks(current.tracks, this.getStoredAlbumTrackOrders()[albumId]);
    }
    return albums;
  }

  getAlbumGroups({ onlyId, sortTracks = true } = {}) {
    const groups = new Map();
    const albumCovers = this.getStoredAlbumCovers();
    const savedOrders = sortTracks ? this.getStoredAlbumTrackOrders() : null;

    const customOnly = onlyId && this.albumCollections.has(onlyId);
    for (const track of customOnly ? [] : this.state.tracks) {
      const id = albumTagId(track);
      if (!id || (onlyId && id !== onlyId) || this.albumCollections.has(id)) continue;
      let group = groups.get(id);
      if (!group) {
        const name = track.album.trim();
        const artist = track.artist?.trim() || 'Unknown Artist';
        group = { id, name, artist, tracks: [], coverData: '', lastPlayedAt: 0, addedAt: 0 };
        groups.set(id, group);
      }
      group.tracks.push(track);
      if (!group.coverData && track.artworkData) group.coverData = track.artworkData;
      group.lastPlayedAt = Math.max(group.lastPlayedAt, track.lastPlayedAt || 0);
      group.addedAt = Math.max(group.addedAt, track.addedAt || 0);
    }

    for (const [id, record] of this.albumCollections) {
      if (record.deleted || (onlyId && id !== onlyId)) continue;
      const tracks = this.tracksByIds(record.trackIds);
      const artists = new Set(tracks.map(track => track.artist?.trim()).filter(Boolean));
      const artist = record.artist || (artists.size > 1 ? '여러 아티스트' : [...artists][0]) || '';
      groups.set(id, {
        id,
        name: record.name,
        artist,
        tracks,
        addedAt: record.createdAt,
        lastPlayedAt: tracks.reduce((latest, track) => Math.max(latest, track.lastPlayedAt || 0), 0),
        coverData: tracks.find(track => track.artworkData)?.artworkData || ''
      });
    }
    for (const group of groups.values()) {
      if (albumCovers[group.id]) group.coverData = albumCovers[group.id];
      if (sortTracks && !this.albumCollections.has(group.id)) {
        group.tracks = orderAlbumTracks(group.tracks, savedOrders[group.id]);
      }
    }
    return [...groups.values()];
  }

  getStoredAlbumCovers() {
    return this.getStoredLocalObject('auraAlbumCovers');
  }

  getStoredAlbumTrackOrders() {
    return this.getStoredLocalObject('auraAlbumTrackOrder');
  }

  getStoredLocalObject(key) {
    const raw = localStorage.getItem(key) || '';
    const cached = this.localStorageObjectCache.get(key);
    if (cached?.raw === raw) return cached.value;

    let value = {};
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
      } catch (_) {}
    }

    this.localStorageObjectCache.set(key, { raw, value });
    return value;
  }

  albumIdForTrack(track, context = null) {
    const tag = albumTagId(track);
    if (!this.albumCollections.size) return tag;
    if (!this._assignedAlbums) {
      const assigned = new Map();
      const entries = [...this.albumCollections].sort(([a, x], [b, y]) => x.createdAt - y.createdAt || a.localeCompare(b));
      for (const [id, record] of entries) {
        for (const trackId of record.trackIds) {
          if (!assigned.has(trackId)) assigned.set(trackId, new Set());
          assigned.get(trackId).add(id);
        }
      }
      this._assignedAlbums = assigned;
    }
    const assigned = this._assignedAlbums.get(track.id);
    if (context?.type === 'album' && assigned?.has(context.id)) return context.id;
    if (tag && (!this.albumCollections.has(tag) || assigned?.has(tag))) return tag;
    return assigned?.values().next().value || '';
  }

  trackAlbumName(track, context = null) {
    const id = this.albumIdForTrack(track, context);
    return id ? this.albumCollections.get(id)?.name || track.album || '' : '';
  }

  async saveAlbumCollection(id, record) {
    await this.storage.saveStateKey(ALBUM_COLLECTION_PREFIX + id, record);
    this.albumCollections.set(id, record);
    this._assignedAlbums = null;
  }

  getAlbumForTrack(track) {
    if (!track) return null;
    const id = this.albumIdForTrack(track);
    return this.getAlbumById(id);
  }

  openAlbumMenu(albumId) {
    const album = this.getAlbumById(albumId);
    if (!album) return;
    document.getElementById('album-sheet-title').textContent = album.name;
    document.getElementById('album-sheet-artist').textContent = album.artist;
    this.setCoverElement(document.getElementById('album-sheet-art'), album.coverData || '', 'album');
    const list = document.getElementById('album-sheet-menu-items');
    list.innerHTML = `
      <button type="button" class="sheet-menu-item clickable" id="btn-album-members"><svg class="action-glyph" aria-hidden="true"><use href="#icon-add-circle"/></svg><span>이 앨범에 추가</span></button>
      <div class="sheet-menu-item clickable" id="btn-album-edit-order"><svg class="action-glyph" aria-hidden="true"><use href="#icon-reorder"/></svg><span>앨범 순서 편집</span></div>
      <button type="button" class="sheet-menu-item clickable" id="btn-album-sort"><svg class="action-glyph" aria-hidden="true"><use href="#icon-sort"/></svg><span>앨범 순서 정렬 기준</span></button>
      <button type="button" class="sheet-menu-item clickable" id="btn-album-release-edit"><svg class="action-glyph" aria-hidden="true"><use href="#icon-edit"/></svg><span>이름 및 세부정보</span></button>
      <div class="sheet-menu-item clickable" id="btn-album-cover-edit"><svg class="action-glyph" aria-hidden="true"><use href="#icon-cover"/></svg><span>커버 이미지 변경</span></div>
      <div class="sheet-menu-item clickable" id="btn-album-go-artist"><svg class="action-glyph" aria-hidden="true"><use href="#icon-artist"/></svg><span>아티스트로 이동하기</span></div>
      <div class="sheet-menu-item clickable" id="btn-album-add-queue"><svg class="action-glyph" aria-hidden="true"><use href="#icon-enqueue"/></svg><span>재생목록에 추가하기</span></div>
      <div class="sheet-menu-item clickable" id="btn-album-add-playlist"><svg class="action-glyph" aria-hidden="true"><use href="#icon-add-circle"/></svg><span>플레이리스트에 추가</span></div>
      <button type="button" class="sheet-menu-item clickable destructive-menu-item" id="btn-album-delete"><svg class="action-glyph" aria-hidden="true"><use href="#icon-delete"/></svg><span>앨범 삭제하기</span></button>`;
    const overlay = document.getElementById('album-sheet-overlay');
    this.browse.membershipAction('album', album.id, list.querySelector('#btn-album-go-artist'));
    this.browse.pinAction('album', album.id, list.querySelector('#btn-album-delete'));
    list.querySelector('#btn-album-delete').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      this.confirmAlbumDeletion(album);
    };
    list.querySelector('#btn-album-members').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      this.openAlbumWorkspace(album, 'add');
    };
    list.querySelector('#btn-album-release-edit').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      this.openAlbumDetailsEditor(album);
    };
    list.querySelector('#btn-album-sort').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      if (this.state.activeView !== 'album-detail' || this.state.albumDetailId !== albumId) this.openAlbumDetail(albumId);
      this.openSortSheet('album');
    };
    list.querySelector('#btn-album-edit-order').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      this.openAlbumWorkspace(album, 'edit');
    };
    list.querySelector('#btn-album-cover-edit').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      this.openAlbumCoverEditor(album.id);
    };
    const goToArtist = list.querySelector('#btn-album-go-artist');
    if (!album.artist || !this.state.tracks.some(track => track.artist === album.artist)) goToArtist.remove();
    goToArtist.onclick = () => {
      this.closeSheet('album-sheet-overlay');
      this.openArtistDetail(album.artist);
    };
    list.querySelector('#btn-album-add-queue').onclick = async () => {
      const inAlbum = this.state.activeView === 'album-detail' && this.state.albumDetailId === albumId;
      await this.appendToQueue(inAlbum ? this.getVisibleAlbumTracks(albumId) : album.tracks);
      this.closeSheet('album-sheet-overlay');
    };
    list.querySelector('#btn-album-add-playlist').onclick = () => {
      this.closeSheet('album-sheet-overlay');
      openPlaylistPicker(
        this,
        album.tracks.map(track => track.id)
      );
    };
    overlay.classList.add('active');
    this.sendNativeMessage('overlay', { open: true, type: 'album-sheet' });
    setTimeout(() => this.safeApplyMarquee(), 30);
  }

  albumCollectionForEdit(album) {
    return (
      this.albumCollections.get(album.id) || {
        name: album.name,
        artist: album.artist,
        createdAt: album.addedAt || Date.now(),
        trackIds: album.tracks.map(track => track.id)
      }
    );
  }

  refreshEditedAlbum(albumId) {
    const inAlbum = this.state.activeView === 'album-detail' && this.state.albumDetailId === albumId;
    this.openAlbumDetail(albumId, inAlbum ? { rememberBack: false, restore: this.captureViewPosition() } : {});
    const playing = this.getCurrentTrack();
    if (playing) {
      this.syncNativeQueue();
      this.updatePlayerUI(playing);
      this.updateMediaSession(playing);
    }
  }

  openAlbumDetailsEditor(album) {
    const albumId = album.id;
    const release = this.albumReleases.get(albumId) || {};
    const record = this.albumCollectionForEdit(album);
    const options = [...ALBUM_TYPES]
      .map(([key, label]) => `<option value="${key}"${key === release.type ? ' selected' : ''}>${label}</option>`)
      .join('');
    openCollectionDetails(this, {
      name: album.name,
      description: release.description,
      drawCover: art => this.setCoverElement(art, this.getStoredAlbumCovers()[albumId] || album.coverData, 'album'),
      editCover: () => this.openAlbumCoverEditor(albumId),
      extraFields: `<label>앨범 아티스트<input name="artist" value="${escapeHtml(record.artist || '')}" placeholder="미입력 시 수록곡 기준"></label>
        <label>앨범 유형<select name="type"><option value="">미지정</option>${options}</select></label>
        <label>발매일<input type="date" name="date" min="0001-01-01" max="9999-12-31" value="${escapeHtml(release.date || '')}"></label>`,
      deleteLabel: '앨범 삭제하기',
      remove: () => this.confirmAlbumDeletion(album),
      save: async data => {
        const artist = data.artist.trim();
        const info = albumReleaseInfo(data);
        const entries = [{ key: ALBUM_RELEASE_PREFIX + albumId, value: info }];
        const changed = data.name !== record.name || artist !== record.artist;
        const collection = { ...this.albumCollectionForEdit(album), name: data.name, artist };
        if (changed) entries.push({ key: ALBUM_COLLECTION_PREFIX + albumId, value: collection });
        await this.storage.saveStateEntries(entries);
        if (changed) {
          this.albumCollections.set(albumId, collection);
          this._assignedAlbums = null;
        }
        this.albumReleases.set(albumId, info);
        this.refreshEditedAlbum(albumId);
      }
    });
  }

  renderAlbumRelease(albumId) {
    const label = document.getElementById('album-release-info');
    const release = this.albumReleases.get(albumId);
    const description = document.getElementById('album-description');
    description.textContent = release?.description || '';
    description.hidden = !description.textContent;
    const parts = [this.albumTypeLabel(albumId)];
    if (release?.date) {
      const [year, month, day] = release.date.split('-');
      const prefix = Number(year) === new Date().getFullYear() ? '' : `${year}년 `;
      parts.push(`${prefix}${Number(month)}월 ${Number(day)}일`);
    }
    label.textContent = parts.filter(Boolean).join(' • ');
    label.hidden = !label.textContent;
  }

  confirmAlbumDeletion(album) {
    this.confirmDeletion('앨범', `${album.name}을(를) 삭제하시겠어요? 수록곡은 보관함에 남습니다.`, async () => {
      await this.deleteAlbum(album.id);
      if (this.state.albumDetailId === album.id) this.state.albumDetailId = null;
      this.state.detailBackStack = this.state.detailBackStack.filter(
        entry => entry.detailId !== album.id || entry.view !== 'album-detail'
      );
      if (this.state.activeView === 'album-detail') this.navigateBackFromDetail();
      else this.renderAll();
      const playing = this.getCurrentTrack();
      if (playing) {
        this.syncNativeQueue();
        this.updatePlayerUI(playing);
        this.updateMediaSession(playing);
      }
    });
  }

  async deleteAlbum(id) {
    if (id.startsWith('album_')) {
      await this.storage.deleteStateKey(ALBUM_COLLECTION_PREFIX + id);
      this.albumCollections.delete(id);
    } else {
      await this.saveAlbumCollection(id, { deleted: true, trackIds: [] });
    }
    this._assignedAlbums = null;
    this.albumReleases.delete(id);
    const cleanup = [this.storage.deleteStateKey(ALBUM_RELEASE_PREFIX + id), this.storage.deleteCoverSource('album:' + id)];
    if (this.libraryPreferences.members.has('album:' + id)) cleanup.push(this.browse.setMember('album:' + id, false));
    for (const field of ['auraAlbumCovers', 'auraAlbumTrackOrder']) {
      try {
        const values = this.getStoredLocalObject(field);
        if (Object.hasOwn(values, id)) {
          const remaining = { ...values };
          delete remaining[id];
          localStorage.setItem(field, JSON.stringify(remaining));
        }
      } catch (error) {
        console.warn('삭제한 앨범의 부가 정보를 정리하지 못했습니다.', field, error);
      }
    }
    if (this.state.playbackContext?.type === 'album' && this.state.playbackContext.id === id) {
      const context = this.normalizePlaybackContext({ type: 'library' }, this.getCurrentTrack());
      this.state.playbackContext = context;
      cleanup.push(this.storage.saveStateKey('sourcePlaylist', context));
    }
    for (const result of await Promise.allSettled(cleanup)) {
      if (result.status === 'rejected') console.warn('삭제한 앨범의 부가 정보를 정리하지 못했습니다.', result.reason);
    }
  }

  openCreateAlbumModal() {
    openNameDialog(this, {
      type: '앨범',
      names: this.getAlbumGroups({ sortTracks: false }).map(album => album.name),
      save: async name => {
        const id = 'album_' + (crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'));
        await this.saveAlbumCollection(id, { name, artist: '', trackIds: [], createdAt: Date.now() });
        this.openAlbumDetail(id);
      }
    });
  }

  openAlbumWorkspace(album, mode) {
    const record = this.albumCollectionForEdit(album);
    openCollectionWorkspace(this, {
      mode,
      title: mode === 'edit' ? '앨범 수록곡 순서 편집' : '이 앨범에 추가',
      trackIds: record.trackIds,
      allowRemove: true,
      artworkContext: { type: 'album', id: album.id },
      saveTracks: async ids => {
        const collection = this.albumCollections.get(album.id);
        if (mode === 'add' || collection || ids.length !== record.trackIds.length) {
          await this.saveAlbumCollection(album.id, { ...(collection || record), trackIds: ids });
        } else {
          const orders = { ...this.getStoredAlbumTrackOrders(), [album.id]: ids };
          localStorage.setItem('auraAlbumTrackOrder', JSON.stringify(orders));
        }
      },
      afterSave: () => {
        if (mode === 'edit') this.state.albumSortMode = 'default';
        this.refreshEditedAlbum(album.id);
      }
    });
  }

  openAlbumCoverEditor(albumId) {
    const album = this.getAlbumById(albumId);
    if (!album) return;
    this.openCollectionCoverEditor({
      title: '앨범 커버 편집',
      renderPreview: preview => this.setCoverElement(preview, album.coverData, 'album'),
      hasCustomCover: Boolean(this.getStoredAlbumCovers()[albumId]),
      sourceKey: `album:${albumId}`,
      onChange: data => {
        const covers = { ...this.getStoredAlbumCovers() };
        if (data) covers[albumId] = data;
        else delete covers[albumId];
        localStorage.setItem('auraAlbumCovers', JSON.stringify(covers));
      },
      afterChange: () => {
        this.renderAll();
        if (this.state.activeView === 'album-detail' && this.state.albumDetailId === albumId) {
          const refreshed = this.getAlbumDetailGroups(albumId);
          this.renderAlbumTracks(albumId, refreshed);
          const artwork = document.getElementById('album-detail-cover');
          this.setCoverElement(artwork, refreshed.find(item => item.id === albumId)?.coverData, 'album');
          if (this._collectionDetail?.artwork === artwork) {
            this.updateCollectionDetailArtworkColor(this._collectionDetail);
          }
        }
        const playing = this.getCurrentTrack();
        if (playing) {
          this.syncNativeQueue();
          this.updatePlayerUI(playing);
          this.updateMediaSession(playing);
        }
      }
    });
  }

  openAlbumDetail(albumId, { rememberBack = true, restore } = {}) {
    const albums = this.getAlbumDetailGroups(albumId);
    const album = albums.find(item => item.id === albumId);
    if (!album) return false;
    if (rememberBack) this.rememberDetailBackView('album-detail', albumId);
    this.state.albumDetailId = albumId;
    this.state.albumSortMode = restore?.sortMode || 'default';
    const albumMoreButton = document.getElementById('btn-album-more');
    if (albumMoreButton) albumMoreButton.onclick = () => this.openAlbumMenu(albumId);
    document.getElementById('album-detail-title').textContent = album.name;
    document.getElementById('album-detail-artist').textContent = album.artist || '알 수 없는 아티스트';
    this.setCoverElement(document.getElementById('album-detail-cover'), album.coverData || '', 'album');
    this.renderAlbumTracks(albumId, albums);
    document.getElementById('btn-play-album').onclick = () => {
      const tracks = this.getVisibleAlbumTracks(albumId);
      const isCurrentAlbum =
        this.state.currentTrackId &&
        this.state.playbackContext?.type === 'album' &&
        String(this.state.playbackContext.id) === String(album.id);
      if (isCurrentAlbum) {
        this.player.togglePlay();
        return;
      }
      if (tracks.length) this.playTrack(tracks[0], tracks, 0, { type: 'album', id: album.id, name: album.name });
    };
    document.getElementById('btn-shuffle-album').onclick = () => {
      const tracks = this.getVisibleAlbumTracks(albumId);
      this.playShuffled(tracks, { type: 'album', id: album.id, name: album.name });
    };
    this.updatePlaylistPlayButton();
    this.switchView('album-detail', { restore });
    if (!restore) document.getElementById('album-related-list').scrollLeft = 0;
    setTimeout(() => this.safeApplyMarquee(), 30);
    return true;
  }

  getVisibleAlbumTracks(albumId) {
    const album = this.getAlbumById(albumId);
    if (!album) return [];
    return this.sortedCollectionTracks(album.tracks, this.state.albumSortMode);
  }

  renderAlbumTracks(albumId, albums = this.getAlbumDetailGroups(albumId)) {
    const album = albums.find(item => item.id === albumId);
    const container = document.getElementById('album-tracks-container');
    if (!container) return;
    const tracks = this.sortedCollectionTracks(album?.tracks || [], this.state.albumSortMode);
    const duration = formatTotalTime(tracks, { includeSeconds: true });
    document.getElementById('album-track-summary').textContent = `곡 ${tracks.length}개 · ${duration}`;
    this.renderAlbumRelease(albumId);
    container.innerHTML = tracks.length ? '' : '<div class="empty-state"><p>수록곡이 없습니다.</p></div>';
    tracks.forEach((track, i) =>
      container.appendChild(
        this.createTrackRow(track, tracks, { type: 'album', id: albumId, name: album?.name || track.album || '' }, null, i)
      )
    );
    if (album) {
      this.setCoverElement(
        document.getElementById('album-artist-avatar'),
        this.getStoredLocalObject('auraArtistCovers')[album.artist],
        'person'
      );
      document.getElementById('album-detail-title').textContent = album.name;
      document.getElementById('album-detail-artist').textContent = album.artist || '알 수 없는 아티스트';
    }
    this.renderRelatedAlbums(album, albums);
    setTimeout(() => this.safeApplyMarquee(), 30);
  }

  renderRelatedAlbums(album, albums) {
    const section = document.getElementById('album-related');
    const list = document.getElementById('album-related-list');
    const artist = album?.artist.toLocaleLowerCase();
    const related = artist ? albums.filter(item => item.id !== album.id && item.artist.toLocaleLowerCase() === artist) : [];
    related.sort((a, b) => b.addedAt - a.addedAt || a.name.localeCompare(b.name, 'ko'));
    section.hidden = !related.length;
    document.getElementById('album-related-title').textContent = related.length ? `${album.artist}의 곡 더 보기` : '';
    const cards = document.createDocumentFragment();
    for (const item of related) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'media-card clickable';
      button.innerHTML = `
        <span class="media-card-art"></span>
        <span class="track-title-viewport home-media-title"><span class="title marquee-content">${escapeHtml(item.name)}</span></span>
        <span class="track-artist-viewport home-media-title"><span class="subtitle marquee-content">${escapeHtml(item.artist)}</span></span>
      `;
      this.setCoverElement(button.querySelector('.media-card-art'), item.coverData, 'album');
      button.addEventListener('click', () => this.openAlbumDetail(item.id));
      cards.appendChild(button);
    }
    list.replaceChildren(cards);
  }

  rowTitleMarkup(title, showWave) {
    const text = `<div class="track-title-viewport">
      <div class="track-title marquee-content">${escapeHtml(title)}</div>
    </div>`;
    if (!showWave) return text;
    return `<div class="track-title-line">
      <span class="track-wave" aria-hidden="true"><i></i><i></i><i></i></span>
      ${text}
    </div>`;
  }

  createCollectionRow({
    title,
    showWave = false,
    contextType,
    contextId,
    coverData = '',
    artworkMarkup = '',
    fallbackIcon = 'music_note',
    artworkClass = '',
    secondaryText = '',
    actionsHtml = '',
    onOpen = null,
    onLongPress = null,
    onSetup = null
  }) {
    const row = document.createElement('div');
    row.className = 'track-row clickable collection-row';
    if (contextType) {
      row.dataset.contextType = contextType;
      row.dataset.contextId = contextId;
      this.updateTrackRowHighlight(row);
    }

    const artworkClasses = ['track-artwork'];
    if (artworkClass) artworkClasses.push(artworkClass);

    row.innerHTML = `
      <div class="${artworkClasses.join(' ')}">
        ${
          artworkMarkup ||
          (coverData ? `<img src="${coverData}" alt="">` : `<span class="material-symbols-rounded">${fallbackIcon}</span>`)
        }
      </div>
      <div class="track-main">
        ${this.rowTitleMarkup(title, showWave)}
        <div class="track-artist-viewport">
          <div class="track-artist marquee-content">${escapeHtml(secondaryText)}</div>
        </div>
      </div>
      <div class="track-actions">
        ${actionsHtml}
      </div>
    `;

    row.onclick = event => {
      if (event.target.closest('.track-actions')) return;
      if (typeof onOpen === 'function') onOpen();
    };

    if (typeof onLongPress === 'function') {
      this.bindLongPress(row, onLongPress);
    }
    if (typeof onSetup === 'function') onSetup(row);
    return row;
  }

  bindLongPress(element, onLongPress) {
    if (!element || typeof onLongPress !== 'function') return;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let pressTimer = 0;
    let suppressNextClick = false;

    const clearPress = () => {
      window.clearTimeout(pressTimer);
      pressTimer = 0;
    };

    element.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      clearPress();
      suppressNextClick = false;
      pointerId = null;
      if (event.target.closest('button, input, textarea, select, a, label')) return;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      pressTimer = window.setTimeout(() => {
        pressTimer = 0;
        suppressNextClick = true;
        element.classList.add('long-pressed');
        onLongPress();
        window.setTimeout(() => element.classList.remove('long-pressed'), 240);
      }, 520);
    });

    element.addEventListener('pointermove', event => {
      if (event.pointerId !== pointerId) return;
      if (Math.hypot(event.clientX - startX, event.clientY - startY) >= TOUCH_DRAG_SLOP) clearPress();
    });

    const finishPress = event => {
      if (event.pointerId !== pointerId) return;
      clearPress();
      pointerId = null;
    };
    element.addEventListener('pointerup', finishPress);
    element.addEventListener('pointercancel', finishPress);
    element.addEventListener('pointerleave', finishPress);
    element.addEventListener('contextmenu', event => {
      if (pressTimer || suppressNextClick) event.preventDefault();
    });
    element.addEventListener(
      'touchend',
      event => {
        if (suppressNextClick && event.cancelable) event.preventDefault();
      },
      { passive: false }
    );
    element.addEventListener(
      'click',
      event => {
        if (!suppressNextClick || event.detail === 0) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressNextClick = false;
      },
      true
    );
  }

  createTrackRow(track, contextList = [], playbackContext = null, artworkLookup = null, contextIndex = 0) {
    const row = document.createElement('div');

    row.className = 'track-row clickable';
    row.dataset.id = track.id;
    const showWave = ['playlist', 'album', 'artist', 'search'].includes(playbackContext?.type);
    if (showWave) {
      row.dataset.contextType = playbackContext.type;
      if (playbackContext.id != null) row.dataset.contextId = playbackContext.id;
    }
    this.updateTrackRowHighlight(row);

    let artworkHtml = '';
    if (playbackContext?.type !== 'album') {
      const artwork = this.getTrackArtworkData(track, artworkLookup);
      artworkHtml = `<div class="track-artwork">
        ${artwork ? `<img src="${artwork}" alt="">` : '<span class="material-symbols-rounded">music_note</span>'}
      </div>`;
    }

    row.innerHTML = `

      ${artworkHtml}

      <div class="track-main">
        ${this.rowTitleMarkup(track.title, showWave)}

        <div
          class="track-artist-viewport">

          <div
            class="track-artist marquee-content">

            ${escapeHtml(track.artist)}

          </div>

        </div>

      </div>

      <div class="track-actions">

        <button
          class="more-button clickable"
          aria-label="더보기"
          data-id="${track.id}">

          <svg class="header-icon" aria-hidden="true"><use href="#icon-more"/></svg>

        </button>

      </div>
    `;

    if (playbackContext?.type === 'playlist') {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'playlist-track-check';
      checkbox.setAttribute('aria-label', track.title + ' 선택');
      row.prepend(checkbox);
    }
    const playRowTrack = event => {
      event.stopPropagation();
      const context = playbackContext || { type: 'library', name: track.title };
      const list = context.type === 'library' || !contextList.length ? [track] : contextList;
      const index = list[contextIndex]?.id === track.id ? contextIndex : Math.max(0, list.findIndex(t => t.id === track.id));
      this.playTrack(track, list, index, context);
    };
    row.querySelectorAll('.track-main, .track-artwork').forEach(element => {
      element.onclick = playRowTrack;
    });

    const openTrackMenu = () => this.openTrackContextMenu(track, playbackContext);
    row.querySelector('.more-button').onclick = event => {
      event.stopPropagation();
      openTrackMenu();
    };

    this.bindLongPress(row, openTrackMenu);

    return row;
  }

  bindDetailSearch(inputId, clearButtonId, onSearch) {
    const input = document.getElementById(inputId);
    const clearButton = document.getElementById(clearButtonId);
    if (!input) return;

    input.addEventListener('input', () => {
      if (clearButton) clearButton.classList.toggle('hidden', !input.value);
      onSearch(input.value);
    });

    clearButton?.addEventListener('click', () => {
      input.value = '';
      clearButton.classList.add('hidden');
      onSearch('');
      input.focus();
    });
  }

  renderSortOptions(container, options, currentSort, onSelect) {
    if (!container) return;
    container.innerHTML = '';
    Object.entries(options).forEach(([value, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(currentSort === value));
      button.className = `sort-item clickable ${currentSort === value ? 'active' : ''}`;
      button.innerHTML = `<span>${label}</span><svg class="action-glyph check-icon" aria-hidden="true"><use href="#icon-tick"/></svg>`;
      button.addEventListener('click', () => onSelect(value));
      container.appendChild(button);
    });
  }

  sortedCollectionTracks(tracks, mode) {
    const ordered = [...tracks];
    if (mode === 'addedAt_desc') return ordered.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const keys = {
      title_asc: track => track.title,
      artist_asc: track => this.artistDisplayName(track.artist),
      album_asc: track => this.trackAlbumName(track)
    };
    const key = keys[mode];
    if (!key) return ordered;
    const collator = new Intl.Collator('ko', { sensitivity: 'base', numeric: true });
    const values = new Map(ordered.map(track => [track, key(track) || '']));
    return ordered.sort((a, b) => collator.compare(values.get(a), values.get(b)));
  }

  openSortSheet(type) {
    if (type === 'library') {
      this.renderSortOptions(document.getElementById('sort-menu-items'), this.sortOptions, this.state.activeSort, async value => {
        this.state.activeSort = this.state.librarySortMode = value;
        await this.storage.saveStateKey('activeSort', value);
        document.getElementById('sort-sheet-overlay').classList.remove('active');
        this.renderLibrary(document.getElementById('library-search-input').value);
      });
      document.getElementById('sort-sheet-overlay').classList.add('active');
      return;
    }
    const key = type + 'SortMode';
    const container = document.getElementById('pl-sort-menu-items');
    const overlay = document.getElementById('pl-sort-sheet-overlay');
    this.renderSortOptions(container, this.collectionSortOptions, this.state[key], value => {
      this.state[key] = value;
      this.closeSheet(overlay.id);
      if (type === 'album') this.renderAlbumTracks(this.state.albumDetailId);
      else if (type === 'artist') this.renderArtistTracks(this.state.artistDetailId);
      else
        this.renderPlaylistTracks(
          this.getPlaylist(this.state.activePlaylistId),
          document.getElementById('playlist-search-input').value
        );
    });
    container.scrollTop = 0;
    overlay.classList.add('active');
  }

  openTrackContextMenu(track, sourceContext = null) {
    track = this.getTrackById(track?.id) || track;

    document.getElementById('sheet-title').textContent = track.title;

    document.getElementById('sheet-artist').textContent = track.artist;

    const container = document.getElementById('sheet-menu-items');

    container.innerHTML = '';

    this.setCoverElement(
      document.getElementById('sheet-art'),
      this.getTrackArtworkData(track, null, sourceContext),
      'music_note'
    );

    const menuItems = [
      { icon: 'edit', label: '이름 및 세부정보', action: () => this.openTrackEditor(track, sourceContext) },
      { icon: 'image', label: '커버 이미지 변경', action: () => this.openTrackCoverEditor(track, sourceContext) },
      { icon: 'playlist_add', label: '플레이리스트에 추가', action: () => openPlaylistPicker(this, [track.id]) }
    ];
    if (sourceContext?.type === 'playlist' && this.state.activeView === 'playlist-detail') {
      const playlist = this.getPlaylist(sourceContext.id);
      if (playlist)
        menuItems.push({
          icon: 'playlist_remove',
          label: '이 플레이리스트에서 삭제하기',
          action: () => this.removeFromPlaylist(playlist, id => id === track.id)
        });
    }
    menuItems.push({
      icon: 'queue',
      label: '재생목록에 추가하기',
      action: () => this.appendToQueue([track])
    });
    if (sourceContext?.type !== 'album')
      menuItems.push({
        icon: 'album',
        label: '앨범으로 가기',
        action: () => {
          const album = this.getAlbumForTrack(track);
          if (album) this.openAlbumDetail(album.id);
          else alert('이 곡에 연결된 앨범 정보가 없습니다.');
        }
      });
    if (sourceContext?.type !== 'artist')
      menuItems.push({
        icon: 'person',
        label: '아티스트로 이동하기',
        action: () => this.openArtistDetail(track.artist)
      });
    menuItems.push({
      icon: 'delete',
      label: '기기에서 삭제하기',
      action: () => this.confirmTrackDeletion(track.id),
      color: 'var(--danger-color)'
    });

    menuItems.forEach(item => {
      const element = document.createElement('div');

      element.className = 'sheet-menu-item clickable';

      const glyph = {
        edit: 'edit',
        image: 'cover',
        playlist_add: 'add-circle',
        playlist_remove: 'minus',
        queue: 'enqueue',
        album: 'disc',
        person: 'artist',
        delete: 'delete'
      }[item.icon];
      const icon = glyph
        ? `<svg class="action-glyph" aria-hidden="true"><use href="#icon-${glyph}"/></svg>`
        : `<span class="material-symbols-rounded" aria-hidden="true">${item.icon}</span>`;
      element.innerHTML = `${icon}<span>${item.label}</span>`;
      if (item.color) element.classList.add('destructive-menu-item');

      element.onclick = async () => {
        document.getElementById('bottom-sheet-overlay').classList.remove('active');
        this.sendNativeMessage('overlay', { open: false, type: 'bottom-sheet' });

        await item.action();
      };

      container.appendChild(element);
    });

    document.getElementById('bottom-sheet-overlay').classList.add('active');
    this.sendNativeMessage('overlay', { open: true, type: 'bottom-sheet' });

    setTimeout(() => this.safeApplyMarquee(), 50);
  }

  openPlaylistDetail(playlist, { rememberBack = true, restore } = {}) {
    if (this.playlistSelection && this.state.activePlaylistId !== playlist.id) this.setPlaylistSelecting(false);
    if (rememberBack) this.rememberDetailBackView('playlist-detail', playlist.id);
    this.state.activePlaylistId = playlist.id;

    this.state.playlistSortMode = restore?.sortMode || 'default';

    document.getElementById('playlist-search-input').value = restore?.playlistSearch || '';
    document.getElementById('btn-clear-playlist-search')?.classList.add('hidden');

    document.getElementById('pl-detail-title').textContent = playlist.name;

    document.getElementById('pl-detail-desc').textContent = playlist.description || '';

    document.getElementById('pl-detail-cover').innerHTML = this.playlistCoverMarkup(playlist);

    this.renderPlaylistTracks(playlist, restore?.playlistSearch || '');

    this.switchView('playlist-detail', { restore });

    document.getElementById('btn-play-playlist').onclick = () => {
      const tracks = this.sortedCollectionTracks(this.getTracksForPlaylist(playlist), this.state.playlistSortMode);

      if (tracks.length) {
        const isCurrentPlaylist =
          this.state.currentTrackId &&
          this.state.playbackContext?.type === 'playlist' &&
          String(this.state.playbackContext.id) === String(playlist.id);

        if (isCurrentPlaylist) {
          this.player.togglePlay();
          return;
        }

        this.playTrack(tracks[0], tracks, 0, { ...playlist, type: 'playlist' });
      }
    };

    this.updatePlaylistPlayButton();

    document.getElementById('btn-shuffle-playlist').onclick = () => {
      const tracks = this.getTracksForPlaylist(playlist);

      this.playShuffled(tracks, { ...playlist, type: 'playlist' });
    };
  }

  tracksByIds(ids) {
    return ids.map(id => this.getTrackById(id)).filter(Boolean);
  }

  getTracksForPlaylist(playlist) {
    return this.tracksByIds(playlist.trackIds);
  }

  async savePlaylistTracks(playlist, trackIds) {
    await this.storage.savePlaylist({ ...playlist, trackIds });
    playlist.trackIds = trackIds;
    this.updateTrackSaveButtons();
  }

  async removeFromPlaylist(playlist, matches) {
    await this.savePlaylistTracks(
      playlist,
      playlist.trackIds.filter((id, index) => !matches(id, index))
    );
    if (this.state.activePlaylistId === playlist.id) this.refreshPlaylistTracks(playlist);
  }

  refreshPlaylistTracks(playlist) {
    this.renderPlaylistTracks(playlist, document.getElementById('playlist-search-input').value);
    this.refreshPlaylistCover(playlist);
  }

  updatePlaylistActionBar() {
    const bar = document.getElementById('playlist-selection-actions');
    bar.inert = !this.playlistSelection?.size;
    bar.classList.toggle('visible', !bar.inert);
  }

  setPlaylistSelecting(active) {
    this.playlistSelection = active ? new Set() : null;
    this.selectionTrackIds = active ? this.getPlaylist(this.state.activePlaylistId).trackIds : null;
    const list = document.getElementById('playlist-tracks-container');
    list.classList.toggle('selecting', active);
    list.querySelectorAll('.playlist-track-check:checked').forEach(box => {
      box.checked = false;
    });
    document.getElementById('btn-pl-select').setAttribute('aria-pressed', String(active));
    this.updatePlaylistActionBar();
  }

  bindPlaylistSelection() {
    const toggle = document.getElementById('btn-pl-select');
    toggle.onclick = () => this.setPlaylistSelecting(!this.playlistSelection);
    const list = document.getElementById('playlist-tracks-container');
    list.addEventListener(
      'click',
      event => {
        const row = event.target.closest('.track-row');
        if (!this.playlistSelection || !row || event.target.closest('.more-button')) return;
        event.stopPropagation();
        const box = row.querySelector('.playlist-track-check');
        if (event.target !== box) box.checked = !box.checked;
        const index = Number(row.dataset.playlistIndex);
        if (box.checked) this.playlistSelection.add(index);
        else this.playlistSelection.delete(index);
        this.updatePlaylistActionBar();
      },
      true
    );
    const bar = document.getElementById('playlist-selection-actions');
    bar.addEventListener('click', async event => {
      const action = event.target.closest('button')?.dataset.action;
      if (!action || !this.playlistSelection) return;
      const playlist = this.getPlaylist(this.state.activePlaylistId);
      const selected = this.playlistSelection;
      const ids = playlist.trackIds.filter((_, index) => selected.has(index));
      this.setPlaylistSelecting(false);
      if (action === 'close') return toggle.focus({ preventScroll: true });
      if (action === 'playlist') return openPlaylistPicker(this, ids);
      if (action === 'queue') {
        const tracks = this.tracksByIds(ids);
        await this.appendToQueue(tracks);
      } else if (action === 'remove') {
        await this.removeFromPlaylist(playlist, (_, index) => selected.has(index));
      }
    });
  }

  renderPlaylistTracks(playlist, query = '') {
    if (!playlist) return;
    if (this.playlistSelection && this.selectionTrackIds !== playlist.trackIds) {
      this.setPlaylistSelecting(false);
    }

    const sortMode = this.state.playlistSortMode;
    const sortLabel = this.collectionSortOptions[sortMode] || '맞춤형 순서';
    document.getElementById('btn-open-pl-sort')?.setAttribute('aria-label', `정렬 (현재: ${sortLabel})`);

    let tracks = this.getTracksForPlaylist(playlist);

    if (query) {
      const q = query.toLowerCase();

      tracks = tracks.filter(t => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q));
    }

    tracks = this.sortedCollectionTracks(tracks, sortMode);

    document.getElementById('pl-detail-sub').textContent = `${tracks.length}곡 • ${formatTotalTime(tracks)}`;

    const container = document.getElementById('playlist-tracks-container');

    const artworkLookup = this.buildArtworkLookup();

    container.innerHTML = tracks.length
      ? ''
      : `
          <div class="empty-state">
            <p>음악이 없습니다.</p>
          </div>
        `;

    const positions = new Map();
    for (let index = playlist.trackIds.length - 1; index >= 0; index--) {
      const id = playlist.trackIds[index];
      if (!positions.has(id)) positions.set(id, []);
      positions.get(id).push(index);
    }
    tracks.forEach((track, contextIndex) => {
      const row = this.createTrackRow(track, tracks, { ...playlist, type: 'playlist' }, artworkLookup, contextIndex);
      const index = positions.get(track.id).pop();
      row.dataset.playlistIndex = index;
      row.querySelector('.playlist-track-check').checked = this.playlistSelection?.has(index) || false;
      container.appendChild(row);
    });

    setTimeout(() => this.safeApplyMarquee(), 50);
  }

  openCreatePlaylistModal({ suggestion, drafts = [], onCreate } = {}) {
    openNameDialog(this, {
      type: '플레이리스트',
      names: [...this.state.playlists, ...drafts].map(item => item.name),
      suggestion,
      save: async name => {
        const playlist = { id: 'pl_' + Date.now(), name, description: '', trackIds: [], createdAt: Date.now(), coverData: '' };
        if (onCreate) return onCreate(playlist);
        await this.storage.savePlaylist(playlist);
        this.state.playlists.push(playlist);
        this.renderAll();
        this.updateSettingsUI();
      }
    });
  }

  openPlaylistMenu() {
    const playlist = this.getPlaylist(this.state.activePlaylistId);
    if (!playlist) return;
    document.getElementById('pl-sheet-title').textContent = playlist.name;
    document.getElementById('pl-sheet-art').innerHTML = this.playlistCoverMarkup(playlist);
    this.browse.pinAction('playlist', playlist.id, document.getElementById('btn-pl-queue'));
    const actions = {
      'btn-pl-queue': () => this.appendToQueue(this.getTracksForPlaylist(playlist)),
      'btn-pl-add-music': () => this.openPlaylistWorkspace(playlist, 'add'),
      'btn-pl-edit-order': () => this.openPlaylistWorkspace(playlist, 'edit'),
      'btn-pl-edit-name': () => this.openPlaylistDetailsEditor(playlist),
      'btn-pl-cover': () => this.openPlaylistCoverEditor(playlist),
      'btn-pl-delete': () => this.confirmPlaylistDeletion(playlist)
    };
    for (const [id, action] of Object.entries(actions)) {
      document.getElementById(id).onclick = () => {
        this.closeSheet('playlist-sheet-overlay');
        action();
      };
    }
    document.getElementById('playlist-sheet-overlay').classList.add('active');
    this.safeApplyMarquee();
  }

  openPlaylistWorkspace(playlist, mode) {
    openCollectionWorkspace(this, {
      mode,
      title: mode === 'edit' ? '플레이리스트 편집' : '이 플레이리스트에 추가',
      trackIds: playlist.trackIds,
      allowRemove: true,
      saveTracks: ids => this.savePlaylistTracks(playlist, ids),
      afterSave: () => {
        if (mode === 'edit') this.state.playlistSortMode = 'default';
        if (this.state.activeView === 'playlist-detail' && this.state.activePlaylistId === playlist.id) {
          this.refreshPlaylistTracks(playlist);
        } else this.renderAll();
      }
    });
  }

  openPlaylistDetailsEditor(playlist) {
    openCollectionDetails(this, {
      name: playlist.name,
      description: playlist.description,
      drawCover: art => {
        art.innerHTML = this.playlistCoverMarkup(playlist);
      },
      editCover: () => this.openPlaylistCoverEditor(playlist),
      deleteLabel: '플레이리스트 삭제하기',
      remove: () => this.confirmPlaylistDeletion(playlist),
      save: async ({ name, description }) => {
        if (this.state.playlists.some(p => p.id !== playlist.id && p.name.trim().toLowerCase() === name.toLowerCase())) {
          throw new Error('이미 같은 이름의 플레이리스트가 있습니다.');
        }
        await this.storage.savePlaylist({ ...playlist, name, description });
        Object.assign(playlist, { name, description });
        if (this.state.playbackContext?.id === playlist.id) {
          this.state.playbackContext.name = name;
          this.updatePlayerUI(this.getCurrentTrack());
        }
        if (this.state.activeView === 'playlist-detail' && this.state.activePlaylistId === playlist.id) {
          this.openPlaylistDetail(playlist, { rememberBack: false, restore: this.captureViewPosition() });
        } else this.renderAll();
      }
    });
  }

  confirmPlaylistDeletion(playlist) {
    this.confirmDeletion('플레이리스트', `${playlist.name}을(를) 삭제하시겠어요?`, async () => {
      await this.storage.deletePlaylist(playlist.id);
      this.state.playlists = this.state.playlists.filter(item => item.id !== playlist.id);
      this.updateTrackSaveButtons();
      this.switchView('library');
      this.updateSettingsUI();
    });
  }

  confirmDeletion(type, message, run) {
    this.showActionConfirmation({
      title: `${type} 삭제하기`,
      message,
      accept: '삭제',
      pending: '삭제 중…',
      failure: `${type} 삭제에 실패했습니다. 다시 시도해 주세요.`,
      run
    });
  }

  getArtistTracksOrdered(artistName) {
    const all = this.state.tracks.filter(track => track.artist === artistName);
    const orders = this.getStoredLocalObject('auraArtistTrackOrder');
    const saved = Array.isArray(orders[artistName]) ? orders[artistName] : [];
    const byId = new Map(all.map(track => [track.id, track]));
    const ordered = saved.map(id => byId.get(id)).filter(Boolean);
    const used = new Set(ordered.map(track => track.id));
    all.forEach(track => {
      if (!used.has(track.id)) ordered.push(track);
    });
    return ordered;
  }

  openArtistDetail(artistName, { rememberBack = true, restore } = {}) {
    if (rememberBack) this.rememberDetailBackView('artist-detail', artistName);
    this.state.artistDetailId = artistName;
    document.getElementById('artist-detail-title').textContent = this.artistDisplayName(artistName);
    const description = document.getElementById('artist-detail-description');
    description.textContent = this.artistDetails.get(artistName)?.description || '';
    description.hidden = !description.textContent;

    this.state.artistSortMode = restore?.sortMode || 'default';

    this.renderArtistTracks(artistName);

    const artistCovers = this.getStoredLocalObject('auraArtistCovers');
    this.setCoverElement(document.getElementById('artist-detail-image'), artistCovers[artistName] || '', 'person');

    this.switchView('artist-detail', { restore });

    document.getElementById('btn-play-artist').onclick = () => {
      const currentTracks = this.getVisibleArtistTracks(artistName);
      const isCurrentArtist =
        this.state.currentTrackId &&
        this.state.playbackContext?.type === 'artist' &&
        String(this.state.playbackContext.id) === `artist:${artistName}`;
      if (isCurrentArtist) {
        this.player.togglePlay();
        return;
      }
      if (currentTracks.length)
        this.playTrack(currentTracks[0], currentTracks, 0, { type: 'artist', id: `artist:${artistName}`, name: artistName });
    };
    document.getElementById('btn-shuffle-artist').onclick = () => {
      const currentTracks = this.getVisibleArtistTracks(artistName);
      this.playShuffled(currentTracks, { type: 'artist', id: `artist:${artistName}`, name: artistName });
    };
    document.getElementById('btn-artist-more').onclick = () => this.openArtistMenu(artistName);
    this.updatePlaylistPlayButton();
    setTimeout(() => this.safeApplyMarquee(), 30);
  }

  getVisibleArtistTracks(artistName) {
    return this.sortedCollectionTracks(this.getArtistTracksOrdered(artistName), this.state.artistSortMode);
  }

  renderArtistTracks(artistName) {
    const tracks = this.getVisibleArtistTracks(artistName);
    const container = document.getElementById('artist-tracks-container');
    const artworkLookup = this.buildArtworkLookup();
    document.getElementById('artist-detail-sub').textContent = `${tracks.length}곡 • ${formatTotalTime(tracks)}`;
    container.innerHTML = tracks.length ? '' : '<div class="empty-state"><p>검색 결과가 없습니다.</p></div>';
    tracks.forEach((track, i) =>
      container.appendChild(
        this.createTrackRow(track, tracks, { type: 'artist', id: `artist:${artistName}`, name: artistName }, artworkLookup, i)
      )
    );
    setTimeout(() => this.safeApplyMarquee(), 30);
  }

  artistDisplayName(key) {
    return this.artistDetails?.get(key)?.name || key;
  }

  openArtistDetailsEditor(key) {
    openCollectionDetails(this, {
      name: this.artistDisplayName(key),
      description: this.artistDetails.get(key)?.description,
      drawCover: art => this.setCoverElement(art, this.getStoredLocalObject('auraArtistCovers')[key], 'person'),
      editCover: () => this.openArtistCoverEditor(key),
      save: async data => {
        await this.storage.saveStateKey('artistDetails:' + key, data);
        this.artistDetails.set(key, data);
        this.renderAll();
        if (this.state.activeView === 'artist-detail' && this.state.artistDetailId === key) {
          this.openArtistDetail(key, { rememberBack: false, restore: this.captureViewPosition() });
        }
        const track = this.getCurrentTrack();
        if (track) this.updatePlayerUI(track);
      }
    });
  }

  openArtistMenu(artistName) {
    const overlay = document.getElementById('artist-sheet-overlay');
    if (!overlay) return;

    document.getElementById('artist-sheet-title').textContent = this.artistDisplayName(artistName);
    const artistCovers = this.getStoredLocalObject('auraArtistCovers');
    this.setCoverElement(document.getElementById('artist-sheet-art'), artistCovers[artistName] || '', 'person');

    const list = overlay.querySelector('.sheet-menu-list');
    list.innerHTML = `
      <div class="sheet-menu-item clickable" id="btn-artist-playlist-edit">
        <svg class="action-glyph" aria-hidden="true"><use href="#icon-reorder"/></svg><span>아티스트 순서 편집</span>
      </div>
      <button class="sheet-menu-item clickable" id="btn-artist-details"><svg class="action-glyph" aria-hidden="true"><use href="#icon-edit"/></svg><span>이름 및 세부 정보</span></button>
      <div class="sheet-menu-item clickable" id="btn-artist-cover-edit">
        <svg class="action-glyph" aria-hidden="true"><use href="#icon-cover"/></svg><span>커버 이미지 변경</span>
      </div>
    `;
    this.browse.membershipAction('artist', artistName, list.firstElementChild);
    document.getElementById('btn-artist-playlist-edit').onclick = () => {
      overlay.classList.remove('active');
      this.openArtistTrackEditor(artistName);
    };
    document.getElementById('btn-artist-details').onclick = () => {
      this.closeSheet('artist-sheet-overlay');
      this.openArtistDetailsEditor(artistName);
    };
    document.getElementById('btn-artist-cover-edit').onclick = () => {
      overlay.classList.remove('active');
      this.openArtistCoverEditor(artistName);
    };
    const sort = document.createElement('button');
    sort.type = 'button';
    sort.className = 'sheet-menu-item clickable';
    sort.innerHTML =
      '<svg class="action-glyph" aria-hidden="true"><use href="#icon-sort"/></svg><span>아티스트 순서 정렬 기준</span>';
    sort.onclick = () => {
      overlay.classList.remove('active');
      if (this.state.activeView !== 'artist-detail' || this.state.artistDetailId !== artistName)
        this.openArtistDetail(artistName);
      this.openSortSheet('artist');
    };
    list.appendChild(sort);

    overlay.classList.add('active');
    this.sendNativeMessage('overlay', { open: true, type: 'artist-sheet' });
    setTimeout(() => this.safeApplyMarquee(), 30);
  }

  openArtistTrackEditor(artistName) {
    const tracks = this.getArtistTracksOrdered(artistName);
    openCollectionWorkspace(this, {
      mode: 'edit',
      title: '아티스트 곡 순서 편집',
      trackIds: tracks.map(track => track.id),
      saveTracks: ids => {
        const orders = { ...this.getStoredLocalObject('auraArtistTrackOrder'), [artistName]: ids };
        localStorage.setItem('auraArtistTrackOrder', JSON.stringify(orders));
      },
      afterSave: () => {
        if (this.state.activeView === 'artist-detail' && this.state.artistDetailId === artistName) {
          this.state.artistSortMode = 'default';
          this.renderArtistTracks(artistName);
        }
        this.renderLibrary(document.getElementById('library-search-input')?.value || '');
      }
    });
  }

  openArtistCoverEditor(artistName) {
    const customCover = this.getStoredLocalObject('auraArtistCovers')[artistName];
    this.openCollectionCoverEditor({
      title: '아티스트 커버 편집',
      renderPreview: preview => this.setCoverElement(preview, customCover, 'person'),
      hasCustomCover: Boolean(customCover),
      sourceKey: `artist:${artistName}`,
      largeArtwork: true,
      onChange: data => {
        const covers = { ...this.getStoredLocalObject('auraArtistCovers'), [artistName]: data };
        if (!data) delete covers[artistName];
        localStorage.setItem('auraArtistCovers', JSON.stringify(covers));
      },
      afterChange: () => {
        if (this.state.activeView === 'artist-detail' && this.state.artistDetailId === artistName) {
          this.openArtistDetail(artistName, { rememberBack: false, restore: this.captureViewPosition() });
        } else this.renderAll();
      }
    });
  }

  async toggleRepeat() {
    const modes = ['off', 'all', 'one'];

    this.state.repeatMode = modes[(modes.indexOf(this.state.repeatMode) + 1) % modes.length];

    await this.storage.saveStateKey('repeatMode', this.state.repeatMode);

    this.sendNativeMessage('repeat', { mode: this.state.repeatMode });

    this.updatePlaybackModes();
  }

  async toggleShuffle() {
    const enabled = !this.state.isShuffle;
    const queue = this.state.queue;
    const split = this.state.queueIndex + 1;
    if (enabled) {
      this.shuffleSource = queue.map(track => track.id);
      const positions = queue.map((_, i) => i);
      const tail = positions.slice(split);
      this.shuffleTracks(tail);
      this.shufflePositions = positions.slice(0, split).concat(tail);
      this.state.queue = this.shufflePositions.map(i => queue[i]);
    } else {
      // Preserve playback history and the current occurrence. Restore only the remaining slots.
      const upcoming = [];
      const positions = this.shufflePositions ?? restoreShuffleOrder(queue, this.shuffleSource).shufflePositions;
      for (let i = split; i < queue.length; i++) upcoming[positions[i]] = queue[i];
      this.state.queue = queue.slice(0, split).concat(upcoming.filter(Boolean));
      this.shuffleSource = null;
      this.shufflePositions = null;
    }
    this.state.isShuffle = enabled;
    this.syncNativeQueue();
    this.updatePlaybackModes();
    this.refreshQueueIfOpen();
    await this.storage.saveStateEntries(this.queueStateEntries());
  }

  shuffleTracks(tracks) {
    for (let i = tracks.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
    }
  }

  playShuffled(tracks, context) {
    if (!tracks.length) return;
    const index = Math.floor(Math.random() * tracks.length);
    return this.playTrack(tracks[index], tracks, index, context, true);
  }

  updatePlaybackModes() {
    const { repeatMode, isShuffle } = this.state;
    const label = { off: '반복 꺼짐', all: '전체 반복', one: '한 곡 반복하기' }[repeatMode];
    for (const id of ['btn-repeat', 'queue-repeat']) {
      const button = document.getElementById(id);
      button.classList.toggle('active', repeatMode !== 'off');
      button.dataset.repeatMode = repeatMode;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.querySelector('use').setAttribute('href', repeatMode === 'one' ? '#icon-repeat-one' : '#icon-repeat');
    }
    document.querySelector('#queue-repeat span').textContent = repeatMode === 'one' ? label : '반복';
    for (const id of ['btn-shuffle', 'queue-shuffle']) {
      const button = document.getElementById(id);
      button.classList.toggle('active', isShuffle);
      button.setAttribute('aria-pressed', String(isShuffle));
    }
  }

  updateSettingsUI() {
    document.getElementById('setting-storage-info').textContent =
      `음악 ${this.state.tracks.length}곡, 플레이리스트 ${this.state.playlists.length}개`;
  }

  resetAppData() {
    this.showActionConfirmation({
      title: '데이터 초기화하기',
      message:
        'AuraSound에 저장된 음악, 플레이리스트, 커버, 재생 기록과 설정을 모두 삭제하시겠어요? 삭제한 데이터는 복구할 수 없습니다.',
      accept: '초기화',
      pending: '초기화 중…',
      failure: '초기화 중 오류가 발생했습니다. 다시 시도해 주세요.',
      run: async () => {
        this.player.reset();

        await this.storage.clearAll();
        NativeMusicStorage.clearFiles();
        localStorage.clear();
        localStorage.setItem('theme', 'dark');

        this.sendNativeMessage('resetPlayback');
        window.location.reload();
      }
    });
  }

  showActionConfirmation({ title, message, accept, pending, failure, run }) {
    const dialog = document.getElementById('action-confirmation');
    if (dialog.open) return;
    const cancel = dialog.querySelector('[data-confirm=cancel]');
    const confirm = dialog.querySelector('[data-confirm=accept]');
    const error = dialog.querySelector('[role=alert]');
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('#confirmation-message').textContent = message;
    error.textContent = '';
    confirm.textContent = accept;
    cancel.disabled = confirm.disabled = false;

    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    let pendingAction = false;
    const dismiss = async () => {
      if (pendingAction || dialog.classList.contains('leaving')) return;
      dialog.classList.add('leaving');
      await Promise.allSettled(dialog.getAnimations({ subtree: true }).map(animation => animation.finished));
      lifetime.abort();
      dialog.close();
      dialog.classList.remove('leaving');
      this.dismissConfirmation = null;
    };
    this.dismissConfirmation = dismiss;
    dialog.addEventListener(
      'cancel',
      event => {
        event.preventDefault();
        dismiss();
      },
      options
    );
    dialog.addEventListener(
      'click',
      event => {
        if (event.target === dialog || event.target === cancel) dismiss();
      },
      options
    );
    confirm.addEventListener(
      'click',
      async () => {
        if (pendingAction || dialog.classList.contains('leaving')) return;
        pendingAction = cancel.disabled = confirm.disabled = true;
        confirm.textContent = pending;
        error.textContent = '';
        try {
          await run();
        } catch (cause) {
          console.error(title, cause);
          error.textContent = failure;
          confirm.textContent = '다시 시도';
          cancel.disabled = confirm.disabled = false;
          return;
        } finally {
          pendingAction = false;
        }
        dismiss();
      },
      options
    );
    dialog.showModal();
    dialog.scrollTop = 0;
  }

  closeMusicImport() {
    if (this.musicImportInProgress) return;
    document.getElementById('btn-modal-confirm').onclick = null;
    document.getElementById('modal-body').replaceChildren();
    document.getElementById('modal-overlay').classList.remove('active');
    this.sendNativeMessage('overlay', { open: false, type: 'modal' });
  }

  showMusicImport(bodyHTML, saveSelection) {
    document.getElementById('modal-body').innerHTML = bodyHTML;
    const confirm = document.getElementById('btn-modal-confirm');
    confirm.textContent = '확인';
    confirm.disabled = false;
    confirm.onclick = saveSelection;
    document.getElementById('modal-overlay').classList.add('active');
    this.sendNativeMessage('overlay', { open: true, type: 'modal' });
  }

  closeSheet(id) {
    document.getElementById(id).classList.remove('active');
  }

  refreshQueueIfOpen() {
    const overlay = document.getElementById('queue-sheet-overlay');
    if (overlay?.classList.contains('active')) {
      this.renderQueueSheet();
    }
  }

  renderQueueSheet() {
    this.queueSheet?.render();
  }

  updateTrackSaveButtons(trackId = this.state.currentTrackId) {
    const saved = trackId != null && this.state.playlists.some(playlist => playlist.trackIds.includes(trackId));
    for (const button of document.querySelectorAll('.save-track')) {
      button.setAttribute('aria-pressed', String(saved));
      button.setAttribute('aria-label', saved ? '플레이리스트 저장 위치 변경' : '플레이리스트에 추가');
      button.querySelector('use').setAttribute('href', saved ? '#icon-saved' : '#icon-add-circle');
    }
  }

  updatePlayerUI(track) {
    if (!track) return;
    this.updateTrackSaveButtons(track.id);

    document.getElementById('mini-player').classList.remove('hidden');

    document.getElementById('mini-title').textContent = track.title;

    document.getElementById('mini-artist').textContent = track.artist;
    document.getElementById('mini-inline-artist').textContent = track.artist;
    this.outputs?.track(track);

    document.getElementById('full-title').textContent = track.title;

    document.getElementById('full-artist').textContent = track.artist;

    const duration = Number(track.duration) || this.player.duration || 0;
    const position = Math.max(0, this.state.currentPlaybackPosition || this.player.currentTime || 0);
    const progress = duration > 0 ? Math.max(0, Math.min(100, (position / duration) * 100)) : 0;
    const seekBar = document.getElementById('full-seek-bar');
    if (seekBar) {
      seekBar.value = progress;
      seekBar.style.setProperty('--seek-progress', `${progress}%`);
    }
    document.getElementById('time-current').textContent = formatTime(position);
    document.getElementById('time-duration').textContent = formatTime(duration);
    const miniProgress = String(progress / 100);
    document.getElementById('mini-progress-fill')?.style.setProperty('--mini-progress', miniProgress);

    const artwork = this.getTrackArtworkData(track, null, this.state.playbackContext);
    this.setCoverElement(document.querySelector('.mini-album-art'), artwork, 'music_note');

    this.updateMiniPlayerColor(artwork);

    this.setCoverElement(document.querySelector('.full-album-art'), artwork, 'music_note');

    const card = document.getElementById('full-artist-card');
    card.hidden = !track.artist;
    if (track.artist) {
      card.querySelector('.artist-card-name').textContent = this.artistDisplayName(track.artist);
      this.setCoverElement(
        card.querySelector('.artist-card-art'),
        this.getStoredLocalObject('auraArtistCovers')[track.artist] || artwork,
        'person'
      );
    }

    const headingEl = document.getElementById('full-player-heading');
    if (headingEl) {
      const context = this.state.playbackContext || { type: 'library', name: track.title };
      const labels = {
        playlist: '플레이리스트에서 재생',
        artist: '아티스트에서 재생',
        album: '앨범에서 재생',
        search: '검색에서 재생',
        library: '보관함에서 재생'
      };
      const contextName =
        context.type === 'artist'
          ? this.artistDisplayName(String(context.id || '').replace(/^artist:/, '') || context.name)
          : context.type === 'library' || context.type === 'search'
            ? track.title
            : context.name || track.title;
      headingEl.innerHTML = `${labels[context.type] || labels.library}<br><span>${escapeHtml(contextName)}</span>`;
    }

    this.updatePlaybackModes();
    this.updateActiveTrackHighlights();
    this.updatePlaylistPlayButton();

    setTimeout(() => this.safeApplyMarquee(), 50);
  }

  updateMediaPosition(position, duration) {
    if (window.AuraSoundNative || !navigator.mediaSession?.setPositionState || !Number.isFinite(duration) || duration <= 0)
      return;
    try {
      navigator.mediaSession.setPositionState({ duration, position: Math.max(0, Math.min(position, duration)) });
    } catch (_) {}
  }

  updateMediaSession(track) {
    if (window.AuraSoundNative || !navigator.mediaSession) return;
    const session = navigator.mediaSession;
    const player = this.player;
    if (!this.mediaHandlersBound) {
      const actions = {
        play: () => player.play().catch(() => {}),
        pause: () => player.pause(),
        previoustrack: () => this.playPrev(),
        nexttrack: () => this.playNext(true),
        seekbackward: details => player.seekTo(player.getCurrentTime() - (details.seekOffset || 10)),
        seekforward: details => player.seekTo(player.getCurrentTime() + (details.seekOffset || 10)),
        seekto: details => player.seekTo(details.seekTime),
        stop: () => {
          player.pause();
          player.seekTo(0);
        }
      };
      for (const [action, handler] of Object.entries(actions)) {
        try {
          session.setActionHandler(action, handler);
        } catch (_) {}
      }
      this.mediaHandlersBound = true;
    }
    try {
      const artwork = this.getTrackArtworkData(track, null, this.state.playbackContext);
      session.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist || 'Unknown Artist',
        album: this.trackAlbumName(track, this.state.playbackContext) || 'AuraSound',
        artwork: artwork ? [{ src: artwork }] : []
      });
      this.updateMediaPosition(player.getCurrentTime(), player.duration);
    } catch (error) {
      console.warn('[AuraSound MediaSession]', error);
    }
  }

  safeApplyMarquee() {
    if (this._marqueeFrame || document.visibilityState === 'hidden') return;
    this._marqueeFrame = requestAnimationFrame(() => {
      this._marqueeFrame = 0;
      const viewports = document.querySelectorAll('.track-title-viewport, .track-artist-viewport, .quick-title-viewport');

      const measurements = [];
      for (const viewport of viewports) {
        const content = viewport.querySelector('.marquee-content');
        const width = viewport.clientWidth;
        if (content && width) measurements.push({ content, width, textWidth: content.offsetWidth });
      }

      for (const { content, width, textWidth } of measurements) {
        if (textWidth > width + 2) {
          const period = textWidth + 32;
          const scrollDistance = `-${period}px`;
          if (content.style.getPropertyValue('--scroll-dist') !== scrollDistance) {
            content.style.setProperty('--scroll-dist', scrollDistance);
            content.style.setProperty('--marquee-duration', `${period / 30}s`);
          }
          const parts = content.children.length ? content.children : [content];
          for (const part of parts) {
            const text = part.textContent.trim();
            if (part.dataset.marqueeText !== text) part.dataset.marqueeText = text;
          }
          content.style.removeProperty('transform');
          content.classList.add('marquee-anim');
        } else {
          content.classList.remove('marquee-anim');
          content.style.removeProperty('--scroll-dist');
          content.style.removeProperty('--marquee-duration');
          if (content.style.transform !== 'translateX(0)') content.style.transform = 'translateX(0)';
        }
      }
    });
  }

  updateActiveTrackHighlights() {
    document.querySelectorAll('.track-row').forEach(row => this.updateTrackRowHighlight(row));
  }

  updateTrackRowHighlight(row) {
    const { id, contextType, contextId } = row.dataset;
    const matchesSong = id != null && id === String(this.state.currentTrackId);
    // Search results identify the song regardless of which collection started it.
    const active = !contextType || contextType === 'search'
      ? matchesSong
      : this.isCurrentCollection(contextType, contextId) && (id == null || matchesSong);
    row.classList.toggle('playing', active);
    row.classList.toggle('wave-running', Boolean(active && contextType && this.state.isPlaying));
  }

  isCurrentCollection(type, id) {
    const context = this.state.playbackContext;
    return Boolean(this.state.currentTrackId && id != null && context?.type === type && String(context.id) === String(id));
  }

  updatePlaylistPlayButton() {
    const activeContexts = [
      ['btn-play-playlist', 'playlist', this.state.activePlaylistId],
      ['btn-play-album', 'album', this.state.albumDetailId],
      ['btn-play-artist', 'artist', this.state.artistDetailId == null ? null : `artist:${this.state.artistDetailId}`]
    ];

    activeContexts.forEach(([buttonId, type, id]) => {
      const button = document.getElementById(buttonId);
      if (!button) return;
      const isPlaying = this.isCurrentCollection(type, id) && this.state.isPlaying;
      const icon = button.querySelector('.material-symbols-rounded');
      if (icon) icon.textContent = isPlaying ? 'pause' : 'play_arrow';
      button.setAttribute('aria-label', isPlaying ? '일시정지' : '전체 재생');
    });
  }
}

window.addEventListener('pagehide', () => {
  if (window.app && window.app.state?.currentTrackId) {
    void window.app.persistPlaybackPosition(window.app.player.getCurrentTime());
  }
});

document.addEventListener('visibilitychange', () => {
  const app = window.app;
  if (!app) return;
  app.player.setVisible(document.visibilityState === 'visible');
  if (document.visibilityState === 'visible') app.safeApplyMarquee();
  if (!app.state?.currentTrackId) return;

  if (document.visibilityState === 'hidden') {
    void app.persistPlaybackPosition(app.player.getCurrentTime());
    return;
  }

  if (document.visibilityState === 'visible') {
    app.syncNativeQueue();
    app.sendNativeMessage('repeat', { mode: app.state.repeatMode });
  }
});

window.__auraSoundBackupResult = (type, payload) => {
  if (window.app && typeof window.app.handleBackupResult === 'function') {
    window.app.handleBackupResult(type, payload);
  }
};

window.addEventListener('DOMContentLoaded', () => {
  const app = new App();
  window.app = app;
  const shell = document.getElementById('playback-shell');
  app
    .init()
    .finally(() => shell.removeAttribute('aria-busy'))
    .catch(error => {
      console.error('[AuraSound] 보관함 열기 실패', error);
      alert('보관함을 열지 못했습니다. 앱 데이터와 음악 파일을 그대로 두고 앱을 다시 열어 주세요.');
    });
});
