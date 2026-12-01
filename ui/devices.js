'use strict';

// Microfone e fone: escolha, troca no meio da call e reconexão automática.

const MIC_CHECK_MS = 1500;

// deviceId vazio é o microfone padrão do Windows.
async function openMic(deviceId = '') {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (deviceId) audio.deviceId = { exact: deviceId };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    stream.choice = deviceId;
    return stream;
  } catch (error) {
    console.warn(error);
    return null;
  }
}

// O microfone escolhido pode estar desconectado: aí vale o padrão (marcado como
// reserva, para voltarmos ao escolhido quando ele reaparecer).
async function openSavedMic() {
  const saved = localStorage.getItem('mic');
  if (!saved) return openMic();
  const exact = await openMic(saved);
  if (exact) return exact;
  const fallback = await openMic();
  if (fallback) fallback.fallback = true;
  return fallback;
}

// Põe um microfone no lugar do atual sem derrubar a call.
function useMic(current, mic, { restoreMute = false } = {}) {
  const old = current.mic;
  const [track] = mic.getAudioTracks();
  current.mic = mic;
  if (!old) current.muted = restoreMute ? Boolean(current.mutedBeforeLoss) : false;
  track.enabled = !current.muted;
  for (const person of current.people.values()) {
    if (person.micSender) person.micSender.replaceTrack(track).catch(console.warn);
    else if (person.pc) person.micSender = person.pc.addTrack(track, mic);
  }
  stopTracks(old);
  watchMic(current, mic);
  updateControls();
  sendState();
  listDevices();
}

function watchMic(current, mic) {
  const me = current.people.get(current.id);
  if (me) watchVoice(me, mic);
  const track = mic.getAudioTracks()[0];
  current.micMutedAt = 0;
  track.onended = () => {
    if (current.mic === mic) reconnectMic(current);
  };
  // Alguns aparelhos só ficam "mudos" quando desconectados, sem encerrar a trilha.
  track.onmute = () => {
    current.micMutedAt = Date.now();
  };
  track.onunmute = () => {
    current.micMutedAt = 0;
  };
}

function startMicWatch(current) {
  current.micTimer = setInterval(() => checkMic(current), MIC_CHECK_MS);
}

function stopMicWatch(current) {
  clearInterval(current.micTimer);
}

function checkMic(current) {
  if (session !== current) return;
  const track = current.mic?.getAudioTracks()[0];
  if (track) {
    const stuck = track.muted && current.micMutedAt && Date.now() - current.micMutedAt > 2500;
    if (track.readyState === 'ended' || stuck) reconnectMic(current);
  } else if (current.micLost) {
    reconnectMic(current);
  }
}

// O microfone em uso sumiu (cabo puxado, fone desligado): procura outro e, se
// não houver nenhum, continua tentando a cada poucos segundos.
async function reconnectMic(current) {
  if (current.recovering) return;
  current.recovering = true;
  try {
    if (!current.micLost) {
      current.micLost = true;
      current.mutedBeforeLoss = current.muted;
      toast('Microfone desconectado. Procurando outro…', 'warn');
    }
    const mic = await openSavedMic();
    if (session !== current) return stopTracks(mic);
    if (!mic) {
      if (current.mic) {
        stopTracks(current.mic);
        current.mic = null;
        current.muted = true;
        updateControls();
        sendState();
      }
      return;
    }
    const hadMic = Boolean(current.mic);
    useMic(current, mic, { restoreMute: !hadMic });
    current.micLost = false;
    toast('Microfone reconectado.', 'ok');
  } finally {
    current.recovering = false;
  }
}

// ---------- Lista de aparelhos ----------

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  // O campo do microfone mostra o que está em uso de verdade.
  const mic = session?.mic?.choice ?? localStorage.getItem('mic');
  fillDevices(document.getElementById('mic-device'), devices, 'audioinput', mic, 'Microfone');
  fillDevices(document.getElementById('speaker-device'), devices, 'audiooutput', localStorage.getItem('speaker'), 'Saída');
  if (session) {
    session.defaultMicLabel = devices.find((d) => d.kind === 'audioinput' && d.deviceId === 'default')?.label ?? '';
  }
  applyOutputToAll();
}

function fillDevices(select, devices, kind, chosen, unnamed) {
  // "default" e "communications" são apelidos de aparelhos que já estão na lista.
  const found = devices.filter((device) =>
    device.kind === kind && !['', 'default', 'communications'].includes(device.deviceId));
  select.replaceChildren(
    new Option('Padrão do Windows', ''),
    ...found.map((device, index) => new Option(device.label || `${unnamed} ${index + 1}`, device.deviceId)),
  );
  // Aparelho desconectado aparece como padrão, mas a escolha continua guardada.
  select.value = found.some((device) => device.deviceId === chosen) ? chosen : '';
}

// Vale para as vozes e para o som das telas.
function applyOutput(media) {
  media.setSinkId?.(document.getElementById('speaker-device').value).catch(console.warn);
}

function applyOutputToAll() {
  if (!session) return;
  for (const person of session.people.values()) {
    if (person.voice) applyOutput(person.voice);
    if (person.tile) applyOutput(person.tile.querySelector('video'));
  }
  applyContextOutput(session.audio);
}

// ---------- Mudanças de aparelho ----------

let deviceTimer = null;

async function onDevicesChanged() {
  await listDevices();
  const current = session;
  if (!current) return;
  if (current.micLost) return reconnectMic(current);
  if (!current.mic) return;
  const saved = localStorage.getItem('mic') || '';
  const choice = current.mic.choice ?? '';
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const present = devices.some((device) => device.kind === 'audioinput' && device.deviceId === saved);
  if (saved && choice !== saved && present) {
    // O microfone escolhido voltou.
    const mic = await openMic(saved);
    if (session !== current) return stopTracks(mic);
    if (mic) {
      useMic(current, mic);
      toast('Voltei para o microfone que você escolheu.', 'ok');
    }
  } else if (!saved && choice === '') {
    // Usando o padrão do Windows: acompanha quando o padrão muda (fone ligado, por exemplo).
    const label = current.defaultMicLabel;
    if (current.lastDefaultMic && label && label !== current.lastDefaultMic) {
      const mic = await openMic();
      if (session !== current) return stopTracks(mic);
      if (mic) {
        useMic(current, mic);
        toast('O microfone padrão do Windows mudou. Usando o novo.', 'ok');
      }
    }
    current.lastDefaultMic = label;
  }
}

navigator.mediaDevices?.addEventListener('devicechange', () => {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(onDevicesChanged, 500);
});

document.getElementById('mic-device').addEventListener('change', async () => {
  const current = session;
  if (!current) return;
  const select = document.getElementById('mic-device');
  const chosen = select.value;
  select.disabled = true;
  const mic = await openMic(chosen);
  select.disabled = false;
  if (session !== current) return stopTracks(mic);
  if (!mic) {
    toast('Não consegui usar esse microfone.', 'warn');
    return listDevices();
  }
  localStorage.setItem('mic', chosen);
  current.micLost = false;
  useMic(current, mic);
});

document.getElementById('speaker-device').addEventListener('change', () => {
  localStorage.setItem('speaker', document.getElementById('speaker-device').value);
  applyOutputToAll();
});
