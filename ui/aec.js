'use strict';

// Roda no AudioWorklet. Ao compartilhar a tela com o som do PC, o áudio do
// sistema traz junto as vozes dos amigos que o próprio app está tocando, e eles
// ouviriam a si mesmos. Aqui sai do áudio do sistema o que o app tocou.
//
// Entrada 0: áudio do sistema. Entrada 1: tudo o que o app toca (a referência).
// O caminho entre os dois é só um atraso e um volume. O aec-worker.js, num
// Worker, mede esse caminho de tempos em tempos (atraso e um filtro curto) e
// manda o resultado para cá; este arquivo só aplica o filtro a cada amostra.

const SIZE = 1 << 17; // memória de uns 2,7 segundos
const MASK = SIZE - 1;
const WINDOW = 32768; // trecho que o Worker analisa
const MAX_LAG = 24000; // até 0,5 s de atraso

class EchoCanceller extends AudioWorkletProcessor {
  constructor() {
    super();
    this.system = new Float32Array(SIZE);
    this.reference = new Float32Array(SIZE);
    this.count = 0;
    this.taps = 33;
    this.weights = new Float32Array(this.taps);
    this.target = new Float32Array(this.taps);
    this.delay = 0;
    this.locked = false;
    this.lastAsk = 0;
    this.worker = null;
    this.energyIn = 0;
    this.energyOut = 0;
    this.worse = 0;
    this.port.onmessage = ({ data }) => {
      if (data.worker) {
        this.worker = data.worker;
        this.worker.onmessage = ({ data: found }) => this.use(found);
      }
    };
  }

  use({ lag, taps, score, explained }) {
    if (!taps || !(score > 0.05) || !(explained > 0.02)) return;
    this.delay = lag;
    this.target.set(taps);
    if (!this.locked) {
      this.weights.set(taps);
      this.locked = true;
    }
    this.port.postMessage({ locked: true, lag, score, explained });
  }

  // Copia as últimas `length` amostras de um anel, em ordem.
  recent(ring, length) {
    const out = new Float32Array(length);
    const start = this.count - length;
    for (let i = 0; i < length; i++) out[i] = ring[(start + i) & MASK];
    return out;
  }

  ask() {
    if (!this.worker || this.count < WINDOW + MAX_LAG) return;
    const interval = this.locked ? sampleRate * 2 : sampleRate * 0.7;
    if (this.count - this.lastAsk < interval) return;
    this.lastAsk = this.count;
    const system = this.recent(this.system, WINDOW);
    const reference = this.recent(this.reference, WINDOW + MAX_LAG);
    this.worker.postMessage({ system, reference, maxLag: MAX_LAG, taps: this.taps }, [system.buffer, reference.buffer]);
  }

  process(inputs, outputs) {
    const system = inputs[0]?.[0];
    const reference = inputs[1]?.[0];
    const output = outputs[0][0];
    const taps = this.taps;
    const weights = this.weights;
    const half = (taps - 1) >> 1;
    let blockIn = 0;
    let blockOut = 0;

    // O filtro novo entra aos poucos, para não estalar.
    if (this.locked) {
      for (let k = 0; k < taps; k++) weights[k] += (this.target[k] - weights[k]) * 0.2;
    }
    const base = Math.max(0, this.delay - half);

    for (let i = 0; i < output.length; i++) {
      const l = system ? system[i] : 0;
      this.system[this.count & MASK] = l;
      this.reference[this.count & MASK] = reference ? reference[i] : 0;
      let out = l;
      if (this.locked) {
        const newest = this.count - base;
        let estimate = 0;
        for (let k = 0; k < taps; k++) estimate += weights[k] * this.reference[(newest - k) & MASK];
        out = l - estimate;
      }
      output[i] = out;
      blockIn += l * l;
      blockOut += out * out;
      this.count++;
    }

    // Se o filtro piorar o som por muito tempo, recomeça do zero.
    if (this.locked) {
      this.energyIn += blockIn;
      this.energyOut += blockOut;
      if (this.energyIn > 1e-4) {
        this.worse = this.energyOut > this.energyIn * 1.5 ? this.worse + 1 : 0;
        this.energyIn = this.energyOut = 0;
        if (this.worse > 25) {
          this.weights.fill(0);
          this.target.fill(0);
          this.locked = false;
          this.worse = 0;
          this.port.postMessage({ locked: false });
        }
      }
    }
    this.ask();
    return true;
  }
}

registerProcessor('echo-canceller', EchoCanceller);
