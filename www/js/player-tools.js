import { openPlaylistPicker } from './collection-creation.js';

async function share(text) {
  try {
    if (window.AuraSoundNative?.shareText) window.AuraSoundNative.shareText(text);
    else if (navigator.share) await navigator.share({ text });
    else {
      await navigator.clipboard.writeText(text);
      alert('클립보드에 복사했습니다.');
    }
  } catch (error) {
    if (error.name !== 'AbortError') alert('공유할 수 없습니다.');
  }
}

function bindMiniSwipe(app) {
  const body = document.getElementById('mini-player-clickable');
  const text = body.querySelector('.mini-info');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let drag,
    suppress = false;
  body.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    suppress = false;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    body.setPointerCapture(event.pointerId);
  });
  body.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    if (Math.max(Math.abs(x), Math.abs(y)) < 8) return;
    suppress = true;
    drag.axis ??= Math.abs(x) > Math.abs(y) ? 'x' : 'y';
    if (drag.axis === 'x' && !reduced.matches) {
      text.style.transform = 'translateX(' + Math.max(-60, Math.min(60, x * 0.55)) + 'px)';
    }
  });
  function release(event) {
    if (drag?.id !== event.pointerId) return;
    const { x, y, axis } = drag;
    drag = null;
    const from = text.style.transform;
    text.style.transform = '';
    if (event.type !== 'pointerup') return;
    const dx = event.clientX - x;
    const moved = axis === 'x' && Math.abs(dx) >= Math.min(56, body.clientWidth * 0.26);
    if (moved) {
      if (dx < 0) app.playNext(true);
      else app.playPrev();
    }
    if (axis === 'y' && y - event.clientY > 40) app.openFullPlayer();
    if (from && !reduced.matches)
      text.animate(
        [
          { transform: moved ? 'translateX(' + -Math.sign(dx) * 42 + 'px)' : from, opacity: moved ? 0.15 : 1 },
          { transform: 'translateX(0)', opacity: 1 }
        ],
        { duration: 210, easing: 'ease-out' }
      );
  }
  body.addEventListener('pointerup', release);
  body.addEventListener('lostpointercapture', release);
  body.addEventListener(
    'click',
    (event) => {
      if (suppress && event.detail) event.stopImmediatePropagation();
    },
    true
  );
}

export function createDockMotion(full, layout) {
  const shell = document.getElementById('playback-shell');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let progress = 0;
  let frame;
  let travel;

  function paint(value, blend = 0) {
    progress = value;
    shell.style.setProperty('--dock-progress', value);
    shell.style.setProperty('--dock-blend', blend);
    shell.classList.add('dock-motion');
  }

  function reset() {
    cancelAnimationFrame(frame);
    progress = 0;
    travel = null;
    shell.classList.remove('dock-motion');
    shell.style.removeProperty('--dock-progress');
    shell.style.removeProperty('--dock-blend');
  }

  return {
    get enabled() {
      return layout.matches && !full.classList.contains('player-expanded');
    },
    reset,
    drag(distance) {
      cancelAnimationFrame(frame);
      if (!travel) {
        const style = getComputedStyle(full);
        travel = Math.max(
          1,
          full.clientHeight -
            parseFloat(style.getPropertyValue('--dock-height')) -
            parseFloat(style.getPropertyValue('--dock-bottom'))
        );
      }
      paint(Math.min(1, distance / travel));
    },
    settle(close, duration, done) {
      cancelAnimationFrame(frame);
      const start = progress;
      const target = close ? 1 : 0;
      const began = performance.now();
      const ms = reduced.matches ? 0 : duration * (0.55 + 0.45 * Math.abs(target - start));
      function step(now) {
        const t = ms ? Math.min(1, Math.max(0, now - began) / ms) : 1;
        if (t === 1) {
          reset();
          done?.();
          return;
        }
        const eased = 1 - (1 - t) ** 3;
        paint(start + (target - start) * eased, close ? Math.max(0, (eased - 0.6) / 0.4) : 0);
        frame = requestAnimationFrame(step);
      }
      step(began);
    }
  };
}

export function bindPlayerDismiss(full, dock, close) {
  let gesture = null;
  let returnTimer;
  const isOpen = () => full.classList.contains('active') && !full.classList.contains('is-dismissing');

  function reset() {
    const dragging = gesture?.dragging;
    gesture = null;
    if (!dragging && !returnTimer) return;
    clearTimeout(returnTimer);
    returnTimer = null;
    full.classList.remove('is-dragging');
    if (full.classList.contains('is-dismissing')) return;
    dock.reset();
    full.style.transition = '';
    full.style.transform = '';
    full.style.opacity = '1';
  }

  function start(event, point, kind, id) {
    if (gesture || !isOpen() || full.scrollTop > 0 || event.target.closest('input, button, select, textarea, a')) return;
    gesture = { kind, id, x: point.clientX, y: point.clientY, dragging: false };
  }

  function move(event, point) {
    if (!isOpen() || full.scrollTop > 0 || !event.cancelable) {
      reset();
      return;
    }
    const dy = point.clientY - gesture.y;
    if (!gesture.dragging) {
      const dx = Math.abs(point.clientX - gesture.x);
      if (Math.max(dx, Math.abs(dy)) < 8) return;
      // Once native scrolling wins, reversing direction must not start a dismiss drag.
      if (dy <= dx) {
        gesture = null;
        return;
      }
      clearTimeout(returnTimer);
      returnTimer = null;
      gesture.dragging = true;
      full.classList.remove('is-opening');
      full.classList.add('is-dragging');
    }
    event.preventDefault();
    const distance = Math.max(0, dy);
    if (dock.enabled) {
      dock.drag(distance);
    } else {
      full.style.transition = 'none';
      full.style.transform = 'translate3d(0, ' + distance + 'px, 0)';
      full.style.opacity = String(Math.max(0.35, 1 - distance / 420));
    }
  }

  function finish(point) {
    const { dragging, y } = gesture;
    gesture = null;
    if (!dragging) return;
    full.classList.remove('is-dragging');
    if (!isOpen()) return;
    const distance = point.clientY - y;
    if (distance > 100 || distance > full.clientHeight * 0.18) {
      close();
    } else if (dock.enabled) {
      dock.settle(false, 240);
    } else {
      full.style.transition = 'transform .28s cubic-bezier(.32,.72,0,1), opacity .24s ease';
      full.style.transform = '';
      full.style.opacity = '1';
      returnTimer = setTimeout(() => {
        full.style.transition = '';
        returnTimer = null;
      }, 290);
    }
  }

  full.addEventListener('touchstart', event => {
    if (event.touches.length !== 1) return reset();
    const point = event.touches[0];
    start(event, point, 'touch', point.identifier);
  }, { passive: true });
  full.addEventListener('touchmove', event => {
    if (gesture?.kind !== 'touch') return;
    if (event.touches.length !== 1 || event.touches[0].identifier !== gesture.id) return reset();
    move(event, event.touches[0]);
  }, { passive: false });
  full.addEventListener('touchend', event => {
    if (gesture?.kind !== 'touch') return;
    const point = Array.from(event.changedTouches).find(t => t.identifier === gesture.id);
    if (point) finish(point);
    else reset();
  }, { passive: true });
  full.addEventListener('touchcancel', reset, { passive: true });

  full.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch' || !event.isPrimary || event.button !== 0) return;
    start(event, event, 'pointer', event.pointerId);
    if (gesture?.kind !== 'pointer' || gesture.id !== event.pointerId) return;
    try {
      full.setPointerCapture(event.pointerId);
    } catch {
      reset();
    }
  });
  const matchesPointer = event => gesture?.kind === 'pointer' && gesture.id === event.pointerId;
  full.addEventListener('pointermove', event => {
    if (matchesPointer(event)) move(event, event);
  });
  full.addEventListener('pointerup', event => {
    if (matchesPointer(event)) finish(event);
  });
  full.addEventListener('lostpointercapture', event => {
    if (matchesPointer(event)) reset();
  });
  full.addEventListener('pointercancel', event => {
    if (matchesPointer(event)) reset();
  });
  window.addEventListener('blur', reset);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) reset();
  });
  return reset;
}

export function bindPlayerTools(app) {
  bindMiniSwipe(app);
  const label = () => {
    const track = app.getCurrentTrack();
    return [track?.title, track?.artist].filter(Boolean).join(' — ');
  };
  for (const button of document.querySelectorAll('.save-track')) {
    button.onclick = () => {
      const track = app.getCurrentTrack();
      if (track) openPlaylistPicker(app, [track.id]);
    };
  }
  document.getElementById('btn-full-share').onclick = () => share(label());
}
