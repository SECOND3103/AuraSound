import { escapeHtml } from './utils.js';

const glyph = name => `<svg class="action-glyph" aria-hidden="true"><use href="#icon-${name}"/></svg>`;

function createPreview(app, dialog, list, signal, setStatus) {
  const audio = new Audio();
  audio.preload = 'metadata';
  audio.volume = app.player.volume;
  let trackId, objectUrl, resumeTrack, request = 0;
  const paint = () => {
    const active = !audio.paused && !audio.ended;
    const fraction = audio.duration > 0 ? Math.min(1, audio.currentTime / audio.duration) : 0;
    list.querySelectorAll('.preview-active').forEach(button => {
      button.classList.remove('preview-active');
      button.querySelector('use').setAttribute('href', '#icon-play');
      button.setAttribute('aria-pressed', 'false');
    });
    if (!active || !trackId) return;
    for (const row of list.querySelectorAll(`[data-track="${CSS.escape(trackId)}"]`)) {
      const button = row.querySelector('.workspace-preview');
      button.classList.add('preview-active');
      button.setAttribute('aria-pressed', 'true');
      button.querySelector('use').setAttribute('href', '#icon-pause');
      button.style.setProperty('--remaining', String(1 - fraction));
    }
  };
  for (const event of ['timeupdate', 'playing', 'pause', 'ended']) audio.addEventListener(event, paint, { signal });
  const reset = () => {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    trackId = objectUrl = null;
  };
  const resume = () => {
    if (resumeTrack && app.state.currentTrackId === resumeTrack && app.player.paused) app.player.play();
    resumeTrack = null;
  };
  audio.addEventListener('ended', resume, { signal });
  signal.addEventListener('abort', () => { request++; reset(); resume(); }, { once: true });
  return {
    paint,
    async toggle(track) {
      const token = ++request;
      setStatus('');
      try {
        if (trackId !== track.id) {
          reset();
          if (app.browserAudio) {
            const file = track.fileBlob || await app.storage.getBrowserAudioFile(track.id);
            if (request !== token) return;
            if (!file) throw new Error('missing audio');
            objectUrl = URL.createObjectURL(file);
            audio.src = objectUrl;
          } else {
            const uri = window.AuraSoundNative?.getPreviewFileUri(track.filePath);
            if (!uri) throw new Error('missing audio');
            audio.src = window.Capacitor.convertFileSrc(uri);
          }
          trackId = track.id;
        } else if (!audio.paused) {
          audio.pause();
          resume();
          return;
        }
        if (!app.player.paused) {
          resumeTrack = app.state.currentTrackId;
          app.player.pause();
        }
        await audio.play();
      } catch {
        if (token !== request || !dialog.open) return;
        reset();
        resume();
        setStatus('이 곡을 미리 들을 수 없습니다.');
      }
    }
  };
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

export function measureRows(list) {
  if (reducedMotion.matches) return null;
  const bounds = list.parentElement.getBoundingClientRect();
  const positions = new Map();
  for (const row of list.children) {
    const rect = row.getBoundingClientRect();
    positions.set(row, { top: rect.top, left: rect.left, width: rect.width, visible: rect.bottom >= bounds.top && rect.top <= bounds.bottom });
  }
  return positions;
}

export function animateRows(list, before, exitContainer) {
  if (!before) return;
  const after = measureRows(list);
  if (!after) return;
  const timing = { duration: 260, easing: 'cubic-bezier(.2,.75,.25,1)' };
  const origin = exitContainer?.getBoundingClientRect();
  for (const [row, rect] of before) {
    if (!rect.visible || row.parentElement === list) continue;
    const ghost = row.cloneNode(true);
    ghost.inert = true;
    ghost.classList.add('workspace-exiting');
    Object.assign(ghost.style, { top: rect.top + 'px', left: rect.left + 'px', width: rect.width + 'px' });
    if (exitContainer) {
      ghost.style.position = 'absolute';
      ghost.style.top = rect.top - origin.top + exitContainer.scrollTop + 'px';
      ghost.style.left = rect.left - origin.left + 'px';
      ghost.removeAttribute('data-queue-key');
      ghost.classList.remove('queue-drag-item');
    }
    (exitContainer || list.closest('dialog, .bottom-sheet-overlay')).append(ghost);
    const fade = ghost.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.95)' }], { duration: 160, fill: 'forwards' });
    fade.onfinish = () => ghost.remove();
  }
  for (const [row, rect] of after) {
    const old = before.get(row);
    if (!old?.visible && !rect.visible) continue;
    const delta = old ? old.top - rect.top : 0;
    if (!old) row.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], timing);
    else if (delta) row.animate([{ transform: 'translateY(' + delta + 'px)' }, { transform: 'none' }], timing);
  }
}

export function bindReorder(list, scroller, applyOrder, signal, handleSelector = '.workspace-handle') {
  let drag, frame;
  const finish = commit => {
    if (!drag) return;
    cancelAnimationFrame(frame);
    const { rows, row, from, to } = drag;
    drag = null;
    const positions = measureRows(list);
    for (const item of rows) {
      item.style.removeProperty('transform');
      item.classList.remove('lifted');
    }
    list.classList.remove('moving');
    if (commit && from !== to) {
      rows.splice(from, 1);
      rows.splice(to, 0, row);
      applyOrder(rows, positions);
    } else animateRows(list, positions);
  };
  const draw = () => {
    if (!drag) return;
    const { rows, row, from, height, pointerY, offset } = drag;
    if (!list.contains(row) || !list.getClientRects().length) { finish(false); return; }
    const bounds = scroller.getBoundingClientRect();
    const edge = 48;
    if (pointerY < bounds.top + edge) scroller.scrollTop -= Math.min(14, (bounds.top + edge - pointerY) / 3);
    if (pointerY > bounds.bottom - edge) scroller.scrollTop += Math.min(14, (pointerY - bounds.bottom + edge) / 3);
    const top = Math.max(0, Math.min((rows.length - 1) * height, pointerY - list.getBoundingClientRect().top - offset));
    const to = Math.round(top / height);
    row.style.transform = `translateY(${top - from * height}px)`;
    if (to !== drag.to) {
      rows.forEach((item, index) => {
        if (item === row) return;
        const shift = index > from && index <= to ? -height : index < from && index >= to ? height : 0;
        item.style.transform = `translateY(${shift}px)`;
      });
      drag.to = to;
    }
    frame = requestAnimationFrame(draw);
  };
  list.addEventListener('pointerdown', event => {
    const handle = event.target.closest(handleSelector);
    if (!handle || drag || !event.isPrimary || event.button !== 0) return;
    const row = handle.parentElement;
    const rows = [...list.children];
    for (const item of rows) item.getAnimations().forEach(animation => animation.cancel());
    const rect = row.getBoundingClientRect();
    const from = rows.indexOf(row);
    drag = { row, rows, from, to: from, height: rect.height, pointerY: event.clientY, offset: event.clientY - rect.top, pointer: event.pointerId };
    list.setPointerCapture(event.pointerId);
    list.classList.add('moving');
    row.classList.add('lifted');
    event.preventDefault();
    frame = requestAnimationFrame(draw);
  }, { signal });
  list.addEventListener('pointermove', event => { if (event.pointerId === drag?.pointer) drag.pointerY = event.clientY; }, { signal });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    list.addEventListener(type, event => { if (event.pointerId === drag?.pointer) finish(type === 'pointerup'); }, { signal });
  }
  list.addEventListener('keydown', event => {
    const handle = event.target.closest(handleSelector);
    if (!handle || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const row = handle.parentElement;
    const down = event.key === 'ArrowDown';
    const other = down ? row.nextElementSibling : row.previousElementSibling;
    if (!other) return;
    const rows = [...list.children];
    const index = rows.indexOf(row);
    rows.splice(index, 1);
    rows.splice(index + (down ? 1 : -1), 0, row);
    applyOrder(rows);
    handle.focus();
  }, { signal });
  signal?.addEventListener('abort', () => finish(false), { once: true });
  return () => finish(false);
}

export function openCollectionWorkspace(app, { mode, title, trackIds, saveTracks, afterSave, allowRemove = false, artworkContext = null }) {
  const dialog = document.getElementById('playlist-workspace');
  if (dialog.open) return;
  const editing = mode === 'edit';
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const button = key => dialog.querySelector(`[data-work="${key}"]`);
  const body = dialog.querySelector('.workspace-body');
  const list = dialog.querySelector('.workspace-list');
  const empty = dialog.querySelector('.workspace-empty');
  const search = dialog.querySelector('input[type=search]');
  const save = button('save');
  const original = trackIds.slice();
  let savedIds = original;
  let art = app.buildArtworkLookup();
  const status = dialog.querySelector('.workspace-status');
  const setStatus = message => {
    status.hidden = !message;
    status.textContent = message;
  };
  setStatus('');
  const preview = createPreview(app, dialog, list, signal, setStatus);
  let recent = false, selecting = false, busy = false, modified = false;
  let choosingMove = false;
  const heading = dialog.querySelector('h2');
  const historyBar = dialog.querySelector('.workspace-history');
  const actions = dialog.querySelector('.workspace-actions');
  const confirm = document.getElementById('discard-edits');
  const history = [];
  let cursor = 0;
  let dirty = false;
  function showStage(stage) {
    const current = actions.querySelector('[data-stage]:not([hidden], [inert])');
    const next = actions.querySelector('[data-stage="' + stage + '"]');
    if (current === next) return;
    for (const group of actions.children) {
      group.getAnimations().forEach(animation => animation.cancel());
      group.hidden = group !== next;
      group.inert = group !== next;
    }
    if (!dialog.open || reducedMotion.matches || !current) return;
    const timing = { duration: 235, easing: 'cubic-bezier(.22,.72,.25,1)' };
    current.hidden = false;
    current.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-110%)' }], timing).onfinish = () => {
      if (current.inert) current.hidden = true;
    };
    next.animate([{ transform: 'translateX(110%)' }, { transform: 'translateX(0)' }], timing);
  }
  dialog.dataset.mode = mode;
  dialog.classList.toggle('has-remove', allowRemove);
  dialog.querySelector('h2').textContent = title;
  search.value = '';
  save.disabled = true;
  const currentIds = () => Array.from(list.children, row => row.dataset.track);
  const update = () => {
    const ids = currentIds();
    dirty = editing && (ids.length !== original.length || ids.some((id, index) => original[index] !== id));
    save.disabled = busy || !dirty;
    empty.hidden = !!ids.length;
    empty.textContent = editing ? '편집할 곡이 없습니다.' : '표시할 곡이 없습니다.';
    dialog.classList.toggle('selecting', selecting);
    const count = list.querySelectorAll('input:checked').length;
    heading.textContent = selecting ? count + '개 선택됨' : title;
    heading.hidden = !selecting && history.length > 1;
    historyBar.hidden = !heading.hidden;
    button('undo').disabled = cursor === 0;
    button('redo').disabled = cursor >= history.length - 1;
    save.hidden = selecting;
    button('remove-selected').hidden = !allowRemove;
    button('move').disabled = button('remove-selected').disabled = !count;
    if (!count) choosingMove = false;
    showStage(choosingMove ? 'move' : selecting ? 'selection' : 'edit');
  };

  function displayOrder(rows, positions) {
    dialog.querySelectorAll('.workspace-exiting').forEach(row => row.remove());
    const keep = new Set(rows);
    for (const row of [...list.children]) {
      row.getAnimations().forEach(animation => animation.cancel());
      if (!keep.has(row)) row.remove();
    }
    let next = list.firstElementChild;
    for (const row of rows) {
      if (row === next) next = next.nextElementSibling;
      else list.insertBefore(row, next);
    }
    update();
    animateRows(list, positions);
    preview.paint();
  }

  function applyOrder(rows, positions = measureRows(list)) {
    const current = history[cursor];
    if (rows.length === current.length && rows.every((row, i) => row === current[i])) {
      update();
      return;
    }
    cursor++;
    history.length = cursor;
    history.push(rows);
    displayOrder(rows, positions);
  }

  // Removing the first song can change the shared album cover for the other songs too.
  function refreshAlbumPreviews(changedRow) {
    const previousCover = art.get(artworkContext.id);
    art = app.buildArtworkLookup();
    const members = new Set(savedIds);
    const rows = previousCover === art.get(artworkContext.id) ? [changedRow] : list.children;
    for (const row of rows) {
      const track = app.getTrackById(row.dataset.track);
      const artwork = app.getTrackArtworkData(track, art, members.has(track.id) ? artworkContext : null);
      const current = row.querySelector('.workspace-preview').firstElementChild;
      if ((current.getAttribute('src') || '') === artwork) continue;
      if (artwork) {
        const image = new Image();
        image.alt = '';
        image.loading = 'lazy';
        image.src = artwork;
        current.replaceWith(image);
      } else {
        const fallback = document.createElement('span');
        fallback.className = 'material-symbols-rounded';
        fallback.textContent = 'music_note';
        current.replaceWith(fallback);
      }
    }
  }

  function render() {
    let tracks = editing ? original.map(id => app.getTrackById(id) || { id, title: '사용할 수 없는 곡' }) : app.state.tracks;
    if (!editing && recent) tracks = tracks.filter(t => t.lastPlayedAt).sort((a,b) => b.lastPlayedAt - a.lastPlayedAt);
    const query = search.value.trim().toLocaleLowerCase();
    if (!editing && query) tracks = tracks.filter(t => [t.title,t.artist].some(s => s?.toLocaleLowerCase().includes(query)));
    const existing = new Set(savedIds);
    list.innerHTML = tracks.map(track => {
      const title = escapeHtml(track.title || '제목 없음');
      const added = existing.has(track.id);
      const artwork = app.getTrackArtworkData(track, art, editing || added ? artworkContext : null);
      return `<div class="workspace-row" data-track="${escapeHtml(track.id)}">
        ${editing ? `<div class="workspace-select-slot">${allowRemove ? `<button type="button" class="workspace-minus" aria-label="${title} 빼기">${glyph('minus')}</button>` : ''}<label class="workspace-check"><input type="checkbox" aria-label="${title} 선택"></label></div>` : ''}
        <button type="button" class="workspace-preview" aria-label="${title} 미리 듣기" aria-pressed="false">
          ${artwork ? `<img alt="" loading="lazy" src="${escapeHtml(artwork)}">` : '<span class="material-symbols-rounded">music_note</span>'}
          ${glyph('play')}<svg class="preview-ring" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" pathLength="1"/></svg>
        </button><div class="workspace-meta"><strong>${title}</strong><span>${escapeHtml(track.artist || '알 수 없는 아티스트')}</span></div>
        ${editing ? `<button type="button" class="workspace-handle" aria-label="${title} 순서 변경">${glyph('reorder')}</button>`
        : `<button type="button" class="workspace-add" aria-label="${title} ${added ? '빼기' : '추가'}" aria-pressed="${added}">${glyph('add-circle')}${glyph('saved')}</button>`}
      </div>`;
    }).join('');
    if (editing) history.push([...list.children]);
    button('songs').setAttribute('aria-pressed', String(!recent));
    button('recent').setAttribute('aria-pressed', String(recent));
    update();
    preview.paint();
  }
  function close() {
    if (busy) return;
    lifetime.abort();
    app.closeCollectionWorkspace = null;
    dialog.querySelectorAll('.workspace-exiting').forEach(row => row.remove());
    dialog.close();
    list.replaceChildren();
    if (modified) afterSave();
  }
  async function persist(ids) {
    if (busy) return false;
    busy = true;
    setStatus('');
    dialog.setAttribute('aria-busy', 'true');
    try {
      await saveTracks(ids);
      savedIds = ids;
      modified = true;
      return true;
    } catch {
      setStatus('변경 사항을 저장하지 못했습니다. 다시 시도해 주세요.');
      return false;
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
    }
  }
  async function dismissPrompt(discard) {
    if (!confirm.open || confirm.classList.contains('leaving')) return;
    confirm.classList.add('leaving');
    await Promise.allSettled(confirm.getAnimations({ subtree: true }).map(animation => animation.finished));
    confirm.close();
    confirm.classList.remove('leaving');
    if (discard) close();
  }
  function back() {
    if (busy) return;
    if (confirm.open) return void dismissPrompt(false);
    if (dirty) confirm.showModal();
    else close();
  }
  confirm.addEventListener('pointerdown', event => {
    if (event.target === confirm && event.isPrimary && event.button === 0) {
      confirm.setPointerCapture(event.pointerId);
    }
  }, { signal });
  confirm.addEventListener('pointerup', event => {
    if (confirm.hasPointerCapture(event.pointerId) && event.target === confirm) dismissPrompt(false);
  }, { signal });
  confirm.addEventListener('cancel', event => { event.preventDefault(); dismissPrompt(false); }, { signal });
  confirm.addEventListener('click', event => {
    const action = event.target.closest('[data-discard]');
    if (action) dismissPrompt(action.dataset.discard === 'discard');
  }, { signal });
  dialog.addEventListener('cancel', event => { event.preventDefault(); back(); }, { signal });
  button('back').addEventListener('click', back, { signal });
  for (const [action, step] of [['undo', -1], ['redo', 1]]) {
    button(action).addEventListener('click', () => {
      if (busy || !history[cursor + step]) return;
      cursor += step;
      displayOrder(history[cursor], measureRows(list));
    }, { signal });
  }
  save.addEventListener('click', async () => {
    if (!busy && await persist(currentIds())) close();
  }, { signal });
  for (const key of ['recent', 'songs']) button(key).addEventListener('click', () => {
    recent = key === 'recent'; render(); body.scrollTop = 0;
  }, { signal });
  search.addEventListener('input', () => { render(); body.scrollTop = 0; }, { signal });
  function endSelection() {
    selecting = choosingMove = false;
    list.querySelectorAll('input:checked').forEach(input => { input.checked = false; });
  }
  button('select').addEventListener('click', () => { selecting = true; update(); }, { signal });
  button('cancel-selection').addEventListener('click', () => { endSelection(); update(); }, { signal });
  button('move').addEventListener('click', () => { choosingMove = true; update(); }, { signal });
  button('move-back').addEventListener('click', () => { choosingMove = false; update(); }, { signal });
  for (const action of ['move-up', 'move-down', 'remove-selected']) {
    button(action).addEventListener('click', () => {
      if (busy || !selecting || (action === 'remove-selected' && !allowRemove)) return;
      const selected = [], remaining = [];
      for (const row of list.children) {
        if (row.querySelector('input').checked) selected.push(row);
        else remaining.push(row);
      }
      if (!selected.length) return;
      endSelection();
      if (action === 'move-up') remaining.unshift(...selected);
      if (action === 'move-down') remaining.push(...selected);
      applyOrder(remaining);
    }, { signal });
  }
  list.addEventListener('change', update, { signal });
  list.addEventListener('click', async event => {
    const row = event.target.closest('.workspace-row');
    if (!row || busy) return;
    const track = app.getTrackById(row.dataset.track);
    if (event.target.closest('.workspace-minus')) applyOrder([...list.children].filter(item => item !== row));
    else if (event.target.closest('.workspace-add') && track) {
      const adding = !savedIds.includes(track.id);
      const nextIds = adding ? [...savedIds, track.id] : savedIds.filter(id => id !== track.id);
      if (!await persist(nextIds)) return;
      // Search or the recent tab may have changed while the write was pending.
      if (!list.contains(row)) {
        if (artworkContext?.type === 'album') art = app.buildArtworkLookup();
        return render();
      }
      const add = row.querySelector('.workspace-add');
      add.setAttribute('aria-pressed', String(adding));
      add.setAttribute('aria-label', (track.title || '제목 없음') + (adding ? ' 빼기' : ' 추가'));
      if (artworkContext?.type === 'album') refreshAlbumPreviews(row);
    } else if (event.target.closest('.workspace-preview') && track) await preview.toggle(track);
    else if (selecting && event.target.closest('.workspace-meta')) row.querySelector('input').click();
  }, { signal });
  if (editing) bindReorder(list, body, applyOrder, signal);
  app.closeCollectionWorkspace = back;
  render();
  dialog.showModal();
  body.scrollTop = 0;
}
