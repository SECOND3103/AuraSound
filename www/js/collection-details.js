export function openCollectionDetails(app, { name, description = '', title = '이름 및 세부 정보', nameLabel = '이름', showDescription = true, drawCover, editCover, extraFields = '', save, deleteLabel, remove }) {
  const dialog = document.getElementById('collection-details');
  if (dialog.open) return;
  const form = dialog.querySelector('form');
  const nameField = form.elements.namedItem('name');
  form.querySelector('h2').textContent = title;
  nameField.setAttribute('aria-label', nameLabel);
  nameField.placeholder = nameLabel;
  nameField.value = name;
  const descriptionField = form.elements.namedItem('description');
  descriptionField.hidden = descriptionField.disabled = !showDescription;
  form.querySelector('.details-cover').disabled = !editCover;
  form.elements.namedItem('description').value = description;
  form.querySelector('.details-extra').innerHTML = extraFields;
  const paint = () => drawCover(form.querySelector('.details-art'));
  paint();
  const error = form.querySelector('.details-error');
  error.hidden = true;
  const saveButton = form.querySelector('[data-details=save]');
  const removeButton = form.querySelector('[data-details=delete]');
  removeButton.hidden = !remove;
  removeButton.querySelector('span').textContent = deleteLabel || '';
  const values = () => Object.fromEntries(new FormData(form));
  const original = JSON.stringify(values());
  let busy = false;
  const update = () => { saveButton.disabled = busy || !nameField.value.trim() || JSON.stringify(values()) === original; };
  update();
  const lifetime = new AbortController();
  const options = { signal: lifetime.signal };
  let closing = false;
  const close = async () => {
    if (busy || closing) return;
    closing = true;
    dialog.classList.add('is-closing');
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await Promise.allSettled(form.getAnimations().map(animation => animation.finished));
    }
    lifetime.abort();
    app.closeCollectionDetails = null;
    dialog.close();
    dialog.classList.remove('is-closing');
  };
  const viewport = window.visualViewport;
  const position = () => {
    dialog.style.setProperty('--details-height', (viewport?.height ?? innerHeight) + 'px');
    dialog.style.setProperty('--details-top', (viewport?.offsetTop ?? 0) + 'px');
  };
  viewport?.addEventListener('resize', position, options);
  viewport?.addEventListener('scroll', position, options);
  window.addEventListener('resize', position, options);
  position();
  app.closeCollectionDetails = close;
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); }, options);
  let backdropPointer = null;
  dialog.addEventListener('pointerdown', event => {
    if (event.target === dialog) {
      backdropPointer = event.pointerId;
      dialog.setPointerCapture(backdropPointer);
    }
  }, options);
  dialog.addEventListener('pointerup', event => { if (backdropPointer === event.pointerId) close(); }, options);
  dialog.addEventListener('pointercancel', () => { backdropPointer = null; }, options);
  form.querySelector('[data-details=cancel]').addEventListener('click', close, options);
  removeButton.addEventListener('click', async () => { if (!busy && !closing && remove) { await close(); remove(); } }, options);
  form.querySelector('.details-cover').addEventListener('click', () => {
    if (busy || closing || !editCover) return;
    editCover();
    const editor = document.getElementById('collection-cover-editor');
    if (editor.open) editor.addEventListener('close', paint, { ...options, once: true });
  }, options);
  form.addEventListener('input', update, options);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (closing || saveButton.disabled) return;
    busy = true;
    form.inert = true;
    update();
    try {
      const data = values();
      await save({ ...data, name: data.name.trim(), description: data.description?.trim() || '' });
      busy = false;
      close();
    } catch (failure) {
      error.textContent = failure.message || '변경 사항을 저장하지 못했습니다.';
      error.hidden = false;
    } finally {
      busy = false;
      form.inert = false;
      update();
    }
  }, options);
  dialog.showModal();
  form.querySelector('.details-content').scrollTop = 0;
  nameField.focus({ preventScroll: true });
  nameField.select();
}
