'use strict';

// Tudo o que o app guarda fica neste computador (localStorage do app), nunca na nuvem:
// seu perfil, os perfis dos amigos que você já encontrou, os servidores de salas
// fixas e as preferências.

const AVATAR_HUES = [8, 32, 46, 96, 158, 196, 226, 318];
const EMOJIS = ['🎧', '🎮', '🎵', '🐱', '🐶', '🦊', '🐼', '🚀', '⚡', '🍕', '☕', '🌵'];
const MAX_KNOWN_FRIENDS = 60;

const DEFAULT_SETTINGS = {
  sounds: true,
  volume: 0.6,
  shareAudio: true,
  quality: '1080p30',
  cancelEcho: true,
  hideNotice: true,
  // Salas criadas aqui só aceitam quem vem pelo convite, a menos que isto esteja ligado.
  lan: false,
};

function readStore(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.warn(error);
  }
}

// ---------- Perfil ----------

function newProfile(name = '') {
  return {
    id: crypto.randomUUID(),
    name: String(name).trim().slice(0, 24),
    color: Math.floor(Math.random() * AVATAR_HUES.length),
    emoji: '',
  };
}

function loadProfile() {
  const saved = readStore('profile', null);
  if (saved?.id && saved.name) return saved;
  // Quem já usava o app antes dos perfis ganha um perfil com o nome de sempre.
  const legacy = (localStorage.getItem('name') || '').trim();
  if (legacy) {
    const profile = newProfile(legacy);
    writeStore('profile', profile);
    return profile;
  }
  return null;
}

function saveProfile(profile) {
  writeStore('profile', profile);
}

// O que os outros recebem: sem o nome, que vai à parte.
function publicProfile(profile) {
  return { id: profile.id, color: profile.color, emoji: profile.emoji, image: safeImage(profile.image) };
}

// ---------- Imagens (só JPEG e PNG) ----------

// Toda imagem do app é um "data:" pequeno, JPEG ou PNG. O que chega de outros PCs só
// vale se tiver exatamente esse formato (o servidor confere de novo).
const IMAGE_SIZE = 128;
const IMAGE_MAX_CHARS = 30_000;
const IMAGE_FILE_MAX = 8 * 1024 * 1024;
const IMAGE_RE = /^data:image\/(?:jpeg;base64,\/9j\/|png;base64,iVBORw0KGgo)[A-Za-z0-9+/]*={0,2}$/;

function safeImage(value) {
  return typeof value === 'string' && value.length <= IMAGE_MAX_CHARS + 40 && IMAGE_RE.test(value) ? value : '';
}

// Lê um arquivo escolhido pela pessoa e devolve uma imagem pequena e quadrada. Não confia
// no nome nem no tipo declarado: confere os primeiros bytes do arquivo e refaz a imagem
// (isso também descarta metadados, como localização).
async function pickImage(file) {
  if (!file) throw new Error('Nenhuma imagem escolhida.');
  if (!/\.(png|jpe?g)$/i.test(file.name)) throw new Error('Só aceito imagens JPEG ou PNG.');
  if (file.size > IMAGE_FILE_MAX) throw new Error('A imagem é grande demais (máximo 8 MB).');
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, at) => head[at] === byte);
  const jpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  if (!png && !jpeg) throw new Error('Esse arquivo não é uma imagem JPEG ou PNG de verdade.');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('Não consegui abrir essa imagem. Ela pode estar corrompida.');
  }
  try {
    if (bitmap.width * bitmap.height > 60_000_000) throw new Error('A imagem tem pixels demais.');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = IMAGE_SIZE;
    const paint = canvas.getContext('2d');
    paint.fillStyle = '#14171c';
    paint.fillRect(0, 0, IMAGE_SIZE, IMAGE_SIZE);
    const side = Math.min(bitmap.width, bitmap.height);
    paint.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, IMAGE_SIZE, IMAGE_SIZE);
    const tries = png ? ['image/png'] : [];
    for (const quality of [0.88, 0.75, 0.6, 0.45]) tries.push(['image/jpeg', quality]);
    for (const attempt of tries) {
      const [type, quality] = Array.isArray(attempt) ? attempt : [attempt];
      const url = canvas.toDataURL(type, quality);
      if (url.length <= IMAGE_MAX_CHARS && safeImage(url)) return url;
    }
    throw new Error('Não consegui deixar a imagem pequena o bastante.');
  } finally {
    bitmap.close();
  }
}

// Foto de um servidor ou sala: um quadradinho com a imagem, se houver.
function imageMark(image, fallback) {
  const node = document.createElement('span');
  node.className = 'hub-mark';
  const safe = safeImage(image);
  if (safe) {
    const picture = document.createElement('img');
    picture.alt = '';
    picture.src = safe;
    node.append(picture);
  } else if (fallback) {
    node.append(fallback);
  }
  return node;
}

// ---------- Avatares ----------

function initials(name) {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = [...words[0]][0];
  const last = words.length > 1 ? [...words[words.length - 1]][0] : '';
  return (first + last).toUpperCase();
}

function hueOf(profile, name) {
  if (Number.isInteger(profile?.color)) return AVATAR_HUES[((profile.color % AVATAR_HUES.length) + AVATAR_HUES.length) % AVATAR_HUES.length];
  let sum = 0;
  for (const char of String(name)) sum = (sum * 31 + char.charCodeAt(0)) >>> 0;
  return AVATAR_HUES[sum % AVATAR_HUES.length];
}

function avatar(profile, name, size = 36) {
  const node = document.createElement('span');
  node.className = 'avatar';
  // Com size nulo, quem decide o tamanho é o CSS (a lista de vozes encolhe quando há tela).
  if (size) node.style.setProperty('--size', `${Number(size)}px`);
  node.style.setProperty('--hue', hueOf(profile, name));
  // O perfil dos outros vem pela rede: só entra o que cabe num ícone.
  const emoji = typeof profile?.emoji === 'string' ? [...profile.emoji].slice(0, 4).join('') : '';
  // A lista de salas não leva as imagens; quem já foi visto tem a dele guardada.
  const image = safeImage(profile?.image) || knownImage(profile?.id);
  if (image) {
    const picture = document.createElement('img');
    picture.alt = '';
    picture.src = image;
    // Imagem de outro PC com tamanho estranho é descartada: volta para as letras.
    picture.addEventListener('load', () => {
      if (picture.naturalWidth > 512 || picture.naturalHeight > 512) picture.remove();
    });
    node.append(picture);
  } else {
    node.textContent = emoji || initials(name);
  }
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// ---------- Amigos já encontrados (cache local) ----------

let friendsCache = null;

function loadFriends() {
  friendsCache ??= readStore('friends', {});
  return friendsCache;
}

function knownImage(id) {
  return typeof id === 'string' ? safeImage(loadFriends()[id]?.image) : '';
}

function rememberFriend(id, name, profile) {
  // Quem manda o perfil é outro PC: confere o formato antes de guardar.
  if (typeof profile?.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(profile.id)) return;
  const friends = loadFriends();
  friends[profile.id] = {
    name: String(name).slice(0, 24),
    color: Number.isInteger(profile.color) ? profile.color : null,
    emoji: typeof profile.emoji === 'string' ? [...profile.emoji].slice(0, 4).join('') : '',
    image: safeImage(profile.image) || safeImage(friends[profile.id]?.image),
    seen: Date.now(),
  };
  const keep = Object.entries(friends)
    .sort((a, b) => b[1].seen - a[1].seen)
    .slice(0, MAX_KNOWN_FRIENDS);
  friendsCache = Object.fromEntries(keep);
  writeStore('friends', friendsCache);
}

function recentFriends(limit = 6) {
  return Object.entries(loadFriends())
    .sort((a, b) => b[1].seen - a[1].seen)
    .slice(0, limit)
    .map(([id, friend]) => ({ id, ...friend }));
}

function forgetFriends() {
  friendsCache = {};
  writeStore('friends', {});
}

function ago(time) {
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60000));
  if (minutes < 1) return 'agora há pouco';
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.round(hours / 24);
  return `há ${days} ${days === 1 ? 'dia' : 'dias'}`;
}

// ---------- Senhas lembradas ----------

// A senha de um servidor só fica guardada cifrada pelo próprio Windows (DPAPI): só este
// usuário, neste PC, consegue abrir. O que vai para o disco é um texto ilegível.

async function sealSecret(text) {
  const bytes = await window.__TAURI__.core.invoke('protect_secret', { text });
  return btoa(String.fromCharCode(...bytes));
}

async function unsealSecret(sealed) {
  const data = Array.from(atob(sealed), (char) => char.charCodeAt(0));
  return window.__TAURI__.core.invoke('unprotect_secret', { data });
}

// Quem usou uma versão que guardava a senha em texto puro tem ela protegida na primeira abertura.
async function protectSavedPasswords() {
  const hubs = loadHubs();
  let changed = false;
  for (const hub of hubs) {
    if (typeof hub.password !== 'string') continue;
    try {
      if (hub.password) hub.sealed = await sealSecret(hub.password);
      delete hub.password;
      changed = true;
    } catch (error) {
      // Sem como proteger, é melhor esquecer a senha do que deixá-la à vista.
      console.warn(error);
      delete hub.password;
      changed = true;
    }
  }
  if (changed) saveHubs(hubs);
  return changed;
}

// ---------- Servidores de salas fixas ----------

function loadHubs() {
  const hubs = readStore('hubs', []);
  return Array.isArray(hubs) ? hubs : [];
}

function saveHubs(hubs) {
  writeStore('hubs', hubs);
}

function upsertHub(hub) {
  const hubs = loadHubs();
  const at = hubs.findIndex((item) => item.code === hub.code);
  if (at >= 0) hubs[at] = { ...hubs[at], ...hub };
  else hubs.push(hub);
  saveHubs(hubs);
}

function removeHub(code) {
  saveHubs(loadHubs().filter((hub) => hub.code !== code));
}

// ---------- Preferências ----------

function loadSettings() {
  return { ...DEFAULT_SETTINGS, ...readStore('settings', {}) };
}

function saveSettings(patch) {
  writeStore('settings', { ...loadSettings(), ...patch });
}
