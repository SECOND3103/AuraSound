export function openNameDialog(app, { type, names, suggestion, save }) {
  const dialog = document.getElementById('collection-name-dialog');
  if (dialog.open) return;
  const form = dialog.querySelector('form');
  const input = form.querySelector('input');
  const submit = form.querySelector('[type=submit]');
  const error = form.querySelector('[role=alert]');
  const existing = new Set(names.map(name => name.trim().toLowerCase()));
  let number = 1;
  while (existing.has(`내 ${type} #${number}`)) number++;
  input.value = suggestion?.trim() || `내 ${type} #${number}`;
  dialog.querySelector('h2').textContent = `${type}에 이름을 지정하세요.`;
  const events = new AbortController();
  const options = { signal: events.signal };
  let saving = false;
  function close() {
    if (saving) return;
    events.abort();
    app.closeNameDialog = null;
    dialog.close();
  }
  function validate() {
    const name = input.value.trim();
    error.textContent = type === '플레이리스트' && existing.has(name.toLowerCase())
      ? '이미 같은 이름의 플레이리스트가 있습니다.' : '';
    submit.disabled = !name || !!error.textContent;
  }
  const viewport = window.visualViewport;
  function fitViewport() {
    dialog.style.height = (viewport?.height || innerHeight) + 'px';
    dialog.style.top = (viewport?.offsetTop || 0) + 'px';
  }
  viewport?.addEventListener('resize', fitViewport, options);
  viewport?.addEventListener('scroll', fitViewport, options);
  window.addEventListener('resize', fitViewport, options);
  app.closeNameDialog = close;
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  }, options);
  form.querySelector('[type=button]').addEventListener('click', close, options);
  input.addEventListener('input', validate, options);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || submit.disabled || event.isComposing) return;
    saving = true;
    input.readOnly = submit.disabled = true;
    try {
      await save(input.value.trim());
    } catch (cause) {
      console.error(cause);
      error.textContent = '저장하지 못했습니다. 다시 시도해 주세요.';
      return;
    } finally {
      saving = input.readOnly = submit.disabled = false;
    }
    close();
  }, options);
  validate();
  fitViewport();
  dialog.showModal();
  input.focus({ preventScroll: true });
  input.select();
}

export function openPlaylistPicker(app, ids) {
  const overlay = document.getElementById('playlist-picker-overlay');
  const list = document.getElementById('picker-playlists');
  const error = overlay.querySelector('[role=alert]');
  const tracks = new Set(ids);
  const trackIds = [...tracks];
  if (!tracks.size || overlay.classList.contains('active')) return;
  const drafts = [];
  const playlists = app.state.playlists;
  const selected = new Set();
  for (const playlist of playlists) {
    if (playlist.trackIds.length < tracks.size) continue;
    const included = tracks.size === 1 ? null : new Set(playlist.trackIds);
    if (included ? trackIds.every(id => included.has(id)) : playlist.trackIds.includes(trackIds[0])) {
      selected.add(playlist.id);
    }
  }
  const initial = new Set(selected);
  const lookup = app.buildArtworkLookup();
  function setPressed(row, pressed) {
    for (const button of row.querySelectorAll('button')) button.setAttribute('aria-pressed', String(pressed));
  }
  function makeRow(playlist) {
    const row = document.createElement('div');
    row.className = 'picker-entry';
    row.dataset.playlist = playlist.id;
    row.innerHTML = `<button type="button" class="picker-row">
        <span class="picker-art">${app.playlistCoverMarkup(playlist, lookup)}</span>
        <span class="picker-label"><strong></strong><small></small></span>
      </button>
      <button type="button" class="picker-toggle">
        <svg aria-hidden="true"><use href="#icon-add-circle"/></svg>
        <svg aria-hidden="true"><use href="#icon-saved"/></svg>
      </button>`;
    row.querySelector('strong').textContent = playlist.name;
    row.querySelector('small').textContent = app.getTracksForPlaylist(playlist).length + '곡';
    row.querySelector('.picker-toggle').setAttribute('aria-label', playlist.name + ' 저장 위치 선택');
    setPressed(row, selected.has(playlist.id));
    return row;
  }
  function newPlaylist() {
    app.openCreatePlaylistModal({
      suggestion: tracks.size === 1 ? app.getTrackById(trackIds[0])?.title : '',
      drafts,
      onCreate(playlist) {
        drafts.push(playlist);
        selected.add(playlist.id);
        list.prepend(makeRow(playlist));
        list.parentElement.scrollTop = 0;
      }
    });
  }
  const close = () => app.closeOverlayWithAnimation(overlay.id);
  async function done() {
    const changes = [];
    for (const playlist of [...playlists, ...drafts]) {
      const include = selected.has(playlist.id);
      if (include === initial.has(playlist.id)) continue;
      const present = new Set(playlist.trackIds);
      const updated = include
        ? playlist.trackIds.concat(trackIds.filter(id => !present.has(id)))
        : playlist.trackIds.filter(id => !tracks.has(id));
      changes.push({ ...playlist, trackIds: updated });
    }
    if (!changes.length) return close();
    overlay.inert = true;
    try {
      await app.storage.savePlaylists(changes);
    } catch (cause) {
      console.error(cause);
      error.textContent = '저장하지 못했습니다. 다시 시도해 주세요.';
      return;
    } finally {
      overlay.inert = false;
    }
    const byId = new Map(playlists.map(playlist => [playlist.id, playlist]));
    for (const change of changes) {
      const current = byId.get(change.id);
      if (current) current.trackIds = change.trackIds;
      else playlists.push(change);
    }
    close();
    const active = changes.some(item => item.id === app.state.activePlaylistId) && byId.get(app.state.activePlaylistId);
    if (active && app.state.activeView === 'playlist-detail') {
      app.renderPlaylistTracks(active, document.getElementById('playlist-search-input').value);
      app.refreshPlaylistCover(active);
    }
    app.renderAll();
    app.updateSettingsUI();
  }
  overlay.onclick = event => {
    const button = event.target.closest('button');
    if (!button || overlay.inert || overlay.querySelector('.is-dismissing')) return;
    error.textContent = '';
    if (button.dataset.action === 'cancel') return close();
    if (button.dataset.action === 'done') return done();
    if (button.dataset.action === 'new') return newPlaylist();
    const row = button.closest('.picker-entry');
    if (!row) return;
    const id = row.dataset.playlist;
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    setPressed(row, selected.has(id));
  };
  error.textContent = '';
  list.replaceChildren(...playlists.map(makeRow));
  overlay.classList.add('active');
}
