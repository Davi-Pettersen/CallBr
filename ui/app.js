'use strict';

const PORT = 7777;
// O STUN só serve para cada PC descobrir o próprio endereço na internet.
const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
const QUALITY = {
  '720p30': { width: 1280, height: 720, fps: 30, bitrate: 2_500_000 },
  '1080p30': { width: 1920, height: 1080, fps: 30, bitrate: 4_000_000 },
  '1080p60': { width: 1920, height: 1080, fps: 60, bitrate: 6_000_000 },
};
const MAX_CHAT_LINES = 1500;
// Mude o número quando as regras ou a política mudarem, para pedir o aceite de novo.
const TERMS = '2';

const $ = (id) => document.getElementById(id);
const tauri = window.__TAURI__;

let session = null; // tudo o que existe enquanto você está num servidor ou sala
let profile = null;

// ---------- Utilidades de tela ----------

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    // A política de segurança do app não aceita o atributo style em texto.
    else if (key === 'style') for (const [name, text] of Object.entries(value)) node.style.setProperty(name, text);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child != null && child !== false) node.append(child);
  return node;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function setIcon(button, name) {
  button.querySelector('use').setAttribute('href', `#i-${name}`);
}

function toast(text, kind = 'info') {
  if (!text) return;
  const list = $('toasts');
  const item = h('div', { class: `toast ${kind}` }, icon(kind === 'ok' ? 'check' : 'bell'), h('span', { text }));
  list.append(item);
  while (list.children.length > 4) list.firstElementChild.remove();
  setTimeout(() => {
    item.classList.add('out');
    setTimeout(() => item.remove(), 250);
  }, kind === 'error' ? 6500 : 4200);
}

function copy(text, done) {
  navigator.clipboard.writeText(text).then(() => toast(done, 'ok'), console.warn);
}

function volumeSlider(label, onChange, value = 1) {
  const slider = h('input', { type: 'range', min: 0, max: 1, step: 0.05, title: label, 'aria-label': label });
  slider.value = value;
  slider.addEventListener('input', () => onChange(Number(slider.value)));
  return slider;
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

// ---------- Páginas das regras ----------

for (const link of document.querySelectorAll('[data-page]')) {
  link.addEventListener('click', () => {
    tauri?.core.invoke('open_page', { page: link.dataset.page }).catch(console.warn);
  });
}
for (const close of document.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => close.closest('dialog').close());
}

// ---------- Entrada ----------

function setTab(name) {
  localStorage.setItem('tab', name);
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
  $('join-form').hidden = name !== 'join';
  $('host-form').hidden = name !== 'host';
  $('fixed-pane').hidden = name !== 'fixed';
  $('lobby-error').textContent = '';
}

for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => setTab(tab.dataset.tab));

function lobbyError(text) {
  $('lobby-error').textContent = text;
}

function renderProfileCard() {
  $('profile-name').textContent = profile?.name ?? 'Crie seu perfil';
  $('profile-avatar').replaceChildren(avatar(profile, profile?.name ?? '?', 56));
}

function renderFriends() {
  const friends = recentFriends(6);
  $('friends').replaceChildren(...friends.map((friend) => h('li', {},
    avatar(friend, friend.name, 28), h('span', { text: friend.name }), h('small', { text: ago(friend.seen) }))));
  $('friends-empty').hidden = friends.length > 0;
}

function renderHubs() {
  const hubs = loadHubs().sort((a, b) => (b.used ?? 0) - (a.used ?? 0));
  $('hubs').replaceChildren(...hubs.map((hub) => {
    const password = h('input', { type: 'password', placeholder: 'Senha', 'aria-label': `Senha de ${hub.name}` });
    const sub = hub.mine
      ? `Seu servidor · ${hub.rooms?.length ?? 1} ${hub.rooms?.length === 1 ? 'sala' : 'salas'}`
      : 'Servidor de um amigo';
    return h('li', {},
      imageMark(hub.image, icon('server')),
      h('div', { class: 'hub-info' }, h('strong', { text: hub.name }), h('small', { text: sub })),
      h('div', { class: 'hub-actions' },
        hub.sealed ? null : password,
        h('button', { type: 'button', class: 'btn small primary', text: hub.mine ? 'Abrir' : 'Entrar',
          onclick: () => openHub(hub, password.value) }),
        h('button', { type: 'button', class: 'icon-btn danger', 'aria-label': `Remover ${hub.name}`, title: 'Remover da lista',
          onclick: () => {
            removeHub(hub.code);
            // O chat guardado deste servidor também é apagado.
            if (hub.storeId) tauri?.core.invoke('forget_history', { key: hub.storeId }).catch(console.warn);
            renderHubs();
          } }, icon('trash'))));
  }));
}

function checkReady() {
  if (!profile) {
    openProfileDialog(true);
    return false;
  }
  if (!$('accept').checked) {
    lobbyError('Aceite as regras e a política de privacidade para continuar.');
    $('accept').focus();
    return false;
  }
  return true;
}

$('join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = $('join-code').value.trim();
  if (!code) return lobbyError('Cole o convite de quem criou a sala.');
  begin({ mode: 'join', code, password: $('join-password').value });
});

// Escolher uma imagem (só JPEG ou PNG): confere o arquivo, reduz e guarda como texto.
function wireImagePicker({ pick, clear, file, preview, get, set }) {
  const draw = () => {
    preview?.replaceChildren(...imageMark(get()).childNodes);
    clear.hidden = !get();
  };
  pick.addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const chosen = file.files[0];
    file.value = '';
    if (!chosen) return;
    try {
      set(await pickImage(chosen));
      draw();
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  clear.addEventListener('click', () => {
    set('');
    draw();
  });
  return draw;
}

const picked = { host: '', hub: '' };
const drawHostImage = wireImagePicker({
  pick: $('host-image-pick'), clear: $('host-image-clear'), file: $('host-image-file'), preview: $('host-image-preview'),
  get: () => picked.host, set: (value) => (picked.host = value),
});
const drawHubImage = wireImagePicker({
  pick: $('hub-image-pick'), clear: $('hub-image-clear'), file: $('hub-image-file'), preview: $('hub-image-preview'),
  get: () => picked.hub, set: (value) => (picked.hub = value),
});

$('host-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const password = $('host-password').value;
  if (!password) return lobbyError('Escolha uma senha para a sala.');
  begin({ mode: 'host', fixed: false, name: $('host-name').value.trim(), password, image: picked.host });
});

$('hub-add').addEventListener('click', () => {
  $('hub-form').hidden = false;
  $('hub-add').hidden = true;
  $('hub-name-input').focus();
});

$('hub-cancel').addEventListener('click', () => {
  $('hub-form').hidden = true;
  $('hub-add').hidden = false;
});

$('hub-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('hub-name-input').value.trim();
  const password = $('hub-password-input').value;
  if (!name || !password) return lobbyError('Dê um nome e uma senha ao servidor.');
  const hub = {
    code: newInviteCode(), name, mine: true, rooms: ['Geral'], used: Date.now(), storeId: crypto.randomUUID(),
    ...(picked.hub ? { image: picked.hub } : {}),
  };
  let remembered = true;
  if ($('hub-remember').checked) {
    try {
      hub.sealed = await sealSecret(password);
    } catch (error) {
      console.warn(error);
      remembered = false;
    }
  }
  upsertHub(hub);
  $('hub-form').reset();
  picked.hub = '';
  drawHubImage();
  $('hub-form').hidden = true;
  $('hub-add').hidden = false;
  renderHubs();
  openHub(hub, password);
  if (!remembered) toast('Não consegui guardar a senha com segurança; você vai digitá-la nas próximas vezes.', 'warn');
});

async function openHub(hub, typed) {
  let password = typed || '';
  if (!password && hub.sealed) password = await unsealSecret(hub.sealed).catch(() => '');
  if (!password) return lobbyError(`Digite a senha de ${hub.name}.`);
  if (hub.mine && !hub.storeId) {
    // Servidores criados antes do chat guardado ganham o identificador do arquivo do chat.
    hub.storeId = crypto.randomUUID();
    upsertHub({ code: hub.code, storeId: hub.storeId });
  }
  if (hub.mine) begin({ mode: 'host', fixed: true, name: hub.name, code: hub.code, password, hub });
  else begin({ mode: 'join', code: hub.code, password });
}

async function begin(options) {
  if (session || !checkReady()) return;
  localStorage.setItem('accepted', TERMS);
  lobbyError('');
  for (const button of document.querySelectorAll('#lobby button[type="submit"]')) button.disabled = true;
  try {
    await enter(options);
  } catch (error) {
    leave(error.message || String(error));
  } finally {
    for (const button of document.querySelectorAll('#lobby button[type="submit"]')) button.disabled = false;
  }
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

async function enter(options) {
  const current = (session = {
    profile,
    name: profile.name,
    id: null,
    ws: null,
    hosting: options.mode === 'host',
    fixed: Boolean(options.fixed),
    hubName: '',
    admin: false,
    adminToken: randomHex(16),
    legacy: false,
    rooms: [],
    requests: [],
    room: null,
    roomName: '',
    people: new Map(),
    mic: null,
    muted: false,
    screen: null,
    capture: null,
    shareAudio: null,
    quality: null,
    audio: null,
    invite: null,
    code: null,
    hubImage: safeImage(options.fixed ? options.hub?.image : options.image),
    lan: false,
    hubRecord: options.hub ?? null,
    timer: null,
    micTimer: null,
    noticeTimer: null,
  });
  initAudio(current);

  let url = null;
  let code = null;
  if (current.hosting) {
    if (!tauri) throw new Error('Criar sala só funciona no aplicativo.');
    const name = options.name || `Sala de ${profile.name}`;
    const rooms = options.fixed ? (options.hub?.rooms?.length ? options.hub.rooms : ['Geral']) : [name];
    current.lan = loadSettings().lan;
    showAddresses(await tauri.core.invoke('start_server', {
      port: PORT, password: options.password, adminToken: current.adminToken, name, fixed: current.fixed, rooms,
      lan: current.lan, historyKey: options.fixed ? options.hub?.storeId ?? null : null,
      image: current.hubImage || null,
    }));
    url = `ws://127.0.0.1:${PORT}`;
    current.code = options.fixed ? options.hub.code : newInviteCode();
  } else {
    code = parseInviteCode(options.code);
    if (!code) url = toUrl(options.code);
    current.code = code;
  }

  current.mic = await openSavedMic();
  current.muted = !current.mic;
  await connect(current, code ? new RelaySocket(code) : new WebSocket(url), options.password, Boolean(code));

  if (!current.hosting) localStorage.setItem('address', options.code.trim());
  else if (session === current) openInvite(current);
  if (session === current && current.fixed && !current.hosting && current.code) {
    upsertHub({ code: current.code, name: current.hubName, mine: false, used: Date.now(), image: current.hubImage });
  }
  if (session === current && current.hubRecord) upsertHub({ code: current.hubRecord.code, used: Date.now() });
}

function connect(current, socket, password, byInvite) {
  return new Promise((resolve, reject) => {
    const ws = (current.ws = socket);
    let joined = false;
    const timeout = setTimeout(
      () => fail(byInvite
        ? 'Ninguém respondeu a esse convite. Confira o código e se a sala está aberta.'
        : 'Ninguém respondeu nesse endereço. Quem criou a sala precisa ter ligado a opção de aceitar quem digita o IP.'),
      byInvite ? 15_000 : 8000,
    );
    function fail(text) {
      clearTimeout(timeout);
      reject(new Error(text));
    }

    ws.onopen = () => ws.send(JSON.stringify({
      type: 'join', v: 2, name: current.name, password,
      profile: publicProfile(current.profile),
      admin: current.hosting ? current.adminToken : undefined,
    }));
    ws.onmessage = (event) => {
      if (session !== current) return;
      // Quem manda é outro PC: texto que não seja um objeto com tipo é ignorado.
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
      if (message.type === 'error' && !joined) {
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
          : 'Não consegui conectar. Confira o endereço, se a sala está aberta e se quem a criou ligou a opção de aceitar quem digita o IP.');
      } else if (session === current) leave('A conexão com a sala caiu.');
    };
  });
}

function leave(reason = '') {
  const current = session;
  if (!current) return;
  setTheater(null);
  if (current.screen) stopShare();
  if (current.ws) {
    current.ws.onclose = null;
    current.ws.close();
  }
  for (const person of [...current.people.values()]) removePerson(person);
  stopTracks(current.mic);
  stopMicWatch(current);
  clearInterval(current.timer);
  current.audio.close();
  current.invite?.close();
  if (current.hosting) tauri?.core.invoke('stop_server').catch(console.warn);
  session = null;

  $('messages').replaceChildren();
  $('addresses').replaceChildren();
  picked.host = '';
  drawHostImage();
  $('room').hidden = true;
  $('lobby').hidden = false;
  renderFriends();
  renderHubs();
  lobbyError(reason);
}

// ---------- Mensagens do servidor ----------

function onWelcome(message) {
  const current = session;
  current.id = message.id;
  if (message.rooms) {
    current.admin = Boolean(message.admin);
    current.fixed = Boolean(message.hub?.fixed);
    current.hubName = message.hub?.name || 'Sala';
    if (!current.hosting) current.hubImage = safeImage(message.hub?.image);
    current.rooms = message.rooms;
    current.requests = message.requests ?? [];
  } else {
    // Servidor de uma versão antiga: uma sala só, e todo mundo já está nela.
    current.legacy = true;
    current.fixed = false;
    current.hubName = 'Sala';
    current.rooms = [{ id: 0, name: 'Sala', members: [] }];
  }
  $('lobby').hidden = true;
  $('room').hidden = false;
  startMicWatch(current);
  current.timer = setInterval(updateSpeaking, 150);
  if (current.legacy) onEntered({ room: 0, name: 'Sala', peers: message.peers, history: message.history });
  else if (!current.fixed) send({ type: 'enter', room: current.rooms[0].id }); // sala rápida: entra sozinho
  renderAll();
  $('message').focus();
}

function handle(message) {
  const current = session;
  const person = current.people.get(message.id);
  switch (message.type) {
    case 'entered':
      onEntered(message);
      break;
    case 'rooms':
      current.rooms = message.rooms;
      if (message.requests) current.requests = message.requests;
      saveHubRooms();
      renderRooms();
      renderRequests();
      renderHeader();
      break;
    case 'left':
      leaveRoomLocally();
      toast(message.reason, 'warn');
      break;
    case 'peer-joined': {
      if (current.room == null) break;
      const newcomer = addPerson(message);
      openConnection(newcomer, true);
      addNote(`${newcomer.name} entrou na sala`);
      playSound('join');
      renderAll();
      break;
    }
    case 'peer-left':
      if (!person) break;
      removePerson(person);
      addNote(`${person.name} saiu`);
      playSound('leave');
      renderAll();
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
    case 'older':
      onOlder(message);
      break;
    case 'notice':
      toast(message.text, 'info');
      break;
    case 'error':
      toast(message.message, 'error');
      break;
  }
}

function send(message) {
  if (session?.ws?.readyState === WebSocket.OPEN) session.ws.send(JSON.stringify(message));
}

function sendState() {
  const current = session;
  if (!current) return;
  const me = current.people.get(current.id);
  if (me) {
    me.muted = current.muted;
    me.sharing = Boolean(current.screen);
    paint(me);
  }
  send({ type: 'state', muted: current.muted, sharing: Boolean(current.screen) });
}

// ---------- Salas ----------

function onEntered({ room, name, peers, history, older }) {
  const current = session;
  clearRoom(current);
  current.room = room;
  current.roomName = name;
  const me = addPerson({ id: current.id, name: current.name, profile: publicProfile(current.profile), muted: current.muted });
  if (current.mic) watchVoice(me, current.mic);
  // Quem já estava na sala é que inicia a conexão comigo.
  peers.forEach(addPerson);
  $('messages').replaceChildren();
  // O número da mensagem mais velha na tela: dele em diante o servidor entrega as mais antigas.
  current.oldestSeq = Math.min(Infinity, ...history.map((entry) => entry.seq).filter(Number.isInteger));
  if (!Number.isFinite(current.oldestSeq)) current.oldestSeq = null;
  current.loadingOlder = false;
  history.forEach((entry) => addMessage(entry, { silent: true }));
  setOlderButton(Boolean(older) && current.oldestSeq != null);
  playSound('enter');
  renderAll();
  sendState();
}

function clearRoom(current) {
  if (current.screen) stopShare();
  for (const person of [...current.people.values()]) removePerson(person);
  current.room = null;
  current.roomName = '';
}

function leaveRoomLocally() {
  clearRoom(session);
  $('messages').replaceChildren();
  renderAll();
}

function enterRoom(id) {
  if (session?.room === id) return;
  send({ type: 'enter', room: id });
}

function saveHubRooms() {
  const current = session;
  if (!current?.admin || !current.fixed || !current.hubRecord) return;
  const names = current.rooms.map((room) => room.name);
  upsertHub({ code: current.hubRecord.code, rooms: names });
}

$('new-room').addEventListener('click', () => {
  const current = session;
  $('room-dialog-title').textContent = current.admin ? 'Nova sala' : 'Pedir uma sala';
  $('room-dialog-note').textContent = current.admin
    ? 'A sala fica guardada neste servidor.'
    : 'O administrador precisa aprovar o pedido.';
  $('room-submit').textContent = current.admin ? 'Criar sala' : 'Enviar pedido';
  $('room-name-input').value = '';
  $('room-dialog').showModal();
  $('room-name-input').focus();
});
$('room-cancel').addEventListener('click', () => $('room-dialog').close());
$('room-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = $('room-name-input').value.trim();
  if (name) send({ type: 'create-room', name });
  $('room-dialog').close();
});

// ---------- Pessoas ----------

function addPerson({ id, name, profile: personProfile = null, muted = false, sharing = false }) {
  const current = session;
  const person = {
    id, name: String(name).slice(0, 24), profile: personProfile, muted, sharing,
    volume: 1,
    pc: null,
    micSender: null,
    screenSenders: [],
    voice: null,
    source: null,
    meter: null,
    tap: null,
    tile: null,
    voiceTile: null,
    shot: null,
  };
  current.people.set(id, person);
  if (id !== current.id) rememberFriend(id, name, personProfile);
  return person;
}

function removePerson(person) {
  person.pc?.close();
  person.source?.disconnect();
  person.tap?.stop();
  if (person.voice) person.voice.srcObject = null;
  removeScreen(person);
  person.voiceTile?.remove();
  session.people.delete(person.id);
}

// Atualiza o bloco da pessoa (mudo, conexão, tela) sem refazer a sala toda.
function paintTile(person) {
  const tile = person.voiceTile;
  if (!tile) return;
  tile.querySelector('.who .icon').toggleAttribute('hidden', !person.muted);
  const notes = [];
  const link = person.pc?.connectionState;
  if (person.sharing) notes.push('compartilhando a tela');
  if (link === 'failed' || link === 'disconnected') notes.push('sem conexão');
  else if (link === 'new' || link === 'connecting') notes.push('conectando…');
  tile.querySelector('.state').textContent = notes.join(' · ');
}

function paint(person) {
  paintTile(person);
  renderRooms();
}

function setPersonVolume(person, volume) {
  person.volume = volume;
  if (person.voice) person.voice.volume = volume;
  if (person.tap) person.tap.gain.gain.value = volume;
}

function voiceTile(person) {
  if (person.voiceTile) return person.voiceTile;
  const me = person.id === session.id;
  person.voiceTile = h('div', { class: 'voice', dataset: { pid: person.id } },
    avatar(person.profile, person.name, null),
    h('div', { class: 'who' }, h('span', { text: me ? `${person.name} (você)` : person.name }), icon('mic-off')),
    h('div', { class: 'state' }),
    me ? null : volumeSlider(`Volume de ${person.name}`, (volume) => setPersonVolume(person, volume), person.volume));
  paintTile(person);
  return person.voiceTile;
}

// ---------- Desenho da tela da sala ----------

function renderAll() {
  const current = session;
  if (!current) return;
  renderHeader();
  renderRooms();
  renderRequests();
  renderStageLayout();
  updateControls();
}

function renderHeader() {
  const current = session;
  $('hub-name').textContent = current.hubName;
  const mark = $('hub-mark');
  if (mark.dataset.src !== current.hubImage) {
    mark.dataset.src = current.hubImage;
    mark.replaceChildren(...imageMark(current.hubImage).childNodes);
    mark.hidden = !current.hubImage;
  }
  $('hub-sub').textContent = current.fixed
    ? (current.admin ? 'Servidor de salas fixas · você administra' : 'Servidor de salas fixas')
    : 'Sala rápida';
  $('rooms-title').textContent = current.fixed ? 'Salas' : 'Na sala';
  $('new-room').hidden = !current.fixed;
  $('new-room').setAttribute('aria-label', current.admin ? 'Nova sala' : 'Pedir uma sala');
  const inRoom = current.room != null;
  $('main-title').textContent = inRoom ? current.roomName : current.hubName;
  const count = current.people.size;
  $('main-count').textContent = inRoom ? `${count} ${count === 1 ? 'pessoa' : 'pessoas'}` : '';
  $('chat-title').textContent = inRoom ? `Chat · ${current.roomName}` : 'Chat';
  $('me-name').textContent = current.name;
  $('me-avatar').replaceChildren(avatar(publicProfile(current.profile), current.name, 32));
  const hasInvite = Boolean(current.code);
  $('invite-chip').hidden = !hasInvite;
  $('invite-more').hidden = !hasInvite;
  if (hasInvite) $('invite-text').textContent = current.hosting && !current.inviteOnline ? 'Criando convite…' : current.code;
}

function memberRow(member, me) {
  const row = h('li', { class: `member${member.muted ? ' muted-person' : ''}`, dataset: { pid: member.id } },
    avatar(member.profile, member.name, 24),
    h('span', { class: 'name', text: me ? `${member.name} (você)` : member.name }),
    member.sharing ? icon('monitor') : null,
    member.muted ? icon('mic-off') : null);
  return row;
}

function renderRooms() {
  const current = session;
  if (!current) return;
  const solo = !current.fixed;
  $('rooms').replaceChildren(...current.rooms.map((room) => {
    const here = room.id === current.room;
    const members = here ? [...current.people.values()] : room.members;
    const list = h('ul', { class: 'members' }, members.map((member) => memberRow(member, member.id === current.id)));
    const row = h('button', {
      type: 'button', class: 'room-row', title: here ? 'Você está nesta sala' : 'Entrar nesta sala',
      'aria-current': here ? 'true' : null, onclick: () => enterRoom(room.id),
    }, icon('volume'), h('span', { class: 'name', text: room.name }), h('span', { class: 'count', text: String(members.length) }));
    let remove = null;
    if (current.admin && current.fixed) {
      remove = h('button', { type: 'button', class: 'icon-btn danger', 'aria-label': `Remover a sala ${room.name}`, title: 'Remover sala' }, icon('trash'));
      let armed = false;
      remove.addEventListener('click', () => {
        if (!armed) {
          armed = true;
          remove.title = 'Clique de novo para remover';
          toast(`Clique de novo para remover "${room.name}".`, 'warn');
          setTimeout(() => (armed = false), 3500);
          return;
        }
        send({ type: 'delete-room', room: room.id });
      });
    }
    return h('li', { class: `room-item${here ? ' here' : ''}${solo ? ' solo' : ''}` }, row, remove, list);
  }));
}

function renderRequests() {
  const current = session;
  const requests = current?.admin ? current.requests : [];
  $('requests').hidden = requests.length === 0;
  $('request-list').replaceChildren(...requests.map((request) => h('li', {},
    h('p', {}, h('b', { text: request.fromName || 'Alguém' }), ' pediu a sala ', h('b', { text: request.name })),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn small primary', text: 'Aprovar', onclick: () => send({ type: 'approve', request: request.id }) }),
      h('button', { type: 'button', class: 'btn small ghost', text: 'Recusar', onclick: () => send({ type: 'reject', request: request.id }) })))));
}

// Quem está na sala aparece em blocos grandes; com tela compartilhada, a tela
// ocupa o espaço e as pessoas passam para uma faixa.
function renderStageLayout() {
  const current = session;
  if (!current) return;
  const inRoom = current.room != null;
  $('pick-room').hidden = inRoom || !current.fixed;
  $('voices').hidden = !inRoom;
  const screens = $('screens').childElementCount > 0;
  $('screens').hidden = !screens;
  $('voices').classList.toggle('compact', screens);
  const nodes = [...current.people.values()].map(voiceTile);
  if (current.people.size <= 1 && !screens) {
    nodes.push(h('p', {
      class: 'alone',
      text: current.code ? 'Você está sozinho por aqui. Mande o convite para chamar alguém.' : 'Você está sozinho por aqui.',
    }));
  }
  $('voices').replaceChildren(...nodes);
}

function updateControls() {
  const current = session;
  if (!current) return;
  const sharing = Boolean(current.screen);
  const inRoom = current.room != null;
  const silent = current.muted || !current.mic;
  const mic = $('mic');
  mic.classList.toggle('off', silent);
  setIcon(mic, silent ? 'mic-off' : 'mic');
  mic.querySelector('span').textContent = !current.mic ? 'Ativar microfone' : current.muted ? 'Desmutar' : 'Mutar';
  mic.setAttribute('aria-label', mic.querySelector('span').textContent);
  const share = $('share');
  share.classList.toggle('live', sharing);
  share.disabled = !inRoom;
  share.querySelector('span').textContent = sharing ? 'Parar de compartilhar' : 'Compartilhar tela';
  $('sharing-pill').hidden = !sharing;
  const leaveButton = $('leave');
  const leavesRoom = current.fixed && inRoom;
  leaveButton.querySelector('span').textContent = leavesRoom ? 'Sair da sala' : current.fixed ? 'Sair do servidor' : 'Sair';
  $('me-state').textContent = !inRoom ? 'No servidor' : silent ? 'Microfone desligado' : 'Falando com a sala';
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
  const person = session?.people.get(from);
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

function playVoice(person, stream) {
  if (!person.voice) {
    person.voice = new Audio();
    applyOutput(person.voice);
  }
  person.voice.volume = person.volume;
  person.voice.srcObject = stream;
  person.voice.play().catch(console.warn);
  watchVoice(person, stream);
  person.tap?.stop();
  person.tap = tapStream(session, stream, person.volume);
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
  const current = session;
  if (!current) return;
  for (const person of current.people.values()) {
    let loudest = 0;
    if (person.meter && !person.muted) {
      person.meter.getByteTimeDomainData(samples);
      for (const sample of samples) loudest = Math.max(loudest, Math.abs(sample - 128));
    }
    const speaking = loudest > 5;
    for (const node of document.querySelectorAll(`[data-pid="${CSS.escape(String(person.id))}"]`)) node.classList.toggle('speaking', speaking);
  }
}

$('mic').addEventListener('click', async () => {
  const current = session;
  if (!current) return;
  if (current.mic) {
    current.muted = !current.muted;
    current.mic.getAudioTracks()[0].enabled = !current.muted;
    playSound(current.muted ? 'mute' : 'unmute');
    updateControls();
    sendState();
    return;
  }
  $('mic').disabled = true;
  const mic = await openSavedMic();
  $('mic').disabled = false;
  if (session !== current) return stopTracks(mic);
  if (!mic) return toast('Não consegui acessar o microfone.', 'warn');
  useMic(current, mic);
});

// ---------- Compartilhamento de tela ----------

$('share').addEventListener('click', () => (session?.screen ? stopShare() : startShare()));

async function startShare() {
  const current = session;
  if (!current || current.room == null) return;
  const settings = loadSettings();
  const quality = QUALITY[settings.quality] ?? QUALITY['1080p30'];

  $('share').disabled = true;
  let capture;
  try {
    capture = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { max: quality.width },
        height: { max: quality.height },
        frameRate: { ideal: quality.fps, max: quality.fps },
      },
      // Em versões novas do Windows isto tira do som do PC o áudio do próprio app.
      audio: settings.shareAudio && {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        restrictOwnAudio: true,
      },
      systemAudio: 'include',
    });
  } catch (error) {
    // NotAllowedError é só a pessoa fechando a janela de escolha.
    if (error.name !== 'NotAllowedError') toast(`Não consegui capturar a tela: ${error.message}`, 'error');
    return;
  } finally {
    $('share').disabled = session?.room == null;
  }
  if (session !== current || current.room == null) return stopTracks(capture);

  let shared;
  try {
    shared = await prepareShareAudio(current, capture, settings);
  } catch (error) {
    console.warn(error);
    shared = { stream: capture, processed: false, stop() {} };
  }
  if (session !== current) {
    shared.stop();
    return stopTracks(capture);
  }

  const [video] = capture.getVideoTracks();
  if (quality.fps > 30) video.contentHint = 'motion';
  video.onended = () => {
    if (session?.capture === capture) stopShare();
  };
  current.capture = capture;
  current.screen = shared.stream;
  current.shareAudio = shared;
  current.quality = quality;
  for (const person of current.people.values()) {
    if (person.pc) sendScreen(person);
  }
  if (settings.hideNotice && tauri) {
    // O aviso do navegador demora um instante para aparecer, então tentamos de novo.
    const hide = () => tauri.core.invoke('hide_share_notice').catch(() => {});
    setTimeout(hide, 250);
    current.noticeTimer = setInterval(hide, 800);
  }
  if (settings.shareAudio && !capture.getAudioTracks().length) {
    toast('A tela está sendo enviada sem som. Para ter som, escolha a tela inteira e marque a opção de áudio.', 'warn');
  }
  updateControls();
  sendState();
}

function stopShare() {
  const current = session;
  if (!current?.screen) return;
  clearInterval(current.noticeTimer);
  current.shareAudio?.stop();
  stopTracks(current.capture);
  stopTracks(current.screen);
  current.screen = null;
  current.capture = null;
  current.shareAudio = null;
  for (const person of current.people.values()) {
    for (const sender of person.screenSenders) person.pc.removeTrack(sender);
    person.screenSenders = [];
  }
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
    const video = h('video', { autoplay: true, playsinline: true });
    applyOutput(video);
    const expand = h('button', { type: 'button', class: 'icon-btn', title: 'Tela cheia', 'aria-label': 'Tela cheia' }, icon('expand'));
    const toggle = () => setTheater(person.tile.classList.contains('focused') ? null : person.tile);
    expand.addEventListener('click', toggle);
    video.addEventListener('dblclick', toggle);
    person.tile = h('figure', { class: 'tile' }, video,
      h('figcaption', {}, avatar(person.profile, person.name, 24), h('span', { text: `Tela de ${person.name}` }),
        volumeSlider(`Volume da tela de ${person.name}`, (volume) => {
          video.volume = volume;
          if (person.tile.tap) person.tile.tap.gain.gain.value = volume;
        }),
        expand));
    $('screens').append(person.tile);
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
  // O áudio da tela também entra na referência do cancelador de eco.
  if (!person.tile.tap) person.tile.tap = tapStream(session, stream, video.volume);
  renderStageLayout();
}

function removeScreen(person) {
  if (!person.tile) return;
  if (person.tile.classList.contains('focused')) setTheater(null);
  person.tile.tap?.stop();
  person.tile.querySelector('video').srcObject = null;
  person.tile.remove();
  person.tile = null;
  if (session) renderStageLayout();
}

function setTheater(focused) {
  const was = document.body.classList.contains('theater');
  for (const tile of $('screens').children) tile.classList.toggle('focused', tile === focused);
  document.body.classList.toggle('theater', Boolean(focused));
  if (was !== Boolean(focused)) {
    tauri?.window.getCurrentWindow().setFullscreen(Boolean(focused)).catch(console.warn);
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && document.body.classList.contains('theater')) setTheater(null);
});

// ---------- Chat ----------

$('chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('message').value.trim();
  if (!text || session?.room == null) return;
  send({ type: 'chat', text });
  $('message').value = '';
});

$('leave').addEventListener('click', () => {
  const current = session;
  if (current?.fixed && current.room != null) {
    send({ type: 'leave' });
    leaveRoomLocally();
  } else leave();
});

// Monta uma mensagem do chat. `previous` é a mensagem logo acima (autor e hora), para juntar
// as seguidas da mesma pessoa.
function messageNode({ from, name, profile: senderProfile, text, at }, previous) {
  // Mensagens guardadas de antes vêm sem número de conexão; quem escreveu é o perfil.
  const author = senderProfile?.id ? String(senderProfile.id) : String(from);
  const continued = previous?.author === author && at - previous.at < 120_000;
  const mine = from === session.id || (Boolean(senderProfile?.id) && senderProfile.id === session.profile.id);
  const date = new Date(at);
  const time = Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const node = h('li', { class: `msg${mine ? ' mine' : ''}${continued ? ' cont' : ''}`, dataset: { from: author, at } },
    avatar(senderProfile, name, 32),
    h('div', {}, h('div', { class: 'head' }, h('strong', { text: String(name).slice(0, 24) }), h('time', { text: time })),
      h('div', { class: 'text', text: String(text).slice(0, 2000) })));
  return { node, author, mine };
}

function addMessage(entry, { silent = false } = {}) {
  const last = $('messages').lastElementChild;
  const previous = last?.classList.contains('msg') ? { author: last.dataset.from, at: Number(last.dataset.at) } : null;
  const { node, mine } = messageNode(entry, previous);
  appendToChat(node);
  if (!silent && !mine) playSound('message');
}

// "Carregar mensagens mais antigas": só aparece quando o servidor guardou mais do que mostrou.
function setOlderButton(show) {
  const list = $('messages');
  list.querySelector('.older')?.remove();
  if (!show) return;
  const button = h('button', { type: 'button', class: 'link', text: 'Carregar mensagens mais antigas' });
  button.addEventListener('click', () => {
    const current = session;
    if (!current || current.loadingOlder || current.oldestSeq == null || current.room == null) return;
    current.loadingOlder = true;
    send({ type: 'older', room: current.room, before: current.oldestSeq });
    setTimeout(() => (current.loadingOlder = false), 8000);
  });
  list.prepend(h('li', { class: 'older' }, button));
}

function onOlder({ room, messages, more }) {
  const current = session;
  if (!current || room !== current.room || !Array.isArray(messages)) return;
  current.loadingOlder = false;
  const list = $('messages');
  const firstShown = list.querySelector('.msg');
  const heightBefore = list.scrollHeight - list.scrollTop;
  const fragment = document.createDocumentFragment();
  let previous = null;
  for (const entry of messages) {
    if (!entry || typeof entry !== 'object' || typeof entry.text !== 'string') continue;
    const built = messageNode(entry, previous);
    fragment.append(built.node);
    previous = { author: built.author, at: entry.at };
    if (Number.isInteger(entry.seq)) current.oldestSeq = Math.min(current.oldestSeq ?? Infinity, entry.seq);
  }
  // A primeira mensagem que já estava na tela pode passar a ser continuação da última das antigas.
  if (firstShown && previous) {
    const joined = previous.author === firstShown.dataset.from && Number(firstShown.dataset.at) - previous.at < 120_000;
    firstShown.classList.toggle('cont', joined);
  }
  const button = list.querySelector('.older');
  if (button) button.after(fragment);
  else list.prepend(fragment);
  list.scrollTop = list.scrollHeight - heightBefore; // a tela não pula
  setOlderButton(Boolean(more) && current.oldestSeq != null);
}

function addNote(text) {
  appendToChat(h('li', { class: 'note', text }));
}

function appendToChat(item) {
  const list = $('messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.append(item);
  // Passou do limite: some a mais velha da tela (o botão "mais antigas" fica).
  if (list.childElementCount > MAX_CHAT_LINES) list.querySelector('.msg, .note')?.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
}

// ---------- Convite ----------

function showAddresses(addresses) {
  $('addresses').replaceChildren(...addresses.map(({ name, ip }) => h('li', {},
    h('button', { type: 'button', onclick: () => copy(ip, `Endereço copiado: ${ip}`) },
      h('strong', { text: ip }), h('small', { text: name })))));
}

// Com a opção desligada (o normal), só quem tem o convite entra: o servidor nem aceita
// conexões da rede.
function renderLan(current) {
  $('lan').hidden = !current.hosting;
  $('lan-on').hidden = !current.lan;
  $('lan-off').hidden = current.lan;
}

function openInvite(current) {
  current.inviteOnline = false;
  current.invite?.close();
  current.invite = hostInvite(current.code, `ws://127.0.0.1:${PORT}`, (online) => {
    if (session !== current) return;
    current.inviteOnline = online;
    $('invite-text').textContent = online ? current.code : 'Sem internet. Tentando de novo…';
    $('invite-big').textContent = current.code;
  });
  renderHeader();
}

$('invite-chip').addEventListener('click', () => {
  if (session?.code) copy(session.code, 'Convite copiado.');
});

$('invite-more').addEventListener('click', () => {
  const current = session;
  $('invite-big').textContent = current.code;
  $('invite-new').hidden = !current.hosting;
  renderLan(current);
  $('invite-explain').textContent = current.hosting
    ? 'Mande este código e a senha para quem vai entrar. Ninguém precisa instalar nada além do app.'
    : 'Este é o código que você usou para entrar.';
  $('invite-dialog').showModal();
});

$('invite-big').addEventListener('click', () => session?.code && copy(session.code, 'Convite copiado.'));
$('invite-copy').addEventListener('click', () => session?.code && copy(session.code, 'Convite copiado.'));

$('invite-new').addEventListener('click', () => {
  const current = session;
  if (!current?.hosting) return;
  const oldCode = current.code;
  current.code = newInviteCode();
  if (current.hubRecord) {
    removeHub(oldCode);
    current.hubRecord = { ...current.hubRecord, code: current.code };
    upsertHub(current.hubRecord);
  }
  openInvite(current);
  $('invite-big').textContent = current.code;
  toast('Código trocado. Quem usava o antigo precisa do novo.', 'ok');
});

// ---------- Perfil ----------

let draft = null;

wireImagePicker({
  pick: $('profile-image-pick'), clear: $('profile-image-clear'), file: $('profile-image-file'), preview: null,
  get: () => draft?.image ?? '',
  set: (value) => {
    draft.image = value;
    drawProfilePreview();
  },
});

function drawProfilePreview() {
  $('profile-image-clear').hidden = !draft.image;
  $('profile-preview').replaceChildren(avatar(draft, draft.name || '?', 112));
  for (const button of document.querySelectorAll('#swatches button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.color) === draft.color));
  }
  for (const button of document.querySelectorAll('#emoji-grid button')) {
    button.setAttribute('aria-pressed', String(button.dataset.emoji === draft.emoji));
  }
}

function openProfileDialog(first = false) {
  draft = { ...(profile ?? newProfile((localStorage.getItem('name') || '').trim())) };
  $('profile-title').textContent = first ? 'Crie o seu perfil' : 'Seu perfil';
  $('profile-name-field').value = draft.name;
  $('profile-cancel').hidden = first && !profile;
  $('swatches').replaceChildren(...AVATAR_HUES.map((hue, index) => h('button', {
    type: 'button', class: 'swatch', dataset: { color: index }, 'aria-label': `Cor ${index + 1}`,
    style: { '--hue': hue }, onclick: () => {
      draft.color = index;
      drawProfilePreview();
    },
  }, icon('check'))));
  $('emoji-grid').replaceChildren(
    h('button', { type: 'button', class: 'none', dataset: { emoji: '' }, title: 'Usar as letras do nome', text: 'Aa', onclick: () => {
      draft.emoji = '';
      drawProfilePreview();
    } }),
    ...EMOJIS.map((emoji) => h('button', { type: 'button', dataset: { emoji }, text: emoji, onclick: () => {
      draft.emoji = emoji;
      drawProfilePreview();
    } })));
  drawProfilePreview();
  $('profile-dialog').showModal();
  $('profile-name-field').focus();
}

$('profile-name-field').addEventListener('input', () => {
  draft.name = $('profile-name-field').value.trim().slice(0, 24);
  drawProfilePreview();
});
$('profile-cancel').addEventListener('click', () => $('profile-dialog').close());
$('profile-dialog').addEventListener('cancel', (event) => {
  if (!profile) event.preventDefault();
});
$('profile-form').addEventListener('submit', (event) => {
  event.preventDefault();
  draft.name = $('profile-name-field').value.trim().slice(0, 24);
  if (!draft.name) return;
  profile = draft;
  saveProfile(profile);
  $('profile-dialog').close();
  renderProfileCard();
  if (session) {
    session.profile = profile;
    toast('Perfil salvo. Os outros veem a mudança na próxima vez que você entrar numa sala.', 'ok');
  }
});
$('edit-profile').addEventListener('click', () => openProfileDialog());
$('settings-profile').addEventListener('click', () => {
  $('settings-dialog').close();
  openProfileDialog();
});

// ---------- Configurações ----------

$('open-settings').addEventListener('click', () => {
  const settings = loadSettings();
  $('set-sounds').checked = settings.sounds;
  $('set-volume').value = settings.volume;
  $('set-quality').value = settings.quality;
  $('set-share-audio').checked = settings.shareAudio;
  $('set-cancel-echo').checked = settings.cancelEcho;
  $('set-hide-notice').checked = settings.hideNotice;
  listDevices();
  $('settings-dialog').showModal();
});

for (const [id, key, read] of [
  ['set-sounds', 'sounds', (node) => node.checked],
  ['set-volume', 'volume', (node) => Number(node.value)],
  ['set-quality', 'quality', (node) => node.value],
  ['set-share-audio', 'shareAudio', (node) => node.checked],
  ['set-cancel-echo', 'cancelEcho', (node) => node.checked],
  ['set-hide-notice', 'hideNotice', (node) => node.checked],
]) {
  $(id).addEventListener('change', () => saveSettings({ [key]: read($(id)) }));
}
$('allow-lan').addEventListener('change', () => saveSettings({ lan: $('allow-lan').checked }));
$('test-sound').addEventListener('click', () => playSound('join'));
$('forget-friends').addEventListener('click', () => {
  forgetFriends();
  renderFriends();
  toast('Amigos recentes esquecidos.', 'ok');
});

// ---------- Início ----------

profile = loadProfile();
renderProfileCard();
renderFriends();
renderHubs();
$('allow-lan').checked = loadSettings().lan;
// Senhas guardadas por uma versão anterior em texto puro passam a ficar cifradas pelo Windows.
protectSavedPasswords().then((changed) => changed && renderHubs());
setTab(localStorage.getItem('tab') || 'join');
$('accept').checked = localStorage.getItem('accepted') === TERMS;
$('join-code').value = localStorage.getItem('address') || '';
if (!profile) openProfileDialog(true);
