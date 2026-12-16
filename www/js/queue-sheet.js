import { animateRows, bindReorder, measureRows } from './playlist-workspace.js';

export function bindQueueSheet(app) {
  const byId = id => document.getElementById(id);
  const sheet = byId('queue-sheet-overlay').querySelector('.queue-sheet');
  const list = byId('queue-list-container');
  const upcoming = document.createElement('div');
  upcoming.className = 'queue-upcoming';
  const clear = byId('queue-clear-selection');
  const edit = byId('queue-edit');
  const move = byId('queue-move');
  const remove = byId('queue-delete');
  let snapshot = [], currentIndex = -1;
  const selected = new Set();
  const svg = name => '<svg aria-hidden="true"><use href="#icon-' + name + '"/></svg>';

  const count = byId('queue-selection-count');
  let displayedCount = '';
  function updateSelection() {
    const value = selected.size ? '(' + selected.size + ')' : '';
    if (value !== displayedCount) {
      count.replaceChildren();
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (displayedCount && !reduced) {
        const previous = document.createElement('span');
        previous.dataset.previous = displayedCount;
        previous.setAttribute('aria-hidden', 'true');
        count.append(previous);
        previous.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(-3px)' }],
          { duration: 140, fill: 'forwards' }).onfinish = () => previous.remove();
      }
      if (value) {
        const current = document.createElement('span');
        current.textContent = value;
        count.append(current);
        if (!reduced) current.animate([{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }], 180);
      }
      displayedCount = value;
    }
    sheet.classList.toggle('has-selection', Boolean(selected.size));
    clear.disabled = !selected.size;
    move.disabled = remove.disabled = !selected.size;
  }
  function clearSelection() {
    for (const row of selected) row.querySelector('input').checked = false;
    selected.clear();
    updateSelection();
  }

  function setEditing(enabled) {
    sheet.classList.toggle('editing', enabled);
    sheet.querySelector('.queue-edit-title').setAttribute('aria-hidden', String(!enabled));
    sheet.querySelector('.queue-edit-actions').inert = !enabled;
    sheet.querySelector('.queue-modes').inert = enabled;
    cancelDrag();
    edit.innerHTML = enabled ? svg('cross') : '수정';
    edit.setAttribute('aria-label', enabled ? '수정 마치기' : '재생목록 수정');
    edit.setAttribute('aria-expanded', String(enabled));
    clearSelection();
    list.querySelectorAll('input').forEach(input => { input.tabIndex = enabled ? 0 : -1; });
  }

  function updatePlaying(playing) {
    const button = list.querySelector('.queue-play');
    if (!button) return;
    button.setAttribute('aria-label', playing ? '일시정지' : '재생');
    button.querySelector('use').setAttribute('href', playing ? '#icon-pause' : '#icon-play');
    list.querySelector('.connect-wave').classList.toggle('wave-running', playing);
  }

  function render() {
    cancelDrag();
    snapshot = app.state.queue.slice();
    currentIndex = app.state.queueIndex;
    clearSelection();
    upcoming.replaceChildren();
    const context = app.state.playbackContext;
    byId('queue-source').textContent = context?.type === 'search' ? '검색'
      : context?.type === 'library' ? '보관함' : context?.name || '보관함';
    const rows = document.createDocumentFragment();
    const covers = app.buildArtworkLookup();
    for (let index = Math.max(0, currentIndex); index < snapshot.length; index++) {
      const track = snapshot[index];
      const current = index === currentIndex;
      const row = document.createElement('div');
      row.className = 'queue-row ' + (current ? 'queue-current' : 'queue-drag-item');
      row.dataset.queueKey = index;
      row.innerHTML = (current ? '' : '<label class="queue-check"><input type="checkbox"></label>') +
        '<button class="queue-song"><span class="queue-art"></span><span class="queue-copy"><span class="queue-title">' +
        (current ? '<span class="connect-wave" aria-hidden="true"><i></i><i></i><i></i></span>' : '') +
        '<span></span></span><small></small></span></button>' +
        (current ? '<button class="queue-play">' + svg('play') + '</button>' :
          '<button class="drag-handle" aria-label="순서 변경">' + svg('reorder') + '</button>');
      row.querySelector('.queue-title > :last-child').textContent = track.title;
      row.querySelector('small').textContent = track.artist;
      app.setCoverElement(row.querySelector('.queue-art'), app.getTrackArtworkData(track, covers, context));
      const input = row.querySelector('input');
      if (input) {
        input.setAttribute('aria-label', track.title + ' 선택');
        input.tabIndex = sheet.classList.contains('editing') ? 0 : -1;
        input.onchange = () => {
          if (input.checked) selected.add(row);
          else selected.delete(row);
          updateSelection();
        };
      } else {
        row.querySelector('.queue-play').onclick = () => app.player.togglePlay();
      }
      row.querySelector('.queue-song').onclick = () => {
        if (current) app.player.togglePlay();
        else if (sheet.classList.contains('editing')) input.click();
        else app.playTrack(track, app.state.queue, Number(row.dataset.queueKey), app.state.playbackContext);
      };
      (current ? rows : upcoming).append(row);
    }
    list.replaceChildren(rows, upcoming);
    updatePlaying(app.state.isPlaying);
    app.updatePlaybackModes();
  }

  function commit(rows, positions = measureRows(upcoming)) {
    if (app.state.queueIndex !== currentIndex || app.state.queue.length !== snapshot.length ||
        snapshot.some((track, index) => track !== app.state.queue[index])) { render(); return; }
    const indices = rows.map(row => Number(row.dataset.queueKey));
    const keep = new Set(rows);
    for (const row of upcoming.children) row.getAnimations().forEach(animation => animation.cancel());
    for (const row of [...upcoming.children]) if (!keep.has(row)) row.remove();
    let next = upcoming.firstElementChild;
    rows.forEach((row, index) => {
      if (row === next) next = next.nextElementSibling;
      else upcoming.insertBefore(row, next);
      row.dataset.queueKey = currentIndex + 1 + index;
    });
    void app.editUpcomingQueue(indices);
    snapshot = app.state.queue.slice();
    animateRows(upcoming, positions, list);
  }
  function editSelection(moveToTop) {
    if (!selected.size) return;
    const rows = [...upcoming.children];
    const remaining = rows.filter(row => !selected.has(row));
    const result = moveToTop ? rows.filter(row => selected.has(row)).concat(remaining) : remaining;
    commit(result);
    clearSelection();
  }
  const cancelDrag = bindReorder(upcoming, list, commit, undefined, '.drag-handle');
  clear.onclick = clearSelection;
  edit.onclick = () => setEditing(!sheet.classList.contains('editing'));
  move.onclick = () => editSelection(true);
  remove.onclick = () => editSelection(false);
  byId('queue-shuffle').onclick = () => app.toggleShuffle();
  byId('queue-repeat').onclick = () => app.toggleRepeat();
  app.player.on('playstate', updatePlaying);

  const timer = byId('queue-timer');
  const options = byId('queue-timer-options');
  const native = window.AuraSoundNative;
  const trackEnd = -1;
  let timeout, labelTimeout, deadline = Number(native?.getSleepTimerDeadline?.()) || 0;
  function showTimer() {
    clearTimeout(labelTimeout);
    const milliseconds = Math.max(0, deadline - Date.now());
    const remaining = Math.ceil(milliseconds / 60000);
    if (remaining && byId('queue-sheet-overlay').classList.contains('active')) {
      labelTimeout = setTimeout(showTimer, milliseconds - (remaining - 1) * 60000 + 1);
    }
    timer.classList.toggle('active', remaining > 0 || deadline === trackEnd);
    timer.querySelector('span').textContent = deadline === trackEnd ? '트랙의 끝' : remaining ? remaining + '분' : '타이머';
  }
  for (const minutes of [5, 10, 15, 30, 45, 60, trackEnd, 0]) {
    const button = document.createElement('button');
    button.textContent = minutes === trackEnd ? '트랙의 끝' : minutes === 60 ? '1시간' : minutes ? minutes + '분' : '타이머 끄기';
    button.onclick = () => {
      clearTimeout(timeout);
      deadline = minutes > 0 ? Date.now() + minutes * 60000 : minutes;
      if (native?.setSleepTimerDeadline) native.setSleepTimerDeadline(deadline);
      else if (minutes > 0) timeout = setTimeout(() => { deadline = 0; app.player.pause(); showTimer(); }, minutes * 60000);
      showTimer();
      app.closeOverlayWithAnimation('queue-timer-overlay');
    };
    options.append(button);
  }
  function syncTimer() {
    if (native?.getSleepTimerDeadline) deadline = Number(native.getSleepTimerDeadline()) || 0;
    showTimer();
  }
  timer.onclick = () => {
    syncTimer();
    options.lastElementChild.hidden = deadline !== trackEnd && deadline <= Date.now();
    byId('queue-timer-overlay').classList.add('active');
  };
  app.player.on('playstate', showTimer);
  return {
    render, syncTimer,
    consumeTrackEnd() {
      if (deadline !== trackEnd) return false;
      deadline = 0;
      app.player.pause();
      showTimer();
      return true;
    },
    open() {
      setEditing(false);
      render();
      byId('queue-sheet-overlay').classList.add('active');
      syncTimer();
    }
  };
}
