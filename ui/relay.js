'use strict';

// Convite pela internet, sem VPN e sem abrir porta no roteador: os PCs se
// encontram em servidores MQTT públicos, que só repassam mensagens cifradas com
// uma chave tirada do código do convite. Voz e tela continuam indo direto de um
// PC para o outro.

// Quem cria a sala fica nos dois; quem entra usa o primeiro que responder.
const BROKERS = [
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
];
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CHUNK = 24_000; // caracteres por envio, para caber no limite do servidor
const MAX_ASSEMBLED = 2_000_000;
const MAX_FRIENDS = 16;
const GAP = 150; // intervalo mínimo entre envios: rajadas são descartadas
const WINDOW = 8; // envios que podem esperar confirmação ao mesmo tempo
const RESEND = 2500;
const BEAT = 10_000;
const SILENCE_LIMIT = 35_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------- Código do convite ----------

function toHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomHex(length) {
  return toHex(crypto.getRandomValues(new Uint8Array(length)));
}

function newInviteCode() {
  // 16 letras de um alfabeto de 32: 80 bits sorteados.
  const letters = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => CODE_ALPHABET[byte % 32]);
  return letters.join('').match(/.{4}/g).join('-');
}

// Devolve o código arrumado, ou null se o texto for um endereço comum.
function parseInviteCode(text) {
  const code = String(text).replace(/\s+/g, '').toUpperCase();
  if (!/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(code)) return null;
  return code.replace(/O/g, '0').replace(/[IL]/g, '1');
}

// ---------- Cifragem ----------

async function roomKeys(code) {
  const secret = await crypto.subtle.importKey(
    'raw', encoder.encode(code.replace(/-/g, '')), 'HKDF', false, ['deriveBits', 'deriveKey'],
  );
  const derive = (info) => ({
    name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('flashcord-1'), info: encoder.encode(info),
  });
  const key = await crypto.subtle.deriveKey(
    derive('chave'), secret, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
  const id = new Uint8Array(await crypto.subtle.deriveBits(derive('topico'), secret, 128));
  return { key, topic: `flashcord/${toHex(id)}` };
}

// O tópico entra na conta, então uma mensagem não vale se for copiada para outro.
async function seal(key, topic, message) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(topic) },
    key,
    encoder.encode(JSON.stringify(message)),
  ));
  const bytes = new Uint8Array(iv.length + sealed.length);
  bytes.set(iv);
  bytes.set(sealed, iv.length);
  return bytes;
}

async function unseal(key, topic, bytes) {
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: encoder.encode(topic) },
      key,
      bytes.subarray(12),
    );
    return JSON.parse(decoder.decode(plain));
  } catch {
    return null; // lixo ou mensagem de quem não tem o código
  }
}

// ---------- MQTT 3.1.1 (só entrar, assinar um tópico e publicar) ----------

function mqttPacket(header, ...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const size = [];
  let length = total;
  do {
    const byte = length % 128;
    length = Math.floor(length / 128);
    size.push(length ? byte | 128 : byte);
  } while (length);
  const packet = new Uint8Array(1 + size.length + total);
  packet[0] = header;
  packet.set(size, 1);
  let at = 1 + size.length;
  for (const part of parts) {
    packet.set(part, at);
    at += part.length;
  }
  return packet;
}

function mqttString(text) {
  const bytes = encoder.encode(text);
  return new Uint8Array([bytes.length >> 8, bytes.length & 255, ...bytes]);
}

// Separa o primeiro pacote completo do que chegou, ou devolve null.
function readPacket(buffer) {
  let length = 0;
  for (let i = 1, factor = 1; i < buffer.length && i <= 4; i++, factor *= 128) {
    length += (buffer[i] & 127) * factor;
    if (buffer[i] & 128) continue;
    const end = i + 1 + length;
    if (buffer.length < end) return null;
    return { header: buffer[0], body: buffer.subarray(i + 1, end), rest: buffer.slice(end) };
  }
  return null;
}

function connectMqtt(url, topic, { message, close }) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, 'mqtt');
    socket.binaryType = 'arraybuffer';
    let buffer = new Uint8Array(0);
    let ready = false;
    let ping = null;
    const timeout = setTimeout(() => socket.close(), 7000);
    const write = (packet) => {
      if (socket.readyState === 1) socket.send(packet);
    };
    const client = {
      publish: (to, payload) => write(mqttPacket(0x30, mqttString(to), payload)),
      close() {
        clearInterval(ping);
        socket.onclose = null;
        write(new Uint8Array([0xe0, 0]));
        socket.close();
      },
    };

    function handle({ header, body }) {
      const type = header >> 4;
      if (type === 2) { // conexão aceita ou recusada
        if (body[1] !== 0) return socket.close();
        write(mqttPacket(0x82, new Uint8Array([0, 1]), mqttString(topic), new Uint8Array([0])));
      } else if (type === 9) { // assinatura aceita ou recusada
        if (body[2] === 0x80) return socket.close();
        ready = true;
        clearTimeout(timeout);
        ping = setInterval(() => write(new Uint8Array([0xc0, 0])), 30_000);
        resolve(client);
      } else if (type === 3) { // mensagem recebida
        const skip = 2 + ((body[0] << 8) | body[1]) + (header & 6 ? 2 : 0);
        message(body.slice(skip));
      }
    }

    socket.onopen = () => write(mqttPacket(
      0x10,
      mqttString('MQTT'),
      new Uint8Array([4, 2, 0, 60]), // versão 3.1.1, sessão limpa, 60 s
      mqttString(`fc${randomHex(8)}`),
    ));
    socket.onmessage = ({ data }) => {
      const chunk = new Uint8Array(data);
      const joined = new Uint8Array(buffer.length + chunk.length);
      joined.set(buffer);
      joined.set(chunk, buffer.length);
      buffer = joined;
      for (let packet = readPacket(buffer); packet; packet = readPacket(buffer)) {
        buffer = packet.rest;
        handle(packet);
      }
      if (buffer.length > MAX_ASSEMBLED) socket.close();
    };
    socket.onclose = () => {
      clearTimeout(timeout);
      clearInterval(ping);
      if (ready) close();
      else reject(new Error(`sem acesso a ${url}`));
    };
  });
}

// ---------- Um "fio" entre o dono da sala e um amigo ----------

// O servidor pode perder mensagens, então o fio numera, agrupa, cifra, confirma
// e reenvia. Entrega cada item uma vez, na ordem, ou avisa que a ligação caiu.
function wire(key, mqtt, outTopic, client, onItem, onLost) {
  const pending = []; // [tipo, texto, continua] ainda não enviados
  const unacked = new Map(); // número do envio -> { items, first, last }
  let sent = 0;
  let expected = 1;
  let ackDue = false;
  let parts = '';
  let lastSend = 0;
  let heard = Date.now();
  let stopped = false;
  let finishing = false;
  let queue = Promise.resolve();

  function transmit(n, items) {
    lastSend = Date.now();
    ackDue = false;
    const frame = { c: client, a: expected - 1, n, items };
    queue = queue.then(async () => mqtt.publish(outTopic, await seal(key, outTopic, frame))).catch(console.warn);
  }

  // No máximo um envio por vez: reenvio, depois novidade, depois só confirmação.
  function pump() {
    const now = Date.now();
    if (stopped || now - lastSend < GAP) return;
    for (const [n, entry] of unacked) {
      if (now - entry.last < (finishing ? 600 : RESEND)) continue;
      entry.last = now;
      return transmit(n, entry.items);
    }
    if (pending.length && unacked.size < WINDOW) {
      const items = [pending.shift()];
      let size = items[0][1].length;
      while (pending.length && size + pending[0][1].length <= CHUNK) {
        size += pending[0][1].length;
        items.push(pending.shift());
      }
      unacked.set(++sent, { items, first: now, last: now });
      transmit(sent, items);
    } else if (ackDue || now - lastSend > BEAT) {
      transmit(0, []); // confirmação, que também serve de sinal de vida
    }
  }

  const timer = setInterval(() => {
    const now = Date.now();
    const stuck = [...unacked.values()].some((entry) => now - entry.first > SILENCE_LIMIT);
    if (stuck || now - heard > SILENCE_LIMIT) lose();
    else pump();
  }, GAP);

  function stop() {
    stopped = true;
    clearInterval(timer);
  }

  function lose() {
    if (stopped) return;
    stop();
    onLost();
  }

  function send(kind, text = '') {
    let at = 0;
    do {
      const piece = text.slice(at, at + CHUNK);
      at += CHUNK;
      pending.push([kind, piece, at < text.length]);
    } while (at < text.length);
    pump();
  }

  return {
    send,
    stop,
    receive({ a, n, items }) {
      if (stopped) return;
      heard = Date.now();
      for (const number of unacked.keys()) if (number <= a) unacked.delete(number);
      if (!n) return;
      ackDue = true;
      if (n !== expected) return; // repetido ou fora de ordem: o outro lado reenvia
      expected += 1;
      for (const [kind, text, more] of items) {
        parts += text;
        if (parts.length > MAX_ASSEMBLED) return lose();
        if (more) continue;
        const full = parts;
        parts = '';
        onItem(kind, full);
      }
    },
    // Despede-se e para; espera a confirmação por no máximo 2 segundos.
    finish() {
      if (stopped || finishing) return Promise.resolve();
      finishing = true;
      send('close');
      const limit = Date.now() + 2000;
      return new Promise((resolve) => {
        const check = setInterval(() => {
          if (!stopped && (pending.length || unacked.size) && Date.now() < limit) return;
          clearInterval(check);
          stop();
          resolve();
        }, 100);
      });
    },
  };
}

// Executa uma coisa de cada vez, na ordem em que chegou.
function inOrder() {
  let queue = Promise.resolve();
  return (task) => {
    queue = queue.then(task).catch(console.warn);
  };
}

// ---------- Lado de quem entra ----------

// Mesma cara de um WebSocket, para o resto do app não precisar saber a diferença.
class RelaySocket {
  constructor(code, brokers = BROKERS) {
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.attempts = [];
    this.winner = null;
    this.start(code, brokers).catch((error) => {
      console.warn(error);
      this.end();
    });
  }

  // Tenta em todos os servidores; vale o primeiro em que o dono da sala responder.
  async start(code, brokers) {
    const { key, topic } = await roomKeys(code);
    const results = await Promise.allSettled(brokers.map((url) => this.attempt(url, key, topic)));
    if (results.every((result) => result.status === 'rejected')) this.end();
  }

  async attempt(url, key, topic) {
    const id = randomHex(12);
    const inbox = `${topic}/c/${id}`;
    const next = inOrder();
    const attempt = { mqtt: null, wire: null };
    attempt.mqtt = await connectMqtt(url, inbox, {
      message: (bytes) => next(async () => {
        const frame = await unseal(key, inbox, bytes);
        if (frame && frame.c === id) attempt.wire?.receive(frame);
      }),
      close: () => {
        attempt.wire?.stop();
        if (this.winner === attempt) this.end();
      },
    });
    if (this.readyState === 3 || this.winner) return attempt.mqtt.close();
    attempt.wire = wire(
      key, attempt.mqtt, `${topic}/h`, id,
      (kind, text) => this.item(attempt, kind, text),
      () => {
        if (this.winner === attempt) this.end();
      },
    );
    this.attempts.push(attempt);
    attempt.wire.send('open');
  }

  item(attempt, kind, text) {
    if (this.readyState === 3) return;
    if (!this.winner && kind === 'ok') {
      this.winner = attempt;
      for (const other of this.attempts) if (other !== attempt) this.discard(other);
      attempt.wire.send('go', text);
      this.readyState = 1;
      this.onopen?.();
    } else if (this.winner === attempt) {
      if (kind === 'data') this.onmessage?.({ data: text });
      else if (kind === 'close') this.end();
    }
  }

  discard(attempt) {
    attempt.wire.stop();
    attempt.mqtt.close();
  }

  send(text) {
    if (this.readyState === 1) this.winner.wire.send('data', text);
  }

  // Encerrado pelo outro lado ou por falha.
  end() {
    if (this.readyState === 3) return;
    this.close();
    this.onclose?.();
  }

  // Encerrado por quem está usando.
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const attempt of this.attempts) {
      if (attempt === this.winner) attempt.wire.finish().then(() => attempt.mqtt.close());
      else this.discard(attempt);
    }
  }
}

// ---------- Lado de quem criou a sala ----------

// Cada amigo vira uma conexão comum com o servidor da sala, neste mesmo PC.
// status(true) quando o convite funciona; status(false) se nenhum servidor responde.
function hostInvite(code, localUrl, status, brokers = BROKERS) {
  const lines = brokers.map((url) => ({
    url, mqtt: null, down: false, retry: null, friends: new Map(), leaving: new Map(),
  }));
  let closed = false;
  let online = null;

  function report() {
    const now = lines.some((line) => line.mqtt);
    if (closed || now === online || (!now && !lines.every((line) => line.down))) return;
    online = now;
    status(now);
  }

  function drop(line, id) {
    const friend = line.friends.get(id);
    if (!friend) return Promise.resolve();
    line.friends.delete(id);
    clearTimeout(friend.pending);
    if (friend.socket) {
      friend.socket.onclose = null;
      friend.socket.close();
    }
    line.leaving.set(id, friend.wire); // ainda recebe a confirmação da despedida
    return friend.wire.finish().then(() => line.leaving.delete(id));
  }

  // Só liga o amigo à sala depois que ele devolve a senha de uso único: assim,
  // regravar mensagens antigas não cria ninguém de mentira.
  function attach(line, id, friend) {
    const socket = (friend.socket = new WebSocket(localUrl));
    socket.onopen = () => friend.waiting.splice(0).forEach((text) => socket.send(text));
    socket.onmessage = ({ data }) => friend.wire.send('data', data);
    socket.onclose = () => drop(line, id);
  }

  function item(line, id, friend, kind, text) {
    if (line.friends.get(id) !== friend) return;
    if (kind === 'open') {
      friend.wire.send('ok', friend.token);
    } else if (kind === 'go' && !friend.socket && text === friend.token) {
      clearTimeout(friend.pending);
      attach(line, id, friend);
    } else if (kind === 'data' && friend.socket) {
      if (friend.socket.readyState === 1) friend.socket.send(text);
      else friend.waiting.push(text);
    } else if (kind === 'close') {
      drop(line, id);
    }
  }

  function receive(line, key, topic, frame) {
    const id = frame.c;
    if (!/^[0-9a-f]{24}$/.test(id)) return;
    if (line.leaving.has(id)) return line.leaving.get(id).receive(frame);
    let friend = line.friends.get(id);
    if (!friend) {
      const opening = frame.n === 1 && frame.items?.[0]?.[0] === 'open';
      if (!opening || line.friends.size >= MAX_FRIENDS) return;
      friend = { socket: null, waiting: [], token: randomHex(16) };
      friend.wire = wire(
        key, line.mqtt, `${topic}/c/${id}`, id,
        (kind, text) => item(line, id, friend, kind, text),
        () => drop(line, id),
      );
      friend.pending = setTimeout(() => drop(line, id), 12_000);
      line.friends.set(id, friend);
    }
    friend.wire.receive(frame);
  }

  async function listen(line, key, topic) {
    if (closed) return;
    const inbox = `${topic}/h`;
    const next = inOrder();
    const again = () => {
      line.mqtt = null;
      line.down = true;
      report();
      if (!closed) line.retry = setTimeout(() => listen(line, key, topic), 5000);
    };
    try {
      const mqtt = await connectMqtt(line.url, inbox, {
        message: (bytes) => next(async () => {
          const frame = await unseal(key, inbox, bytes);
          if (frame && !closed && line.mqtt) receive(line, key, topic, frame);
        }),
        close: () => {
          for (const id of [...line.friends.keys()]) drop(line, id);
          again();
        },
      });
      if (closed) return mqtt.close();
      line.mqtt = mqtt;
      line.down = false;
      report();
    } catch (error) {
      console.warn(error);
      again();
    }
  }

  roomKeys(code).then(({ key, topic }) => lines.forEach((line) => listen(line, key, topic)));

  return {
    code,
    close() {
      if (closed) return;
      closed = true;
      for (const line of lines) {
        clearTimeout(line.retry);
        const goodbyes = [...line.friends.keys()].map((id) => drop(line, id));
        Promise.all(goodbyes).then(() => line.mqtt?.close());
      }
    },
  };
}
