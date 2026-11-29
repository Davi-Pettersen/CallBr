'use strict';

const PORT = 7777;
// O STUN só serve para cada PC descobrir o próprio endereço na internet.
const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
const QUALITY = {
  '720p30': { width: 1280, height: 720, fps: 30, bitrate: 2_500_000 },
  '1080p30': { width: 1920, height: 1080, fps: 30, bitrate: 4_000_000 },
  '1080p60': { width: 1920, height: 1080, fps: 60, bitrate: 6_000_000 },
};
const MAX_CHAT_LINES = 300;

const $ = (id) => document.getElementById(id);
const tauri = window.__TAURI__;

let session = null; // tudo o que existe enquanto você está numa sala
let mode = 'join';

// ---------- Entrada ----------

function setMode(next) {
  mode = next === 'host' ? 'host' : 'join';
  for (const tab of document.querySelectorAll('[data-mode]')) {
    tab.classList.toggle('active', tab.dataset.mode === mode);
  }
  $('address-field').hidden = mode === 'host';
  $('address').required = mode === 'join';
  $('submit').textContent = mode === 'host' ? 'Criar sala' : 'Entrar na sala';
  $('lobby-error').textContent = '';
}

for (const tab of document.querySelectorAll('[data-mode]')) {
  tab.addEventListener('click', () => setMode(tab.dataset.mode));
}
// Mude o número quando as regras ou a política mudarem, para pedir o aceite de novo.
const TERMS = '1';
$('accept').checked = localStorage.getItem('accepted') === TERMS;
for (const link of document.querySelectorAll('[data-page]')) {
  link.addEventListener('click', () => {
    tauri?.core.invoke('open_page', { page: link.dataset.page }).catch(console.warn);
  });
}
$('name').value = localStorage.getItem('name') || '';
$('address').value = localStorage.getItem('address') || '';
setMode(localStorage.getItem('mode'));

$('join-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (!name || session || !$('accept').checked) return;
  localStorage.setItem('accepted', TERMS);
  $('submit').disabled = true;
  $('lobby-error').textContent = '';
  try {
    await enter(name, $('password').value);
  } catch (error) {
    leave(error.message || String(error));
  } finally {
    $('submit').disabled = false;
  }
});

async function enter(name, password) {
  const current = (session = {
    name,
    id: null,
    ws: null,
    hosting: mode === 'host',
    invite: null,
    people: new Map(),
    mic: null,
    muted: false,
    screen: null,
    quality: null,
    audio: new AudioContext(),
    timer: null,
  });

  let code = null; // convite pela internet
  let url = null; // ou endereço direto (mesma rede, VPN)
  if (current.hosting) {
    if (!tauri) throw new Error('Criar sala só funciona no aplicativo.');
    showAddresses(await tauri.core.invoke('start_server', { port: PORT, password }));
    url = `ws://127.0.0.1:${PORT}`;
  } else {
    code = parseInviteCode($('address').value);
    if (!code) url = toUrl($('address').value);
  }

  current.mic = await openSavedMic();
  current.muted = !current.mic;
  await connect(current, code ? new RelaySocket(code) : new WebSocket(url), password, Boolean(code));

  localStorage.setItem('name', name);
  localStorage.setItem('mode', mode);
  if (!current.hosting) localStorage.setItem('address', $('address').value.trim());
  else if (session === current) openInvite(current);
}

function toUrl(input) {
  let text = input.trim().replace(/\/+$/, '');
  if (!/^wss?:\/\//i.test(text)) {
    if (!/:\d+$/.test(text)) text += `:${PORT}`;
    text = `ws://${text}`;
  }
  try {
    return new URL(text).href;
  } catch {
    throw new Error('Endereço inválido.');
  }
}

function connect(current, socket, password, byInvite) {
  return new Promise((resolve, reject) => {
    const ws = (current.ws = socket);
    let joined = false;
    const timeout = setTimeout(
      () => fail(byInvite
        ? 'Ninguém respondeu a esse convite. Confira o código e se a sala está aberta.'
        : 'Ninguém respondeu nesse endereço.'),
      byInvite ? 15_000 : 8000,
    );
    function fail(text) {
      clearTimeout(timeout);
      reject(new Error(text));
    }

    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', name: current.name, password }));
    ws.onmessage = (event) => {
      if (session !== current) return;
      const message = JSON.parse(event.data);
      if (message.type === 'error') {
        fail(message.message);
      } else if (message.type === 'welcome') {
        joined = true;
        clearTimeout(timeout);
        onWelcome(message);
        resolve();
      } else {
        handle(message);
      }
    };
    ws.onclose = () => {
      if (!joined) {
        fail(byInvite
          ? 'Não consegui conectar pelo convite. Confira sua internet e se a sala está aberta.'
          : 'Não consegui conectar. Confira o endereço e se a sala está aberta.');
      } else if (session === current) leave('A conexão com a sala caiu.');
    };
  });
}

function leave(reason = '') {
  const current = session;
  if (!current) return;
  setTheater(null);
  if (current.ws) {
    current.ws.onclose = null;
    current.ws.close();
  }
  for (const person of [...current.people.values()]) removePerson(person);
  stopTracks(current.mic);
  stopTracks(current.screen);
  clearInterval(current.timer);
  current.audio.close();
  current.invite?.close();
  if (current.hosting) tauri?.core.invoke('stop_server').catch(console.warn);
  session = null;

  $('messages').replaceChildren();
  $('addresses').replaceChildren();
  $('host-info').hidden = true;
  notice('');
  $('room').hidden = true;
  $('lobby').hidden = false;
  $('lobby-error').textContent = reason;
}

// ---------- Mensagens do servidor ----------

function onWelcome({ id, peers, history }) {
  session.id = id;
  $('lobby').hidden = true;
  $('room').hidden = false;

  const me = addPerson({ id, name: session.name, muted: session.muted });
  if (session.mic) watchMic(session, session.mic);
  listDevices();
  // Quem já estava na sala é que inicia a conexão comigo.
  peers.forEach(addPerson);
  history.forEach(addMessage);

  notice(session.mic ? '' : 'Sem microfone: você entrou só ouvindo.');
  updateControls();
  sendState();
  session.timer = setInterval(updateSpeaking, 150);
  $('message').focus();
}

function handle(message) {
  const person = session.people.get(message.id);
  switch (message.type) {
    case 'peer-joined': {
      const newcomer = addPerson(message);
      openConnection(newcomer, true);
      addNote(`${newcomer.name} entrou na sala`);
      break;
    }
    case 'peer-left':
      if (!person) break;
      removePerson(person);
      addNote(`${person.name} saiu`);
      break;
    case 'state':
      if (!person) break;
      person.muted = message.muted;
      person.sharing = message.sharing;
      if (!person.sharing) removeScreen(person);
      paint(person);
      break;
    case 'signal':
      onSignal(message.from, message.data).catch(console.error);
      break;
    case 'chat':
      addMessage(message);
      break;
  }
}

function send(message) {
  if (session?.ws?.readyState === WebSocket.OPEN) session.ws.send(JSON.stringify(message));
}

function sendState() {
  const me = session.people.get(session.id);
  me.muted = session.muted;
  me.sharing = Boolean(session.screen);
  paint(me);
  send({ type: 'state', muted: me.muted, sharing: me.sharing });
}

// ---------- Pessoas ----------

function addPerson({ id, name, muted = false, sharing = false }) {
  const person = {
    id, name, muted, sharing,
    volume: 1,
    pc: null,
    micSender: null,
    screenSenders: [],
    voice: null,
    source: null,
    meter: null,
    tile: null,
  };

  const isMe = id === session.id;
  person.item = element('li');
  person.status = element('span', 'status');
  const row = element('div', 'who');
  row.append(element('span', 'name', isMe ? `${name} (você)` : name), person.status);
  person.item.append(row);
  if (!isMe) {
    person.item.append(volumeSlider(`Volume de ${name}`, (volume) => {
      person.volume = volume;
      if (person.voice) person.voice.volume = volume;
    }));
  }

  $('people').append(person.item);
  session.people.set(id, person);
  paint(person);
  return person;
}

function removePerson(person) {
  person.pc?.close();
  person.source?.disconnect();
  if (person.voice) person.voice.srcObject = null;
  removeScreen(person);
  person.item.remove();
  session.people.delete(person.id);
}

function paint(person) {
  const notes = [];
  if (person.muted) notes.push('mudo');
  if (person.sharing) notes.push('na tela');
  const link = person.pc?.connectionState;
  if (link === 'failed' || link === 'disconnected') notes.push('sem conexão');
  else if (link === 'new' || link === 'connecting') notes.push('conectando…');
  person.status.textContent = notes.join(' · ');
}

// ---------- Conexão direta entre os PCs (WebRTC) ----------
// Segue o padrão "perfect negotiation": se os dois lados fizerem uma oferta ao
// mesmo tempo, o lado "educado" desiste da sua.

function openConnection(person, initiator) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const active = () => session?.people.get(person.id) === person;
  person.pc = pc;
  person.polite = !initiator;
  person.makingOffer = false;
  person.ignoreOffer = false;
  person.settingAnswer = false;

  pc.onnegotiationneeded = async () => {
    try {
      person.makingOffer = true;
      await pc.setLocalDescription();
      sendSignal(person, { description: pc.localDescription });
    } catch (error) {
      console.error(error);
    } finally {
      person.makingOffer = false;
    }
  };
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) sendSignal(person, { candidate });
  };
  pc.onsignalingstatechange = () => {
    if (pc.signalingState === 'stable' && active()) limitScreen(person);
  };
  pc.onconnectionstatechange = () => {
    if (!active()) return;
    if (pc.connectionState === 'failed') pc.restartIce();
    paint(person);
  };
  pc.ontrack = ({ streams: [stream] }) => {
    if (!stream || !active()) return;
    if (stream.getVideoTracks().length) showScreen(person, stream);
    else playVoice(person, stream);
  };

  if (session.mic) person.micSender = pc.addTrack(session.mic.getAudioTracks()[0], session.mic);
  // Sem microfone, ainda é preciso pedir para receber o áudio do outro.
  else if (initiator) pc.addTransceiver('audio', { direction: 'recvonly' });
  if (session.screen) sendScreen(person);

  paint(person);
  return pc;
}

function sendSignal(person, data) {
  if (session?.people.get(person.id) === person) send({ type: 'signal', to: person.id, data });
}

async function onSignal(from, { description, candidate }) {
  const person = session.people.get(from);
  if (!person) return;
  const pc = person.pc || openConnection(person, false);

  if (description) {
    const ready = !person.makingOffer && (pc.signalingState === 'stable' || person.settingAnswer);
    const collision = description.type === 'offer' && !ready;
    person.ignoreOffer = !person.polite && collision;
    if (person.ignoreOffer) return;

    person.settingAnswer = description.type === 'answer';
    await pc.setRemoteDescription(description);
    person.settingAnswer = false;
    if (description.type === 'offer') {
      await pc.setLocalDescription();
      sendSignal(person, { description: pc.localDescription });
    }
  } else if (candidate) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (error) {
      if (!person.ignoreOffer) throw error;
    }
  }
}

// ---------- Voz ----------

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

// O microfone salvo pode estar desconectado: aí vale o padrão.
async function openSavedMic() {
  const saved = localStorage.getItem('mic');
  return (saved && (await openMic(saved))) || openMic();
}

// Põe um microfone no lugar do atual sem derrubar a call.
function useMic(current, mic) {
  const old = current.mic;
  const [track] = mic.getAudioTracks();
  current.mic = mic;
  if (!old) current.muted = false;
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
  watchVoice(current.people.get(current.id), mic);
  mic.getAudioTracks()[0].onended = () => recoverMic(current, mic);
}

// O microfone em uso sumiu (cabo puxado, fone desligado): passa para outro.
async function recoverMic(current, lost) {
  if (session !== current || current.mic !== lost) return;
  const mic = await openSavedMic();
  if (session !== current || current.mic !== lost) return stopTracks(mic);
  if (mic) {
    useMic(current, mic);
    notice('O microfone foi desconectado. Agora estou usando outro.');
  } else {
    current.mic = null;
    current.muted = true;
    notice('O microfone foi desconectado.');
    updateControls();
    sendState();
  }
}

function playVoice(person, stream) {
  if (!person.voice) {
    person.voice = new Audio();
    applyOutput(person.voice);
  }
  person.voice.volume = person.volume;
  person.voice.srcObject = stream;
  person.voice.play().catch(console.warn);
  watchVoice(person, stream);
}

// Bolinha verde em quem está falando.
function watchVoice(person, stream) {
  person.source?.disconnect();
  person.meter = session.audio.createAnalyser();
  person.meter.fftSize = 512;
  person.source = session.audio.createMediaStreamSource(stream);
  person.source.connect(person.meter);
}

const samples = new Uint8Array(512);

function updateSpeaking() {
  for (const person of session.people.values()) {
    let loudest = 0;
    if (person.meter && !person.muted) {
      person.meter.getByteTimeDomainData(samples);
      for (const sample of samples) loudest = Math.max(loudest, Math.abs(sample - 128));
    }
    person.item.classList.toggle('speaking', loudest > 5);
  }
}

$('mic').addEventListener('click', async () => {
  const current = session;
  if (!current) return;
  if (current.mic) {
    current.muted = !current.muted;
    current.mic.getAudioTracks()[0].enabled = !current.muted;
    updateControls();
    sendState();
    return;
  }
  $('mic').disabled = true;
  const mic = await openSavedMic();
  $('mic').disabled = false;
  if (session !== current) return stopTracks(mic);
  if (!mic) return notice('Não consegui acessar o microfone.');
  notice('');
  useMic(current, mic);
});

// ---------- Escolha de microfone e fone ----------

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  // O campo do microfone mostra o que está em uso de verdade.
  const mic = session?.mic?.choice ?? localStorage.getItem('mic');
  fillDevices($('mic-device'), devices, 'audioinput', mic, 'Microfone');
  fillDevices($('speaker-device'), devices, 'audiooutput', localStorage.getItem('speaker'), 'Saída');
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
  media.setSinkId?.($('speaker-device').value).catch(console.warn);
}

function applyOutputToAll() {
  for (const person of session?.people.values() ?? []) {
    if (person.voice) applyOutput(person.voice);
    if (person.tile) applyOutput(person.tile.querySelector('video'));
  }
}

$('mic-device').addEventListener('change', async () => {
  const current = session;
  if (!current) return;
  const chosen = $('mic-device').value;
  $('mic-device').disabled = true;
  const mic = await openMic(chosen);
  $('mic-device').disabled = false;
  if (session !== current) return stopTracks(mic);
  if (!mic) {
    notice('Não consegui usar esse microfone.');
    return listDevices();
  }
  localStorage.setItem('mic', chosen);
  notice('');
  useMic(current, mic);
});

$('speaker-device').addEventListener('change', () => {
  localStorage.setItem('speaker', $('speaker-device').value);
  applyOutputToAll();
});

navigator.mediaDevices?.addEventListener('devicechange', listDevices);

// ---------- Compartilhamento de tela ----------

$('share').addEventListener('click', () => (session?.screen ? stopShare() : startShare()));

async function startShare() {
  const current = session;
  if (!current) return;
  const quality = QUALITY[$('quality').value];
  const withAudio = $('share-audio').checked;

  $('share').disabled = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { max: quality.width },
        height: { max: quality.height },
        frameRate: { ideal: quality.fps, max: quality.fps },
      },
      // restrictOwnAudio tira do som do PC as vozes que o próprio app toca (evita eco).
      audio: withAudio && {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        restrictOwnAudio: true,
      },
      systemAudio: 'include',
    });
  } catch (error) {
    // NotAllowedError é só a pessoa fechando a janela de escolha.
    if (error.name !== 'NotAllowedError') notice(`Não consegui capturar a tela: ${error.message}`);
    return;
  } finally {
    $('share').disabled = false;
  }
  if (session !== current) return stopTracks(stream);

  const [video] = stream.getVideoTracks();
  if (quality.fps > 30) video.contentHint = 'motion';
  video.onended = () => {
    if (session?.screen === stream) stopShare();
  };
  current.screen = stream;
  current.quality = quality;
  for (const person of current.people.values()) {
    if (person.pc) sendScreen(person);
  }
  notice(withAudio && !stream.getAudioTracks().length
    ? 'A tela está sendo enviada sem som. Para ter som, escolha a tela inteira e marque a opção de áudio.'
    : '');
  updateControls();
  sendState();
}

function stopShare() {
  stopTracks(session.screen);
  session.screen = null;
  for (const person of session.people.values()) {
    for (const sender of person.screenSenders) person.pc.removeTrack(sender);
    person.screenSenders = [];
  }
  notice('');
  updateControls();
  sendState();
}

function sendScreen(person) {
  for (const track of session.screen.getTracks()) {
    const sender = person.pc.addTrack(track, session.screen);
    person.screenSenders.push(sender);
    if (track.kind === 'video') preferH264(person.pc, sender);
  }
}

// H.264 costuma usar a placa de vídeo, o que pesa bem menos durante um jogo.
function preferH264(pc, sender) {
  const transceiver = pc.getTransceivers().find((item) => item.sender === sender);
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
  if (!transceiver?.setCodecPreferences || !codecs) return;
  const rank = (codec) => (codec.mimeType.toLowerCase() === 'video/h264' ? 0 : 1);
  try {
    transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
  } catch (error) {
    console.warn(error);
  }
}

async function limitScreen(person) {
  for (const sender of person.screenSenders) {
    if (sender.track?.kind !== 'video') continue;
    const parameters = sender.getParameters();
    if (!parameters.encodings?.length) continue;
    parameters.encodings[0].maxBitrate = session.quality.bitrate;
    parameters.encodings[0].maxFramerate = session.quality.fps;
    await sender.setParameters(parameters).catch(console.warn);
  }
}

function showScreen(person, stream) {
  if (!person.tile) {
    const tile = element('figure', 'tile');
    const video = element('video');
    video.autoplay = true;
    video.playsInline = true;
    applyOutput(video);
    const expand = element('button', 'expand', 'Tela cheia');
    expand.type = 'button';
    const toggle = () => setTheater(tile.classList.contains('focused') ? null : tile);
    expand.addEventListener('click', toggle);
    video.addEventListener('dblclick', toggle);

    const caption = element('figcaption');
    caption.append(
      element('span', '', `Tela de ${person.name}`),
      volumeSlider(`Volume da tela de ${person.name}`, (volume) => (video.volume = volume)),
      expand,
    );
    tile.append(video, caption);
    $('stage').append(tile);
    person.tile = tile;
  }
  const video = person.tile.querySelector('video');
  if (video.srcObject !== stream) {
    video.srcObject = stream;
    video.play().catch(console.warn);
    // Garante que a tela some mesmo se o aviso de "parei" chegar antes do vídeo.
    stream.onremovetrack = () => {
      if (!stream.getVideoTracks().length && video.srcObject === stream) removeScreen(person);
    };
  }
  $('stage').hidden = false;
}

function removeScreen(person) {
  if (!person.tile) return;
  if (person.tile.classList.contains('focused')) setTheater(null);
  person.tile.querySelector('video').srcObject = null;
  person.tile.remove();
  person.tile = null;
  $('stage').hidden = !$('stage').childElementCount;
}

function setTheater(focused) {
  const was = document.body.classList.contains('theater');
  for (const tile of $('stage').children) {
    tile.classList.toggle('focused', tile === focused);
    tile.querySelector('.expand').textContent = tile === focused ? 'Sair da tela cheia' : 'Tela cheia';
  }
  document.body.classList.toggle('theater', Boolean(focused));
  if (was !== Boolean(focused)) {
    tauri?.window.getCurrentWindow().setFullscreen(Boolean(focused)).catch(console.warn);
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setTheater(null);
});

// ---------- Chat e interface ----------

$('chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('message').value.trim();
  if (!text) return;
  send({ type: 'chat', text });
  $('message').value = '';
});

$('leave').addEventListener('click', () => leave());

function addMessage({ name, text, at }) {
  const time = new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const item = element('li');
  item.append(element('strong', '', name), element('time', '', time), element('div', '', text));
  appendToChat(item);
}

function addNote(text) {
  appendToChat(element('li', 'note', text));
}

function appendToChat(item) {
  const list = $('messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.append(item);
  if (list.childElementCount > MAX_CHAT_LINES) list.firstElementChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
}

function updateControls() {
  const sharing = Boolean(session.screen);
  $('mic').textContent = !session.mic ? 'Ativar microfone' : session.muted ? 'Desmutar microfone' : 'Mutar microfone';
  $('mic').classList.toggle('off', session.muted);
  $('share').textContent = sharing ? 'Parar de compartilhar' : 'Compartilhar tela';
  $('share').classList.toggle('live', sharing);
  $('quality').disabled = sharing;
  $('share-audio').disabled = sharing;
}

function showAddresses(addresses) {
  $('addresses').replaceChildren(...addresses.map(({ name, ip }) => {
    const button = element('button', 'address');
    button.type = 'button';
    button.append(element('strong', '', ip), element('small', '', name));
    button.addEventListener('click', () => copy(ip, `Endereço copiado: ${ip}`));
    const item = element('li');
    item.append(button);
    return item;
  }));
  $('host-info').hidden = false;
}

function copy(text, done) {
  navigator.clipboard.writeText(text).then(() => notice(done), console.warn);
}

// ---------- Convite pela internet (quem criou a sala) ----------

// O código fica salvo: os amigos usam o mesmo da próxima vez.
function openInvite(current) {
  const code = parseInviteCode(localStorage.getItem('invite') ?? '') ?? newInviteCode();
  localStorage.setItem('invite', code);
  showInvite(null, 'Criando convite…');
  current.invite = hostInvite(code, `ws://127.0.0.1:${PORT}`, (online) => {
    if (session === current) showInvite(online ? code : null, 'Sem internet. Tentando de novo…');
  });
}

function showInvite(code, waiting) {
  $('invite').textContent = code ?? waiting;
  $('invite').disabled = !code;
}

$('invite').addEventListener('click', () => copy($('invite').textContent, 'Convite copiado.'));

$('new-invite').addEventListener('click', () => {
  if (!session?.invite) return;
  session.invite.close();
  localStorage.removeItem('invite');
  openInvite(session);
  notice('Código trocado. Quem usava o antigo precisa do novo.');
});

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function volumeSlider(label, onChange) {
  const slider = element('input');
  slider.type = 'range';
  slider.min = 0;
  slider.max = 1;
  slider.step = 0.05;
  slider.value = 1;
  slider.title = label;
  slider.setAttribute('aria-label', label);
  slider.addEventListener('input', () => onChange(Number(slider.value)));
  return slider;
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}
