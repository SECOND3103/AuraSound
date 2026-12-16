function iconFor({ kind, speaker, name }, tablet) {
  if (!kind) return tablet ? 'tablet' : 'phone';
  if (speaker || kind === 'speaker' || /sound[ -]?bar|speaker|사운드바|스피커|homepod|sonos|flip [0-9]|boombox/i.test(name)) return 'speaker';
  return 'headset';
}

export function bindOutputs(app) {
  const byId = id => document.getElementById(id);
  const native = window.AuraSoundNative?.requestAudioOutput ? window.AuraSoundNative : null;
  const media = navigator.mediaDevices;
  const audio = app.player.element;
  const sheet = byId('connect-overlay');
  const list = byId('connect-routes');
  const system = byId('connect-system');
  const bluetooth = byId('connect-bluetooth');
  const status = byId('connect-status');
  const volume = byId('volume-bar');
  const speakerVolume = byId('connect-volume').querySelector('input');
  const wave = sheet.querySelector('.connect-wave');
  const showPlayback = playing => wave.classList.toggle('wave-running', playing);
  showPlayback(app.state.isPlaying);
  app.player.on('playstate', showPlayback);
  const syncVolume = () => {
    speakerVolume.value = volume.value;
    speakerVolume.style.setProperty('--level', volume.value + '%');
  };
  speakerVolume.addEventListener('input', () => {
    volume.value = speakerVolume.value;
    volume.dispatchEvent(new Event('input'));
  });
  volume.addEventListener('input', syncVolume);

  function update(kind, name, canSwitch, { routes = [], tablet, speaker, failed } = {}) {
    const local = native ? (tablet ? '이 태블릿' : '이 휴대폰') : '이 기기';
    const active = name || (kind === 'bluetooth' ? 'Bluetooth 오디오' : local);
    const icon = iconFor({ kind, speaker, name }, tablet);
    const bt = kind === 'bluetooth';
    byId('mini-player').classList.toggle('has-headphones', !!kind);
    byId('mini-output-name').textContent = active;
    byId('mini-output-symbol').querySelector('use').setAttribute('href', bt ? '#icon-bt' : '#icon-' + icon);
    byId('full-output-name').textContent = kind ? active : '';
    const queueOutput = byId('queue-output');
    queueOutput.hidden = !kind;
    queueOutput.querySelector('span').textContent = kind ? active : '';
    queueOutput.querySelector('use').setAttribute('href', '#icon-' + icon);
    for (const id of ['mini-output', 'btn-full-output']) {
      const button = byId(id);
      button.querySelector('use').setAttribute('href', kind ? '#icon-' + icon : '#icon-output');
      button.setAttribute('aria-label', active + ' · 오디오 출력 변경');
    }
    byId('connect-name').textContent = active;
    byId('connect-via').hidden = !bt;
    byId('connect-via').querySelector('span').textContent = local;
    sheet.querySelector('.connect-icon use').setAttribute('href', '#icon-' + icon);
    byId('connect-volume').hidden = icon !== 'speaker';
    syncVolume();
    bluetooth.hidden = !native?.openBluetoothSettings;
    bluetooth.classList.toggle('connected', bt);
    bluetooth.querySelector('span').textContent = bt ? 'Bluetooth' : 'Bluetooth 기기 찾기';
    system.hidden = !!native || !canSwitch;
    list.replaceChildren();
    for (const route of routes) {
      const button = document.createElement('button');
      button.type = 'button';
      button.innerHTML = '<svg aria-hidden="true"><use/></svg><span></span>';
      button.querySelector('use').setAttribute('href', '#icon-' + iconFor(route, tablet));
      button.querySelector('span').textContent = route.name || local;
      if (route.kind === 'bluetooth') {
        const sub = document.createElement('small');
        sub.innerHTML = '<svg aria-hidden="true"><use href="#icon-bt"/></svg> Bluetooth';
        button.lastElementChild.append(sub);
      }
      button.onclick = () => native ? native.selectAudioOutput(route.id) : selectWeb(route.id);
      list.append(button);
    }
    status.textContent = failed ? '출력 기기를 변경할 수 없습니다. 연결 상태를 확인해 주세요.'
      : !native && !routes.length && !canSwitch ? '기기 설정에서 오디오 출력을 변경할 수 있습니다.' : '';
    app.safeApplyMarquee();
  }

  const webKind = device => /headphone|headset|이어폰|buds/i.test(device.label) ? 'wired' : 'speaker';

  async function refreshWeb() {
    if (!audio?.setSinkId || !media?.enumerateDevices) return;
    try {
      const devices = (await media.enumerateDevices()).filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'communications');
      const selected = devices.find(d => d.deviceId === audio.sinkId && d.deviceId !== 'default');
      if (!selected && audio.sinkId) await audio.setSinkId('');
      const routes = devices.filter(d => d !== selected && d.deviceId !== 'default' && d.label)
        .map(d => ({ id: d.deviceId, name: d.label, kind: webKind(d) }));
      if (selected) routes.unshift({ id: '', kind: '' });
      update(selected ? webKind(selected) : '',
        selected?.label, !!media.selectAudioOutput, { routes });
    } catch {
      status.textContent = '기기 설정에서 오디오 출력을 확인해 주세요.';
    }
  }

  async function selectWeb(id) {
    try {
      if (id === undefined) id = (await media.selectAudioOutput()).deviceId;
      await audio.setSinkId(id);
      await refreshWeb();
    } catch (error) {
      if (error.name !== 'AbortError') status.textContent = '출력 기기를 변경할 수 없습니다.';
    }
  }

  function open() {
    sheet.classList.add('active');
    syncVolume();
    app.safeApplyMarquee();
    if (native) native.requestAudioOutput();
    else refreshWeb();
  }
  byId('mini-output').onclick = byId('btn-full-output').onclick = open;
  if (!native) system.onclick = () => selectWeb();
  bluetooth.onclick = () => native.openBluetoothSettings();
  if (!native) media?.addEventListener('devicechange', refreshWeb);
  update('', '', false);
  return {
    update,
    track(track) {
      byId('connect-track').textContent = [track.title, track.artist].filter(Boolean).join(' – ');
    }
  };
}
