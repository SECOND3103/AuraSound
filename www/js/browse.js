import { openNameDialog, openPlaylistPicker } from './collection-creation.js';

const $ = (id) => document.getElementById(id);
const element = (tag, text, cls) => {
  const el = document.createElement(tag);
  el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const key = (type, id) => type + ':' + id;
const compare = new Intl.Collator('ko', { sensitivity: 'base', numeric: true }).compare;

export function browseItems(app, filter, query, search = false) {
  const q = query.trim().toLowerCase();
  const all = filter === 'all';
  const { tracks, playlists } = app.state;
  const { pins, name, members } = app.libraryPreferences;
  const rows = [];
  const pinned = new Set(pins);
  const matches = (...fields) =>
    !q ||
    fields.some((field) =>
      String(field ?? '')
        .toLowerCase()
        .includes(q)
    );
  function add(type, id, title, item, subtitle, songs, creator = '') {
    const token = key(type, id);
    const normalized = search ? String(title ?? '').toLowerCase() : '';
    const recent = songs.reduce((t, s) => Math.max(t, s.lastPlayedAt || 0), item.lastPlayedAt || 0);
    const added = item.createdAt || item.addedAt || songs.reduce((t, s) => Math.max(t, s.addedAt || 0), 0);
    rows.push({
      type,
      id,
      title,
      token,
      item,
      subtitle,
      creator,
      added,
      recent,
      pinned: pinned.has(token),
      searchRank: !search || normalized === q ? 0 : normalized.startsWith(q) ? 1 : 2
    });
  }
  const filteredSearch = search && !all;
  if (all || filter === 'playlists') {
    const subtitle = filteredSearch ? '플레이리스트' : '플레이리스트 • ' + name;
    for (const p of playlists) {
      if (matches(p.name)) add('playlist', p.id, p.name, p, subtitle, app.getTracksForPlaylist(p), name);
    }
  }
  const included = (type, id) => search || members.has(key(type, id));
  if (all || filter === 'albums') {
    // Opening an album loads its ordered tracks separately.
    for (const album of app.getAlbumGroups({ sortTracks: false })) {
      if (!included('album', album.id) || !matches(album.name, album.artist)) continue;
      const type = app.albumTypeLabel(album.id) || '앨범';
      add(
        'album',
        album.id,
        album.name,
        album,
        filteredSearch ? album.artist : [type, album.artist].filter(Boolean).join(' • '),
        album.tracks,
        album.artist
      );
    }
  }
  if (all || filter === 'artists') {
    const hidden = app.getStoredLocalObject('auraArtistHiddenTracks');
    const artists = new Map();
    const hiddenByArtist = new Map();
    for (const t of tracks) {
      const artist = t.artist?.trim() || 'Unknown Artist';
      if (!included('artist', artist)) continue;
      if (Array.isArray(hidden[artist])) {
        if (!hiddenByArtist.has(artist)) hiddenByArtist.set(artist, new Set(hidden[artist]));
        if (hiddenByArtist.get(artist).has(t.id)) continue;
      }
      if (!artists.has(artist)) artists.set(artist, []);
      artists.get(artist).push(t);
    }
    const images = app.getStoredLocalObject('auraArtistCovers');
    for (const [artist, songs] of artists) {
      const title = app.artistDisplayName(artist);
      if (!matches(title, artist)) continue;
      const coverData = images[artist] || (search ? songs.find((song) => song.artworkData)?.artworkData : '');
      add('artist', artist, title, { coverData }, search ? '' : '아티스트', songs, title);
    }
  }
  if (search && (all || filter === 'tracks')) {
    for (const song of tracks) {
      if (matches(song.title, song.artist, song.album, song.genre)) {
        add('track', song.id, song.title, song, song.artist, [song], song.artist);
      }
    }
  }
  const sort = app.state.librarySortMode || app.state.activeSort;
  rows.sort((a, b) => {
    if (search) return a.searchRank - b.searchRank || b.recent - a.recent || compare(a.title, b.title);
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (sort === 'creator_asc') return compare(a.creator, b.creator) || compare(a.title, b.title);
    if (sort === 'title_asc') return compare(a.title, b.title);
    return (sort === 'recent_desc' ? b.recent - a.recent : 0) || b.added - a.added || compare(a.title, b.title);
  });
  return rows;
}

export function bindBrowse(app) {
  const state = app.libraryPreferences;
  const input = $('global-search');
  const clearSearch = $('btn-clear-search');
  const memberButtons = new Map();
  let category = 'browse';
  let resultLimit = 60;
  const refresh = () => app.renderLibrary($('library-search-input').value);
  function profile() {
    for (const avatar of document.querySelectorAll('.account-initial'))
      avatar.textContent = Array.from(state.name)[0].toUpperCase();
    $('profile-drawer-title').textContent = state.name;
  }
  profile();
  $('btn-profile-name').onclick = () => {
    app.closeProfileDrawer();
    openNameDialog(app, {
      type: '프로필',
      names: [],
      suggestion: state.name,
      save: async (name) => {
        await app.storage.saveStateKey('libraryProfile', name);
        state.name = name;
        profile();
        app.renderAll();
      }
    });
  };
  function revealResults(list) {
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      list.animate(
        [{ opacity: 0.4, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 210, easing: 'ease-out' }
      );
    }
  }
  function filterBy(filter) {
    app.state.activeFilter = filter;
    $('library-search-input').value = '';
    $('btn-clear-lib-search').classList.add('hidden');
    refresh();
    revealResults($('library-list'));
    const filters = $('library-header-filters');
    if (filter === 'all') filters.scrollLeft = 0;
    else filters.querySelector('.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    app.scrollMainContentToTop();
  }
  for (const chip of document.querySelectorAll('#library-header-filters button'))
    chip.onclick = () => {
      filterBy(app.state.activeFilter === chip.dataset.filter ? 'all' : chip.dataset.filter);
    };
  async function pin(token) {
    const pins = state.pins.includes(token) ? state.pins.filter((k) => k !== token) : [token, ...state.pins];
    try {
      await app.storage.saveStateKey('libraryPins', pins);
      state.pins = pins;
    } catch {
      alert('고정 상태를 저장하지 못했습니다.');
      return;
    }
    if (app.state.activeView === 'library') refresh();
  }

  function menuAction(before, label, symbol, className, active, action) {
    const overlay = before.closest('.bottom-sheet-overlay');
    const button = element('button', '', 'sheet-menu-item clickable ' + className);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(active));
    button.innerHTML = '<svg class="action-glyph" aria-hidden="true"><use href="#icon-' + symbol + '"/></svg>';
    button.append(element('span', label));
    button.onclick = () => {
      app.closeSheet(overlay.id);
      action();
    };
    before.before(button);
    return button;
  }

  function pinAction(type, id, before) {
    const token = key(type, id);
    const pinned = state.pins.includes(token);
    before.closest('.bottom-sheet-overlay').querySelector('.pin-action')?.remove();
    if (type === 'album' && !state.members.has(token)) return;
    const name = type === 'playlist' ? '플레이리스트' : '앨범';
    const label = name + (pinned ? ' 해제하기' : ' 고정하기');
    const button = menuAction(before, label, 'pin', 'pin-action', pinned, () => pin(token));
    button.classList.toggle('pinned', pinned);
  }

  let memberWrite = Promise.resolve();
  function setMember(token, add) {
    const pending = memberWrite.then(() => saveMember(token, add));
    memberWrite = pending.catch(() => {});
    return pending;
  }

  async function saveMember(token, add) {
    if (state.members.has(token) === add) return;
    const members = new Set(state.members);
    if (add) members.add(token);
    else members.delete(token);
    const entries = [{ key: 'libraryMembers', value: [...members] }];
    const unpin = !add && state.pins.includes(token);
    const pins = unpin ? state.pins.filter((item) => item !== token) : state.pins;
    if (unpin) entries.push({ key: 'libraryPins', value: pins });
    await app.storage.saveStateEntries(entries);
    state.members = members;
    if (unpin) state.pins = pins;
    memberButtons.get(token)?.(add);
    if (app.state.activeView === 'library') refresh();
    if (app.state.activeView === 'home' && token.startsWith('artist:')) app.renderHome();
  }

  function membershipLabel(type, saved) {
    if (type === 'artist') return saved ? '팔로우 취소하기' : '팔로우하기';
    return saved ? '내 라이브러리에서 삭제하기' : '내 라이브러리에 추가';
  }

  async function toggleMember(token) {
    try {
      await setMember(token, !state.members.has(token));
    } catch {
      alert('라이브러리 변경 사항을 저장하지 못했습니다.');
    }
  }

  function membershipAction(type, id, before) {
    const token = key(type, id);
    const saved = state.members.has(token);
    const artist = type === 'artist';
    const symbol = artist ? (saved ? 'cross' : 'follow') : saved ? 'saved' : 'add-circle';
    const button = menuAction(before, membershipLabel(type, saved), symbol, 'library-action', saved, () =>
      toggleMember(token)
    );
    button.id = artist ? 'btn-artist-follow' : 'btn-album-library';
  }

  function more({ type, id }) {
    if (type === 'playlist') {
      app.state.activePlaylistId = id;
      app.openPlaylistMenu();
    } else if (type === 'album') app.openAlbumMenu(id);
    else if (type === 'artist') app.openArtistMenu(id);
  }
  function remember() {
    const text = input.value.trim();
    if (!text) return;
    localStorage.setItem('recentQueries', JSON.stringify([text, ...app.getRecentQueries().filter(q => q !== text)].slice(0, 12)));
    input.blur();
  }
  function searchResult(el, row, savedTracks) {
    const { type, id, title, token } = row;
    const actions = el.querySelector('.track-actions');
    if (type === 'playlist') {
      actions.remove();
      return el;
    }

    const result = element('div', '', 'search-result');
    const artist = type === 'artist';
    const button = element('button', '', artist ? 'search-follow' : 'search-add');
    button.type = 'button';
    if (!artist) {
      button.innerHTML = `<svg aria-hidden="true"><use href="#icon-add-circle"/></svg>
        <svg aria-hidden="true"><use href="#icon-saved"/></svg>`;
    }
    function update(saved) {
      const label = type === 'track' ? '플레이리스트에 추가' : membershipLabel(type, saved);
      button.setAttribute('aria-label', title + ' · ' + label);
      button.setAttribute('aria-pressed', String(saved));
      if (artist) button.textContent = saved ? '팔로잉' : '팔로우하기';
    }
    if (type === 'track') {
      update(savedTracks.has(id));
      button.onclick = () => openPlaylistPicker(app, [id]);
    } else {
      memberButtons.set(token, update);
      update(state.members.has(token));
      button.onclick = async () => {
        button.disabled = true;
        await toggleMember(token);
        button.disabled = false;
      };
    }
    actions.append(button);
    result.append(el, actions);
    return result;
  }

  function renderer(search = false) {
    let savedTracks, lookup;
    return (row) => {
      const { type, id, title, item, subtitle } = row;
      if (type === 'track') {
        if (!savedTracks) {
          savedTracks = new Set();
          for (const playlist of app.state.playlists) {
            for (const trackId of playlist.trackIds) savedTracks.add(trackId);
          }
        }
        lookup ??= app.buildArtworkLookup();
        const el = app.createTrackRow(item, [], { type: 'search', name: title }, lookup);
        el.addEventListener('click', remember, true);
        return searchResult(el, row, savedTracks);
      }
      const el = app.createCollectionRow({
        title,
        showWave: search,
        contextType: type,
        contextId: type === 'artist' ? 'artist:' + id : id,
        coverData: item.coverData,
        artworkMarkup: type === 'playlist' ? app.playlistCoverMarkup(item, lookup ??= app.buildArtworkLookup()) : '',
        artworkClass: type === 'artist' ? 'artist-list-art artist-artwork' : '',
        fallbackIcon: { artist: 'person', album: 'album' }[type],
        secondaryText: subtitle,
        onLongPress: () => more(row),
        onOpen: () => {
          if (search) remember();
          if (type === 'album') app.openAlbumDetail(id);
          if (type === 'playlist') app.openPlaylistDetail(item);
          if (type === 'artist') app.openArtistDetail(id);
        }
      });
      if (search) return searchResult(el, row, savedTracks);
      if (row.pinned) {
        el.querySelector('.track-artist').insertAdjacentHTML(
          'afterbegin',
          '<svg class="pin-badge" role="img" aria-label="고정됨"><use href="#icon-pin"/></svg>'
        );
      }
      el.oncontextmenu = (e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        more(row);
      };
      let start;
      el.addEventListener('pointerdown', (e) => {
        start = [e.clientX, e.clientY];
      });
      el.addEventListener('pointercancel', () => (start = null));
      el.addEventListener('pointerup', (e) => {
        if (start && e.clientX - start[0] > 64 && Math.abs(e.clientY - start[1]) < 32) {
          el.addEventListener('click', (event) => event.stopImmediatePropagation(), { once: true, capture: true });
          pin(row.token);
        }
        start = null;
      });
      return el;
    };
  }

  function library(rows) {
    const filter = app.state.activeFilter;
    const filters = $('library-header-filters');
    filters.classList.toggle('filtered', filter !== 'all');
    for (const chip of filters.children) {
      if (chip.dataset.filter === 'all') {
        chip.disabled = filter === 'all';
        chip.setAttribute('aria-hidden', String(chip.disabled));
        continue;
      }
      const active = chip.dataset.filter === filter;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    }
    const list = $('library-list');
    const batch = document.createDocumentFragment();
    const render = renderer();
    for (const row of rows) batch.append(render(row));
    list.replaceChildren(batch);
    app.safeApplyMarquee();
    if (!rows.length)
      list.append(
        element(
          'p',
          $('library-search-input').value
            ? '검색 결과가 없습니다.'
            : '플레이리스트를 만들거나 검색에서 앨범을 추가하고 아티스트를 팔로우해 보세요.',
          'empty-state'
        )
      );
  }

  const chips = document.querySelector('#view-search .search-categories');
  clearSearch.onclick = () => {
    input.value = '';
    input.oninput();
    input.focus();
  };
  const resetCategory = element('button', '', 'chip-filter reset-category');
  resetCategory.type = 'button';
  resetCategory.innerHTML =
    '<svg aria-hidden="true"><use href="#icon-back"/></svg>' +
    '<svg aria-hidden="true"><use href="#icon-cross"/></svg>';
  resetCategory.onclick = back;
  chips.append(resetCategory);
  const types = { tracks: '곡', playlists: '플레이리스트', albums: '앨범', artists: '아티스트' };
  function choose(type, value) {
    category = type;
    resultLimit = 60;
    input.value = value;
    app.scrollMainContentToTop();
    search();
    revealResults($('search-results'));
  }
  for (const [id, label] of Object.entries(types)) {
    const button = element('button', label, 'chip-filter');
    button.dataset.filter = id;
    button.onclick = () => choose(category === id ? 'all' : id, input.value.trim());
    chips.append(button);
  }
  function search() {
    const results = $('search-results');
    memberButtons.clear();
    clearSearch.classList.toggle('hidden', !input.value);
    results.replaceChildren();
    const query = input.value.trim();
    const browsing = category === 'browse';
    chips.classList.toggle('visible', !browsing);
    chips.inert = browsing;
    const filtered = !browsing && category !== 'all';
    chips.classList.toggle('filtered', filtered);
    resetCategory.setAttribute('aria-label', filtered ? '검색 필터 해제' : '모두 둘러보기로 돌아가기');
    for (const button of chips.querySelectorAll('[data-filter]')) {
      const active = button.dataset.filter === category;
      button.inert = filtered && !active;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    chips.scrollLeft = 0;
    const action = (name, fn, cls) => {
      const button = element('button', name, cls);
      button.onclick = fn;
      return button;
    };
    if (browsing) {
      const recent = app.getRecentQueries();
      if (recent.length) {
        results.append(element('h2', '최근 검색 기록'));
        for (const term of recent) {
          const row = element('div', '', 'recent-query');
          const remove = action('×', () => {
            localStorage.setItem('recentQueries', JSON.stringify(recent.filter(q => q !== term)));
            search();
          });
          remove.setAttribute('aria-label', term + ' 검색 기록 삭제');
          row.append(
            action(term, () => choose('all', term)),
            remove
          );
          results.append(row);
        }
      }
      results.append(element('h2', '모두 둘러보기'));
      const tiles = element('div', '', 'browse-tiles');
      const covers = app.buildArtworkLookup();
      const genres = new Map();
      const available = new Set();
      for (const track of app.state.tracks) {
        const art = app.getTrackArtworkData(track, covers) || track.artworkData;
        if (art && available.size < 4) available.add(art);
        if (track.artworkData && available.size < 4) available.add(track.artworkData);
        if (track.genre && !genres.get(track.genre)) genres.set(track.genre, art);
      }
      const playlist =
        app.state.playlists.find((p) => p.coverData || p.coverTiles?.some(Boolean)) ||
        app.state.playlists.find((p) => app.getPlaylistAutomaticCovers(p, covers).length);
      const firstCover = available.values().next().value;
      const albumCover = [...covers.values()].find((src) => src !== firstCover) || covers.values().next().value;
      const artistCover = Object.values(app.getStoredLocalObject('auraArtistCovers')).find(Boolean);
      const images = [
        ...available,
        albumCover,
        artistCover,
        playlist?.coverData,
        ...(playlist?.coverTiles || [])
      ].filter(Boolean);
      function tile(title, source, icon, fn, collage) {
        const button = action('', fn);
        const label = element('span', title);
        const art = element('span', '', 'tile-art');
        art.setAttribute('aria-hidden', 'true');
        const placeholder = () => art.replaceChildren(element('span', icon, 'material-symbols-rounded'));
        if (collage) art.innerHTML = app.playlistCoverMarkup(collage, covers);
        else if (source) {
          const image = new Image();
          image.alt = '';
          image.src = source;
          art.append(image);
        } else placeholder();
        for (const image of art.querySelectorAll('img')) {
          image.onerror = () => {
            const fallback = images.find((src) => src !== image.getAttribute('src'));
            image.onerror = placeholder;
            if (fallback) image.src = fallback;
            else placeholder();
          };
        }
        button.append(label, art);
        tiles.append(button);
      }
      const fallback = (index) => (images.length ? images[index % images.length] : '');
      tile(types.tracks, fallback(0), 'music_note', () => choose('tracks', ''));
      tile(types.playlists, fallback(1), 'queue_music', () => choose('playlists', ''), playlist);
      tile(types.albums, albumCover || fallback(2), 'album', () => choose('albums', ''));
      tile(types.artists, artistCover || fallback(3), 'person', () => choose('artists', ''));
      for (const [genre, art] of genres) tile(genre, art || fallback(0), 'music_note', () => choose('tracks', genre));
      results.append(tiles);
      return;
    }
    const rows = browseItems(app, category, query, true);
    if (!rows.length) return results.append(element('p', '검색 결과가 없습니다.', 'empty-state'));
    const list = element('div', '', 'track-list');
    const render = renderer(true);
    let count = 0;
    function page() {
      const next = rows.slice(count, resultLimit);
      list.append(...next.map(render));
      app.safeApplyMarquee();
      count += next.length;
      if (count < rows.length) {
        const more = action(
          '더 보기',
          () => {
            more.remove();
            resultLimit += 60;
            page();
          },
          'search-more'
        );
        list.append(more);
      }
    }
    results.append(list);
    page();
  }
  input.oninput = () => {
    if (category === 'browse' || category === 'all') category = input.value.trim() ? 'all' : 'browse';
    resultLimit = 60;
    app.scrollMainContentToTop();
    search();
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) remember();
  };
  function back() {
    if (app.state.activeView === 'library' && app.state.activeFilter !== 'all') {
      filterBy('all');
      return true;
    }
    if (app.state.activeView !== 'search') return false;
    if (category === 'browse' && !input.value) app.switchView('home');
    else if (category === 'all' || category === 'browse') choose('browse', '');
    else choose('all', input.value);
    return true;
  }
  return Object.assign(state, { library, search, more, pinAction, membershipAction, setMember, back, profile });
}
