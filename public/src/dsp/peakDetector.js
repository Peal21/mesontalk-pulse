/**
 * Adaptive systolic peak detector, IBI outlier rejection, and HRV (RMSSD / SDNN) computation.
 */

function median(arr) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function stdDev(arr) {
  if (arr.length < 2) return 0;
  const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
  let variance = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - mean;
    variance += d * d;
  }
  return Math.sqrt(variance / (arr.length - 1));
}

/**
 * Detects systolic peaks on a zero-phase bandpass-filtered inverted PPG signal.
 * Returns sub-sample interpolated peak timestamps (seconds from window start) and indices.
 */
export function detectSystolicPeaks(filtered, fs, expectedFreqHz = null) {
  const n = filtered.length;
  if (n < Math.round(fs * 1.5)) {
    return { peakIndices: [], peakTimesSec: [], peakAmplitudes: [] };
  }

  // Global & local RMS amplitude to ignore noise ripples
  let sumSq = 0;
  for (let i = 0; i < n; i++) sumSq += filtered[i] * filtered[i];
  const rms = Math.sqrt(sumSq / n);
  if (rms < 1e-7) {
    return { peakIndices: [], peakTimesSec: [], peakAmplitudes: [] };
  }

  // Refractory period: either 280 ms (~214 BPM max) or 58% of expected period (blocks dicrotic notch!)
  const baseMinSec = 0.28;
  const adaptiveMinSec =
    expectedFreqHz && expectedFreqHz >= 0.65 && expectedFreqHz <= 3.5
      ? Math.max(baseMinSec, 0.56 / expectedFreqHz)
      : baseMinSec;
  const minDistSamples = Math.max(2, Math.round(adaptiveMinSec * fs));

  const halfWin = Math.round(0.75 * fs);
  const rawPeaks = [];

  // Skip 0.15s edge samples to avoid boundary artifacts
  const edgeMargin = Math.min(Math.round(0.15 * fs), Math.floor(n / 10));
  for (let i = Math.max(1, edgeMargin); i < n - 1 - edgeMargin; i++) {
    const v = filtered[i];
    if (v <= filtered[i - 1] || v < filtered[i + 1]) continue;
    if (v <= 0) continue;

    // Local RMS around sample i for adaptive threshold under amplitude modulation
    const start = Math.max(0, i - halfWin);
    const end = Math.min(n, i + halfWin);
    let localSq = 0;
    for (let k = start; k < end; k++) localSq += filtered[k] * filtered[k];
    const localRms = Math.sqrt(localSq / (end - start));

    const threshold = Math.max(0.28 * rms, 0.36 * localRms);
    if (v >= threshold) {
      rawPeaks.push({ idx: i, val: v });
    }
  }

  // Enforce refractory period keeping the tallest peak within any conflict window
  const accepted = [];
  for (const cand of rawPeaks) {
    if (accepted.length === 0) {
      accepted.push(cand);
      continue;
    }
    const prev = accepted[accepted.length - 1];
    if (cand.idx - prev.idx < minDistSamples) {
      if (cand.val > prev.val) {
        accepted[accepted.length - 1] = cand;
      }
    } else {
      accepted.push(cand);
    }
  }

  const peakIndices = [];
  const peakTimesSec = [];
  const peakAmplitudes = [];

  for (const p of accepted) {
    const i = p.idx;
    const y0 = filtered[i - 1];
    const y1 = filtered[i];
    const y2 = filtered[i + 1];
    const denom = y0 - 2 * y1 + y2;
    const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / denom)) : 0;

    peakIndices.push(i);
    peakTimesSec.push((i + delta) / fs);
    peakAmplitudes.push(y1);
  }

  return { peakIndices, peakTimesSec, peakAmplitudes };
}

/**
 * Cleans Inter-Beat Intervals (IBIs) and computes BPM + HRV metrics (RMSSD, SDNN).
 */
export function analyzeIBIs(peakTimesSec) {
  if (peakTimesSec.length < 3) {
    return {
      bpm: null,
      validIBIs: [],
      rmssdMs: null,
      sdnnMs: null,
      consistency: 0,
      beatCount: peakTimesSec.length,
    };
  }

  const rawIBIs = [];
  for (let i = 1; i < peakTimesSec.length; i++) {
    const dt = peakTimesSec[i] - peakTimesSec[i - 1];
    if (dt >= 0.28 && dt <= 1.55) {
      rawIBIs.push({ dt, index: i - 1 });
    }
  }

  if (rawIBIs.length < 2) {
    return {
      bpm: null,
      validIBIs: [],
      rmssdMs: null,
      sdnnMs: null,
      consistency: 0,
      beatCount: peakTimesSec.length,
    };
  }

  const med = median(rawIBIs.map((x) => x.dt));
  // Keep IBIs within +/- 22% of median (rejects missed beats or motion spikes)
  const validEntries = rawIBIs.filter((x) => Math.abs(x.dt - med) <= 0.22 * med);
  const validIBIs = validEntries.map((x) => x.dt);

  if (validIBIs.length < 2) {
    return {
      bpm: null,
      validIBIs: [],
      rmssdMs: null,
      sdnnMs: null,
      consistency: 0,
      beatCount: peakTimesSec.length,
    };
  }

  // Trimmed mean (drop highest & lowest if >= 5 IBIs) for rock-solid BPM
  const sorted = [...validIBIs].sort((a, b) => a - b);
  const slice = sorted.length >= 5 ? sorted.slice(1, sorted.length - 1) : sorted;
  const meanIBI = slice.reduce((s, v) => s + v, 0) / slice.length;
  const bpm = 60 / meanIBI;

  // SDNN (standard deviation of normal-to-normal intervals)
  const sdnnSec = stdDev(validIBIs);
  const sdnnMs = sdnnSec * 1000;

  // RMSSD (root mean square of successive differences — only truly consecutive valid IBIs)
  const succDiffSq = [];
  for (let i = 1; i < validEntries.length; i++) {
    if (validEntries[i].index === validEntries[i - 1].index + 1) {
      const diff = validEntries[i].dt - validEntries[i - 1].dt;
      succDiffSq.push(diff * diff);
    }
  }
  const rmssdMs =
    succDiffSq.length >= 1
      ? Math.sqrt(succDiffSq.reduce((s, v) => s + v, 0) / succDiffSq.length) * 1000
      : null;

  const cv = sdnnSec / meanIBI;
  const coverageRatio = validIBIs.length / Math.max(1, rawIBIs.length);
  const consistency = Math.max(0, Math.min(1, (1 - Math.min(1, cv / 0.22)) * coverageRatio));

  return {
    bpm,
    validIBIs,
    rmssdMs,
    sdnnMs,
    consistency,
    beatCount: peakTimesSec.length,
  };
}
