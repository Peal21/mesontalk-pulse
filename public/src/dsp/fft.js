/**
 * Radix-2 Cooley-Tukey FFT, Hann windowing, parabolic bin interpolation,
 * and harmonic-aware spectral heart-rate estimation.
 */

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * In-place radix-2 complex FFT.
 * re and im must have length equal to a power of 2.
 */
export function fftInPlace(re, im) {
  const n = re.length;
  if (n <= 1) return;

  // Bit-reversal permutation
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(ang);
    const wStepIm = Math.sin(ang);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const idxEven = i + k;
        const idxOdd = idxEven + half;

        const tRe = wRe * re[idxOdd] - wIm * im[idxOdd];
        const tIm = wRe * im[idxOdd] + wIm * re[idxOdd];

        re[idxOdd] = re[idxEven] - tRe;
        im[idxOdd] = im[idxEven] - tIm;
        re[idxEven] += tRe;
        im[idxEven] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Estimates heart rate from the power spectral density of a filtered PPG signal.
 * Returns candidate frequency, BPM, spectral SNR, and spectrum array for diagnostics.
 */
export function estimateSpectralHR(signal, fs, minHz = 0.68, maxHz = 3.4) {
  const n = signal.length;
  if (n < 32) {
    return { bpm: null, freqHz: null, snr: 0, confidence: 0, candidates: [] };
  }

  let mean = 0;
  for (let i = 0; i < n; i++) mean += signal[i];
  mean /= n;

  const fftSize = Math.max(2048, nextPow2(n * 4));
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);

  // Apply Hann window
  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    re[i] = (signal[i] - mean) * w;
  }

  fftInPlace(re, im);

  const binHz = fs / fftSize;
  const minBin = Math.max(1, Math.floor(minHz / binHz));
  const maxBin = Math.min(Math.floor(fftSize / 2) - 2, Math.ceil(maxHz / binHz));

  const power = new Float64Array(maxBin + 2);
  let totalBandPower = 0;
  for (let k = minBin - 1; k <= maxBin + 1; k++) {
    if (k < 1) continue;
    const p = re[k] * re[k] + im[k] * im[k];
    power[k] = p;
    if (k >= minBin && k <= maxBin) {
      totalBandPower += p;
    }
  }

  if (totalBandPower <= 1e-18) {
    return { bpm: null, freqHz: null, snr: 0, confidence: 0, candidates: [] };
  }

  // Find local maxima in [minBin, maxBin]
  const peaks = [];
  for (let k = minBin; k <= maxBin; k++) {
    if (power[k] >= power[k - 1] && power[k] >= power[k + 1] && power[k] > 0) {
      const alpha = Math.log(power[k - 1] + 1e-18);
      const beta = Math.log(power[k] + 1e-18);
      const gamma = Math.log(power[k + 1] + 1e-18);
      const denom = alpha - 2 * beta + gamma;
      const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (alpha - gamma) / denom)) : 0;
      const freqHz = (k + delta) * binHz;
      peaks.push({ bin: k, freqHz, bpm: freqHz * 60, power: power[k] });
    }
  }

  if (peaks.length === 0) {
    return { bpm: null, freqHz: null, snr: 0, confidence: 0, candidates: [] };
  }

  peaks.sort((a, b) => b.power - a.power);

  let best = peaks[0];

  // Subharmonic check: if top peak > 105 BPM and ~half its frequency has >= 45% power,
  // the top peak may be a strong 2nd harmonic (e.g. pronounced dicrotic notch).
  if (best.freqHz > 1.75) {
    const halfHz = best.freqHz * 0.5;
    if (halfHz >= minHz) {
      const subPeak = peaks.find((p) => Math.abs(p.freqHz - halfHz) <= 0.14);
      if (subPeak && subPeak.power >= 0.45 * best.power) {
        best = subPeak;
      }
    }
  }

  // Compute Signal-to-Noise Ratio around fundamental (+/- 0.18 Hz) + 2nd harmonic (+/- 0.18 Hz)
  const halfWidthBins = Math.max(1, Math.round(0.18 / binHz));
  let signalPower = 0;
  const harmonicBin = Math.round((best.freqHz * 2) / binHz);
  for (let k = minBin; k <= maxBin; k++) {
    const nearFund = Math.abs(k - best.bin) <= halfWidthBins;
    const nearHarm = Math.abs(k - harmonicBin) <= halfWidthBins;
    if (nearFund || nearHarm) {
      signalPower += power[k];
    }
  }

  const noisePower = Math.max(1e-18, totalBandPower - signalPower);
  const snrRatio = signalPower / noisePower;
  const snrDb = 10 * Math.log10(Math.max(1e-6, snrRatio));

  // Normalize confidence [0..1] from spectral purity
  const purity = signalPower / totalBandPower;
  const confidence = Math.max(0, Math.min(1, (purity - 0.18) / 0.62));

  return {
    bpm: best.bpm,
    freqHz: best.freqHz,
    snr: snrDb,
    purity,
    confidence,
    candidates: peaks.slice(0, 4),
  };
}
