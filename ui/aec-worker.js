'use strict';

// Mede o caminho entre o que o app tocou e o áudio do sistema: primeiro o
// atraso (correlação por FFT), depois um filtro curto pelo método dos mínimos
// quadrados. Fica num Worker para não pesar na tela nem no áudio.

const transforms = new Map();

function plan(size) {
  if (transforms.has(size)) return transforms.get(size);
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / size);
    sin[i] = Math.sin((2 * Math.PI * i) / size);
  }
  const reverse = new Uint32Array(size);
  const bits = Math.log2(size);
  for (let i = 0; i < size; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    reverse[i] = r;
  }
  const result = { cos, sin, reverse };
  transforms.set(size, result);
  return result;
}

// FFT in-place; inverse=true faz a transformada inversa (sem dividir por N).
function fft(re, im, inverse) {
  const size = re.length;
  const { cos, sin, reverse } = plan(size);
  for (let i = 0; i < size; i++) {
    const j = reverse[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  const sign = inverse ? 1 : -1;
  for (let length = 2; length <= size; length <<= 1) {
    const half = length >> 1;
    const stride = size / length;
    for (let start = 0; start < size; start += length) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * stride];
        const wi = sign * sin[k * stride];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

// Resolve A·w = b (A simétrica positiva) por Cholesky.
function solve(a, b, n) {
  const l = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = a[i * n + j];
      for (let k = 0; k < j; k++) sum -= l[i * n + k] * l[j * n + k];
      if (i === j) {
        if (sum <= 1e-18) return null;
        l[i * n + i] = Math.sqrt(sum);
      } else {
        l[i * n + j] = sum / l[j * n + j];
      }
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= l[i * n + k] * y[k];
    y[i] = sum / l[i * n + i];
  }
  const w = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i];
    for (let k = i + 1; k < n; k++) sum -= l[k * n + i] * w[k];
    w[i] = sum / l[i * n + i];
  }
  return w;
}

// system: o trecho mais recente do áudio do sistema (A amostras).
// reference: o que o app tocou, com maxLag amostras a mais no começo.
function estimate(system, reference, maxLag, taps) {
  const a = system.length;
  const b = reference.length;
  let size = 1;
  while (size < b) size <<= 1;
  const ar = new Float64Array(size);
  const ai = new Float64Array(size);
  const br = new Float64Array(size);
  const bi = new Float64Array(size);
  let energySystem = 0;
  for (let i = 0; i < a; i++) {
    ar[i] = system[i];
    energySystem += system[i] * system[i];
  }
  const prefix = new Float64Array(b + 1);
  for (let i = 0; i < b; i++) {
    br[i] = reference[i];
    prefix[i + 1] = prefix[i] + reference[i] * reference[i];
  }
  if (energySystem < 1e-9 || prefix[b] < 1e-9) return { lag: 0, score: 0 };

  // Atraso: onde system[t] mais se parece com reference[t - atraso].
  fft(ar, ai, false);
  fft(br, bi, false);
  for (let i = 0; i < size; i++) {
    const re = ar[i] * br[i] + ai[i] * bi[i];
    const im = ar[i] * bi[i] - ai[i] * br[i];
    ar[i] = re;
    ai[i] = im;
  }
  fft(ar, ai, true);
  let best = 0;
  let bestShift = 0;
  for (let shift = 0; shift <= maxLag; shift++) {
    const energyReference = prefix[shift + a] - prefix[shift];
    if (energyReference < 1e-9) continue;
    const score = ar[shift] / size / Math.sqrt(energySystem * energyReference);
    if (score > best) {
      best = score;
      bestShift = shift;
    }
  }
  const half = (taps - 1) >> 1;
  // Precisa de folga dos dois lados para o filtro caber na memória.
  const shift = Math.min(Math.max(bestShift, half), maxLag - half);
  const lag = maxLag - shift;

  // Filtro: system[n] ≈ soma de w[i] * reference[n + shift + half - i].
  const start = shift + half;
  const autocorrelation = new Float64Array(taps);
  for (let m = 0; m < taps; m++) {
    let sum = 0;
    for (let n = Math.max(m, 0); n < a; n++) sum += reference[start + n] * reference[start + n - m];
    autocorrelation[m] = sum;
  }
  const cross = new Float64Array(taps);
  for (let i = 0; i < taps; i++) {
    let sum = 0;
    for (let n = 0; n < a; n++) sum += system[n] * reference[start + n - i];
    cross[i] = sum;
  }
  const matrix = new Float64Array(taps * taps);
  const ridge = 1e-4 * autocorrelation[0] + 1e-12;
  for (let i = 0; i < taps; i++) {
    for (let j = 0; j < taps; j++) matrix[i * taps + j] = autocorrelation[Math.abs(i - j)] + (i === j ? ridge : 0);
  }
  const solution = solve(matrix, cross, taps);
  if (!solution) return { lag, score: best };
  let explained = 0;
  for (let i = 0; i < taps; i++) explained += solution[i] * cross[i];
  return { lag, score: best, explained: explained / energySystem, taps: Float32Array.from(solution) };
}

self.onmessage = ({ data }) => {
  if (!data.port) return;
  const port = data.port;
  port.onmessage = ({ data: snapshot }) => {
    const result = estimate(snapshot.system, snapshot.reference, snapshot.maxLag, snapshot.taps);
    port.postMessage(result, result.taps ? [result.taps.buffer] : []);
  };
};
