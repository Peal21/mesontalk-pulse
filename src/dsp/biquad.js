/**
 * Second-order Butterworth biquad filter design & zero-phase filtfilt utilities.
 * Uses Direct Form II Transposed with reflection padding to eliminate phase lag
 * and startup edge transients on sliding PPG windows.
 */

export function designLowpass(fs, fc, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);

  const b0 = (1 - cosW0) / 2;
  const b1 = 1 - cosW0;
  const b2 = (1 - cosW0) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha;

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

export function designHighpass(fs, fc, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);

  const b0 = (1 + cosW0) / 2;
  const b1 = -(1 + cosW0);
  const b2 = (1 + cosW0) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha;

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

/**
 * Direct Form II Transposed biquad pass initialized at steady-state for x[0].
 */
export function applyBiquad(signal, coeffs) {
  const n = signal.length;
  const out = new Float64Array(n);
  if (n === 0) return out;

  const { b0, b1, b2, a1, a2 } = coeffs;
  const dcGain = (b0 + b1 + b2) / (1 + a1 + a2);
  const x0 = signal[0];

  // Steady-state initial conditions for constant input x0
  let z1 = x0 * (b1 + b2 - (a1 + a2) * dcGain);
  let z2 = x0 * (b2 - a2 * dcGain);

  for (let i = 0; i < n; i++) {
    const x = signal[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out[i] = y;
  }
  return out;
}

/**
 * Zero-phase forward-backward filter using odd-reflection padding at boundaries.
 */
export function filtfilt(signal, coeffs) {
  const n = signal.length;
  if (n < 8) return Float64Array.from(signal);

  const padLen = Math.min(24, n - 1);
  const padded = new Float64Array(n + 2 * padLen);

  // Odd reflection about endpoints: 2*x[0] - x[k]
  const first = signal[0];
  const last = signal[n - 1];
  for (let i = 0; i < padLen; i++) {
    padded[i] = 2 * first - signal[padLen - i];
  }
  for (let i = 0; i < n; i++) {
    padded[padLen + i] = signal[i];
  }
  for (let i = 0; i < padLen; i++) {
    padded[padLen + n + i] = 2 * last - signal[n - 2 - i];
  }

  const forward = applyBiquad(padded, coeffs);
  forward.reverse();
  const backward = applyBiquad(forward, coeffs);
  backward.reverse();

  return backward.slice(padLen, padLen + n);
}

/**
 * Removes linear trend (least-squares line) to eliminate slow baseline drift
 * before bandpass filtering.
 */
export function detrendLinear(signal) {
  const n = signal.length;
  const out = new Float64Array(n);
  if (n < 2) return out;

  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;

  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += signal[i];
    sumXX += i * i;
    sumXY += i * signal[i];
  }

  const denom = n * sumXX - sumX * sumX;
  const slope = Math.abs(denom) > 1e-12 ? (n * sumXY - sumX * sumY) / denom : 0;
  const intercept = (sumY - slope * sumX) / n;

  for (let i = 0; i < n; i++) {
    out[i] = signal[i] - (slope * i + intercept);
  }
  return out;
}

/**
 * 4th-order effective zero-phase Butterworth bandpass filter for PPG (0.65 - 3.5 Hz => 39 - 210 BPM).
 */
export function bandpassFilter(signal, fs, lowCutHz = 0.65, highCutHz = 3.5) {
  if (signal.length < 12) return Float64Array.from(signal);
  const detrended = detrendLinear(signal);
  const hpCoeffs = designHighpass(fs, lowCutHz);
  const lpCoeffs = designLowpass(fs, highCutHz);
  const hp = filtfilt(detrended, hpCoeffs);
  return filtfilt(hp, lpCoeffs);
}
