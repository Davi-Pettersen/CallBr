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
  return { id: profile.id, color: profile.color, emoji: profile.emoji };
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
  node.textContent = emoji || initials(name);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// ---------- Amigos já encontrados (cache local) ----------

function loadFriends() {
  return readStore('friends', {});
}

function rememberFriend(id, name, profile) {
  // Quem manda o perfil é outro PC: confere o formato antes de guardar.
  if (typeof profile?.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(profile.id)) return;
  const friends = loadFriends();
  friends[profile.id] = {
    name: String(name).slice(0, 24),
    color: Number.isInteger(profile.color) ? profile.color : null,
    emoji: typeof profile.emoji === 'string' ? [...profile.emoji].slice(0, 4).join('') : '',
    seen: Date.now(),
  };
  const keep = Object.entries(friends)
    .sort((a, b) => b[1].seen - a[1].seen)
    .slice(0, MAX_KNOWN_FRIENDS);
  writeStore('friends', Object.fromEntries(keep));
}

function recentFriends(limit = 6) {
  return Object.entries(loadFriends())
    .sort((a, b) => b[1].seen - a[1].seen)
    .slice(0, limit)
    .map(([id, friend]) => ({ id, ...friend }));
}

function forgetFriends() {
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
