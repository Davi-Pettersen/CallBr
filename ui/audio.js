'use strict';

// Áudio do app: contexto de som, efeitos sonoros e o tratamento do som do PC
// quando a tela é compartilhada.

let workletLoaded = null;

function initAudio(current) {
  const ctx = new AudioContext({ latencyHint: 'interactive' });
  current.audio = ctx;
  // Tudo o que o app toca passa pela "referência", usada para tirar o eco do som do PC.
  current.ref = ctx.createGain();
  current.bus = ctx.createGain();
  current.bus.connect(ctx.destination);
  current.bus.connect(current.ref);
  applyContextOutput(ctx);
}

function applyContextOutput(ctx) {
  const id = document.getElementById('speaker-device')?.value ?? '';
  ctx?.setSinkId?.(id).catch(console.warn);
}

// ---------- Efeitos sonoros ----------

const SOUNDS = {
  enter: [
    { f: 523.25, t: 0, d: 0.11, type: 'triangle' },
    { f: 659.25, t: 0.09, d: 0.11, type: 'triangle' },
    { f: 783.99, t: 0.18, d: 0.2, type: 'triangle' },
  ],
  join: [
    { f: 659.25, t: 0, d: 0.1, type: 'triangle' },
    { f: 880, t: 0.09, d: 0.17, type: 'triangle' },
  ],
  leave: [
    { f: 880, t: 0, d: 0.1, type: 'triangle' },
    { f: 587.33, t: 0.09, d: 0.17, type: 'triangle' },
  ],
  message: [
    { f: 620, to: 900, t: 0, d: 0.09, gain: 0.16 },
    { f: 900, t: 0.07, d: 0.13, gain: 0.1 },
  ],
  mute: [{ f: 420, t: 0, d: 0.07, gain: 0.12 }],
  unmute: [{ f: 640, t: 0, d: 0.07, gain: 0.12 }],
};

let lastSound = 0;

function playSound(kind) {
  const current = session;
  const settings = loadSettings();
  if (!current?.audio || !settings.sounds || settings.volume <= 0) return;
  const now = performance.now();
  if (kind === 'message' && now - lastSound < 350) return;
  lastSound = now;
  const ctx = current.audio;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const start = ctx.currentTime;
  for (const note of SOUNDS[kind] ?? []) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const from = start + note.t;
    osc.type = note.type ?? 'sine';
    osc.frequency.setValueAtTime(note.f, from);
    if (note.to) osc.frequency.exponentialRampToValueAtTime(note.to, from + note.d);
    const peak = Math.max(0.0002, (note.gain ?? 0.2) * settings.volume);
    gain.gain.setValueAtTime(0.0001, from);
    gain.gain.exponentialRampToValueAtTime(peak, from + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, from + note.d);
    osc.connect(gain).connect(current.bus);
    osc.start(from);
    osc.stop(from + note.d + 0.05);
  }
}

// ---------- Referência para o cancelador de eco ----------

// Copia um áudio recebido para a referência, com o mesmo volume que a pessoa ouve.
function tapStream(current, stream, volume) {
  if (!current.audio || !stream.getAudioTracks().length) return null;
  const source = current.audio.createMediaStreamSource(stream);
  const gain = current.audio.createGain();
  gain.gain.value = volume;
  source.connect(gain).connect(current.ref);
  return {
    gain,
    stop() {
      source.disconnect();
      gain.disconnect();
    },
  };
}

// ---------- Som do PC ao compartilhar a tela ----------

// O Windows 10 anterior à build 20348 não deixa o navegador excluir o áudio do
// próprio app (restrictOwnAudio fica falso), então as vozes dos amigos voltariam
// na transmissão. O cancelador tira a mistura que o app tocou do áudio capturado.
async function prepareShareAudio(current, capture, settings) {
  const [video] = capture.getVideoTracks();
  const [audio] = capture.getAudioTracks();
  const native = audio?.getSettings().restrictOwnAudio === true;
  if (!audio || !settings.cancelEcho || native) {
    return { stream: capture, processed: false, stop() {} };
  }
  const ctx = current.audio;
  await (workletLoaded ??= ctx.audioWorklet.addModule('aec.js'));

  const source = ctx.createMediaStreamSource(new MediaStream([audio]));
  const node = new AudioWorkletNode(ctx, 'echo-canceller', {
    numberOfInputs: 2,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  const destination = ctx.createMediaStreamDestination();
  source.connect(node, 0, 0);
  current.ref.connect(node, 0, 1);
  node.connect(destination);

  const worker = new Worker('aec-worker.js');
  const channel = new MessageChannel();
  worker.postMessage({ port: channel.port2 }, [channel.port2]);
  const status = { locked: false, lag: 0 };
  node.port.onmessage = ({ data }) => Object.assign(status, data);
  node.port.postMessage({ worker: channel.port1 }, [channel.port1]);

  const stream = new MediaStream([video, destination.stream.getAudioTracks()[0]]);
  return {
    stream,
    processed: true,
    status,
    stop() {
      source.disconnect();
      node.disconnect();
      try {
        current.ref.disconnect(node);
      } catch {
        // já desligado
      }
      worker.terminate();
      stopTracks(destination.stream);
    },
  };
}
