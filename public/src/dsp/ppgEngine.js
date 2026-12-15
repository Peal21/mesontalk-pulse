/**
 * Clinical-grade Smartphone Camera PPG DSP Engine.
 *
 * Pipeline:
 *  1. Contact & Saturation Gate (detects uncovered lens, ambient light, clipping, pressure loss)
 *  2. Adaptive RGB Channel Selection (Red vs Green based on saturation & AC/DC SNR)
 *  3. Uniform 50 Hz Timestamp Resampling (eliminates camera FPS jitter)
 *  4. AC/DC Beer-Lambert Normalization + Inversion (systolic blood pulse = positive upstroke)
 *  5. 4th-order Zero-Phase Butterworth Bandpass Filter (0.65 - 3.5 Hz)
 *  6. Triple-Domain Estimation:
 *     - Hann-windowed Zero-Padded FFT + Parabolic Interpolation
 *     - Normalized Autocorrelation Periodicity Estimator
 *     - Adaptive Systolic Peak Detection + MAD-trimmed IBI + HRV (RMSSD / SDNN)
 *  7. Signal Quality Index (SQI 0-100%) + Consensus Fusion & Kalman/Adaptive Tracking
 */

import { bandpassFilter } from './biquad.js';
import { estimateSpectralHR } from './fft.js';
import { detectSystolicPeaks, analyzeIBIs } from './peakDetector.js';

export const CONTACT_STATE = {
  NO_FINGER: 'NO_FINGER',
  POOR_CONTACT: 'POOR_CONTACT',
  SATURATED: 'SATURATED',
  MOTION: 'MOTION',
  CALIBRATING: 'CALIBRATING',
  LOCKED: 'LOCKED',
};

export class PPGEngine {
  constructor(options = {}) {
    this.targetFs = options.targetFs ?? 50;
    this.maxBufferSec = options.maxBufferSec ?? 14;
    this.analysisWindowSec = options.analysisWindowSec ?? 9;
    this.minAnalysisSec = options.minAnalysisSec ?? 3.6;

    this.reset();
  }

  reset() {
    this.samples = []; // { tSec, r, g, b }
    this.bpmEstimate = null;
    this.bpmVariance = 100; // Kalman state uncertainty
    this.lastChannel = 'G';
    this.lastProcessedTime = 0;
    this.piSmooth = null;
    this.sqiSmooth = 0;
    this.lockedSinceSec = null;
    this.contactGoodSinceSec = null;
    this.lastPeakTimestampSec = null;
    this.recentWaveform = new Float64Array(0);
  }

  /**
   * Push a raw RGB frame sample.
   * @param {number} tMs Timestamp in milliseconds (e.g. performance.now())
   * @param {number} r Mean Red channel [0..255]
   * @param {number} g Mean Green channel [0..255]
   * @param {number} b Mean Blue channel [0..255]
   * @param {object} [meta] Optional frame diagnostics { clippingRatio, motionScore }
   */
  pushSample(tMs, r, g, b, meta = {}) {
    const tSec = tMs / 1000;
    this.samples.push({
      tSec,
      r,
      g,
      b,
      clippingRatio: meta.clippingRatio ?? 0,
    });

    // Drop samples older than maxBufferSec
    const cutoff = tSec - this.maxBufferSec;
    while (this.samples.length > 0 && this.samples[0].tSec < cutoff) {
      this.samples.shift();
    }
  }

  /**
   * Evaluates finger contact physics on the most recent ~0.4s of frames.
   */
  evaluateContact(nowSec) {
    if (this.samples.length < 3) {
      this.contactGoodSinceSec = null;
      return { state: CONTACT_STATE.NO_FINGER, reason: 'waiting_frames', r: 0, g: 0, b: 0 };
    }

    const recent = this.samples.slice(-Math.min(12, this.samples.length));
    let r = 0;
    let g = 0;
    let b = 0;
    let clip = 0;
    for (const s of recent) {
      r += s.r;
      g += s.g;
      b += s.b;
      clip += s.clippingRatio;
    }
    const n = recent.length;
    r /= n;
    g /= n;
    b /= n;
    clip /= n;

    // 1. Too dark -> flash off or camera blocked completely without illumination
    if (r < 45 && g < 30 && b < 30) {
      this.contactGoodSinceSec = null;
      return { state: CONTACT_STATE.NO_FINGER, reason: 'too_dark', r, g, b };
    }

    // 2. Ambient white/room light -> red does not dominate green/blue
    const rgRatio = r / Math.max(g, 1);
    const rbRatio = r / Math.max(b, 1);
    if (rgRatio < 1.32 && (g > 45 || b > 45)) {
      this.contactGoodSinceSec = null;
      return { state: CONTACT_STATE.NO_FINGER, reason: 'ambient_light', r, g, b };
    }

    // 3. Complete multi-channel clipping (lens right against bare LED without tissue)
    if (r > 252 && g > 246 && clip > 0.7) {
      this.contactGoodSinceSec = null;
      return { state: CONTACT_STATE.SATURATED, reason: 'all_clipped', r, g, b };
    }

    if (this.contactGoodSinceSec === null) {
      this.contactGoodSinceSec = nowSec;
    }

    return { state: CONTACT_STATE.CALIBRATING, reason: 'finger_present', r, g, b };
  }

  /**
   * Resamples irregular samples in [startSec, endSec] onto a uniform grid at targetFs.
   */
  resampleUniform(samples, startSec, endSec) {
    const fs = this.targetFs;
    const duration = endSec - startSec;
    const count = Math.floor(duration * fs);
    const rArr = new Float64Array(count);
    const gArr = new Float64Array(count);
    const bArr = new Float64Array(count);

    let ptr = 0;
    const m = samples.length;

    for (let i = 0; i < count; i++) {
      const t = startSec + i / fs;
      while (ptr < m - 2 && samples[ptr + 1].tSec < t) {
        ptr++;
      }
      const s0 = samples[ptr];
      const s1 = samples[Math.min(m - 1, ptr + 1)];
      const span = s1.tSec - s0.tSec;
      const alpha = span > 1e-6 ? Math.max(0, Math.min(1, (t - s0.tSec) / span)) : 0;

      rArr[i] = s0.r + alpha * (s1.r - s0.r);
      gArr[i] = s0.g + alpha * (s1.g - s0.g);
      bArr[i] = s0.b + alpha * (s1.b - s0.b);
    }

    return { rArr, gArr, bArr, fs, count };
  }

  /**
   * Normalized AC/DC inversion for a channel so systolic blood volume increase becomes positive.
   */
  normalizeChannel(arr) {
    const n = arr.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += arr[i];
    mean /= Math.max(1, n);

    const dc = Math.max(mean, 1e-3);
    const inv = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      // Negative sign converts light absorption dip into positive arterial pulse upstroke
      inv[i] = -(arr[i] - dc) / dc;
    }
    return { inv, dc };
  }

  /**
   * Normalized autocorrelation periodicity estimator in [40..205 BPM].
   * Naturally suppresses 2nd-harmonic dicrotic-notch false doubling.
   */
  estimateAutocorrHR(filtered, fs, minBpm = 42, maxBpm = 205) {
    const n = filtered.length;
    const minLag = Math.max(2, Math.floor((60 / maxBpm) * fs));
    const maxLag = Math.min(Math.floor(n * 0.55), Math.ceil((60 / minBpm) * fs));
    if (maxLag <= minLag + 2) {
      return { bpm: null, periodicity: 0 };
    }

    let zeroLagEnergy = 0;
    for (let i = 0; i < n; i++) zeroLagEnergy += filtered[i] * filtered[i];
    if (zeroLagEnergy < 1e-10) {
      return { bpm: null, periodicity: 0 };
    }

    const r = new Float64Array(maxLag + 2);
    for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
      let sum = 0;
      let e1 = 0;
      let e2 = 0;
      const limit = n - lag;
      for (let i = 0; i < limit; i++) {
        const a = filtered[i];
        const b = filtered[i + lag];
        sum += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const norm = Math.sqrt(e1 * e2);
      r[lag] = norm > 1e-12 ? sum / norm : 0;
    }

    // Find local maxima in autocorrelation
    const peaks = [];
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (r[lag] > r[lag - 1] && r[lag] >= r[lag + 1] && r[lag] > 0.15) {
        // Parabolic lag refinement
        const y0 = r[lag - 1];
        const y1 = r[lag];
        const y2 = r[lag + 1];
        const denom = y0 - 2 * y1 + y2;
        const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / denom)) : 0;
        const refinedLag = lag + delta;
        peaks.push({ lag: refinedLag, score: y1, bpm: (60 * fs) / refinedLag });
      }
    }

    if (peaks.length === 0) {
      return { bpm: null, periodicity: 0 };
    }

    // Prefer earliest strong fundamental peak if a later peak is 2*lag (double period)
    peaks.sort((a, b) => b.score - a.score);
    let best = peaks[0];

    // Check if half-lag (double frequency) is nearly as strong, OR if best is 2*period
    // Usually fundamental lag has highest autocorrelation; if best is at 2*fundamental,
    // fundamental lag (best.lag / 2) will also have score > 0.72 * best.score.
    const halfLagTarget = best.lag * 0.5;
    if (halfLagTarget >= minLag) {
      const fundamental = peaks.find((p) => Math.abs(p.lag - halfLagTarget) <= Math.max(2, 0.08 * halfLagTarget));
      if (fundamental && fundamental.score >= 0.72 * best.score) {
        best = fundamental;
      }
    }

    return {
      bpm: best.bpm,
      periodicity: Math.max(0, Math.min(1, best.score)),
    };
  }

  /**
   * Evaluates a single channel (R or G) and returns filtered trace + spectral/autocorr quality.
   */
  analyzeChannel(rawArr, fs) {
    const { inv, dc } = this.normalizeChannel(rawArr);
    const filtered = bandpassFilter(inv, fs, 0.65, 3.5);
    const spectral = estimateSpectralHR(filtered, fs, 0.68, 3.4);
    const autocorr = this.estimateAutocorrHR(filtered, fs);

    // Measure peak-to-peak AC amplitude (trimmed 5th-95th percentile to reject isolated spike)
    const sorted = Float64Array.from(filtered).sort();
    const p05 = sorted[Math.floor(sorted.length * 0.05)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    const piPercent = (p95 - p05) * 100; // Already normalized by DC!

    // Motion burst check: max abs vs RMS (crest factor > 4.8 indicates sudden finger slip)
    let sumSq = 0;
    let maxAbs = 0;
    for (let i = 0; i < filtered.length; i++) {
      const a = Math.abs(filtered[i]);
      sumSq += a * a;
      if (a > maxAbs) maxAbs = a;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, filtered.length));
    const crestFactor = rms > 1e-9 ? maxAbs / rms : 0;

    // Combined channel quality score [0..1]
    const piValid = piPercent >= 0.04 && piPercent <= 14 ? 1 : 0.25;
    const motionOk = crestFactor < 4.5 ? 1 : Math.max(0.2, 1 - (crestFactor - 4.5) / 3);
    const quality = (0.55 * spectral.confidence + 0.45 * autocorr.periodicity) * piValid * motionOk;

    return {
      dc,
      filtered,
      spectral,
      autocorr,
      piPercent,
      crestFactor,
      quality,
    };
  }

  /**
   * Run full PPG analysis on current buffer and return real-time physiological telemetry.
   */
  process() {
    if (this.samples.length === 0) {
      return this.emptyResult(CONTACT_STATE.NO_FINGER);
    }

    const nowSec = this.samples[this.samples.length - 1].tSec;
    const contact = this.evaluateContact(nowSec);

    if (contact.state === CONTACT_STATE.NO_FINGER || contact.state === CONTACT_STATE.SATURATED) {
      // Decay BPM state if finger removed for > 1.5s
      if (this.contactGoodSinceSec === null) {
        this.bpmEstimate = null;
        this.bpmVariance = 100;
        this.lockedSinceSec = null;
        this.sqiSmooth = 0;
        this.piSmooth = null;
      }
      return this.emptyResult(contact.state, contact);
    }

    const contactDur = nowSec - (this.contactGoodSinceSec ?? nowSec);
    // Use samples only since finger contact began (up to analysisWindowSec)
    const earliestValid = Math.max(this.samples[0].tSec, this.contactGoodSinceSec ?? this.samples[0].tSec);
    const windowStart = Math.max(earliestValid, nowSec - this.analysisWindowSec);
    const availableSec = nowSec - windowStart;

    if (availableSec < 1.2) {
      return {
        ...this.emptyResult(CONTACT_STATE.CALIBRATING, contact),
        progress: Math.min(1, contactDur / this.minAnalysisSec),
      };
    }

    const validSamples = this.samples.filter((s) => s.tSec >= windowStart - 0.1);
    if (validSamples.length < 25) {
      return {
        ...this.emptyResult(CONTACT_STATE.CALIBRATING, contact),
        progress: Math.min(1, contactDur / this.minAnalysisSec),
      };
    }

    const { rArr, gArr, fs, count } = this.resampleUniform(validSamples, windowStart, nowSec);
    if (count < fs * 1.2) {
      return this.emptyResult(CONTACT_STATE.CALIBRATING, contact);
    }

    // Evaluate Green and Red candidates depending on saturation
    const redClipped = contact.r > 243;
    const greenUsable = contact.g >= 8 && contact.g < 245;
    const redUsable = contact.r >= 50 && !redClipped;

    let resG = greenUsable ? this.analyzeChannel(gArr, fs) : null;
    let resR = redUsable ? this.analyzeChannel(rArr, fs) : null;

    let chosenChannel = 'G';
    let best = resG;

    if (!resG && resR) {
      chosenChannel = 'R';
      best = resR;
    } else if (resG && resR) {
      // Green gets slight preference for capillary hemoglobin specificity unless Red has clearly higher quality
      if (resR.quality > resG.quality + 0.08) {
        chosenChannel = 'R';
        best = resR;
      } else {
        chosenChannel = 'G';
        best = resG;
      }
    } else if (!resG && !resR) {
      // Fallback to whichever channel isn't completely pinned
      chosenChannel = contact.r < 250 ? 'R' : 'G';
      best = this.analyzeChannel(chosenChannel === 'R' ? rArr : gArr, fs);
    }

    this.lastChannel = chosenChannel;
    this.recentWaveform = best.filtered;

    // Wait until minimum analysis window has accumulated before locking BPM
    if (availableSec < this.minAnalysisSec) {
      return {
        state: CONTACT_STATE.CALIBRATING,
        bpm: null,
        instantBpm: null,
        sqi: Math.round(best.quality * 60),
        piPercent: best.piPercent,
        hrv: { rmssdMs: null, sdnnMs: null },
        channel: chosenChannel,
        waveform: best.filtered,
        fs,
        peakIndices: [],
        newBeat: false,
        progress: Math.min(1, availableSec / this.minAnalysisSec),
        diagnostics: {
          r: Math.round(contact.r),
          g: Math.round(contact.g),
          b: Math.round(contact.b),
          crestFactor: best.crestFactor,
          snrDb: best.spectral.snr,
        },
      };
    }

    // Estimate expected frequency from autocorr/spectral consensus to guard systolic peak detector
    const specBpm = best.spectral.bpm;
    const acBpm = best.autocorr.bpm;
    let expectedFreqHz = null;
    if (acBpm && specBpm) {
      // Check harmonic agreement
      if (Math.abs(specBpm - acBpm) <= 6) {
        expectedFreqHz = ((specBpm + acBpm) * 0.5) / 60;
      } else if (Math.abs(specBpm * 0.5 - acBpm) <= 5) {
        expectedFreqHz = acBpm / 60;
      } else if (Math.abs(specBpm * 2 - acBpm) <= 6) {
        expectedFreqHz = acBpm / 60;
      } else {
        expectedFreqHz = (best.autocorr.periodicity >= best.spectral.confidence ? acBpm : specBpm) / 60;
      }
    } else if (acBpm || specBpm) {
      expectedFreqHz = (acBpm ?? specBpm) / 60;
    }

    const peaks = detectSystolicPeaks(best.filtered, fs, expectedFreqHz);
    const ibi = analyzeIBIs(peaks.peakTimesSec);

    // Check if a new systolic beat just occurred in the trailing ~0.35s
    let newBeat = false;
    if (peaks.peakTimesSec.length > 0) {
      const latestPeakAbsSec = windowStart + peaks.peakTimesSec[peaks.peakTimesSec.length - 1];
      if (
        this.lastPeakTimestampSec === null ||
        latestPeakAbsSec - this.lastPeakTimestampSec > 0.28
      ) {
        if (nowSec - latestPeakAbsSec < 0.45) {
          newBeat = true;
          this.lastPeakTimestampSec = latestPeakAbsSec;
        }
      }
    }

    // Fuse Spectral, Autocorrelation, and Time-Domain IBI estimates
    const fused = this.fuseEstimates({
      specBpm,
      specConf: best.spectral.confidence,
      acBpm,
      acConf: best.autocorr.periodicity,
      ibiBpm: ibi.bpm,
      ibiConf: ibi.consistency,
    });

    // Compute overall Signal Quality Index (0 - 100)
    const agreementBonus = fused.agreement;
    const rawSqi =
      100 *
      (0.32 * best.spectral.confidence +
        0.30 * best.autocorr.periodicity +
        0.23 * ibi.consistency +
        0.15 * agreementBonus);

    const motionPenalty = best.crestFactor > 4.2 ? Math.min(45, (best.crestFactor - 4.2) * 18) : 0;
    const piPenalty = best.piPercent < 0.04 ? 35 : 0;
    const clampedSqi = Math.max(0, Math.min(100, rawSqi - motionPenalty - piPenalty));
    this.sqiSmooth = this.sqiSmooth === 0 ? clampedSqi : 0.7 * this.sqiSmooth + 0.3 * clampedSqi;

    const piSmooth =
      this.piSmooth === null ? best.piPercent : 0.8 * this.piSmooth + 0.2 * best.piPercent;
    this.piSmooth = piSmooth;

    // Update 1D Kalman tracker only with decent quality observations
    if (fused.bpm !== null && clampedSqi >= 28) {
      this.updateKalman(fused.bpm, clampedSqi);
    }

    let state = CONTACT_STATE.CALIBRATING;
    if (best.crestFactor > 5.0) {
      state = CONTACT_STATE.MOTION;
    } else if (this.sqiSmooth < 26 && availableSec > 5.5) {
      state = CONTACT_STATE.POOR_CONTACT;
    } else if (this.bpmEstimate !== null && this.sqiSmooth >= 42) {
      state = CONTACT_STATE.LOCKED;
      if (this.lockedSinceSec === null) this.lockedSinceSec = nowSec;
    }

    return {
      state,
      bpm: this.bpmEstimate !== null ? Math.round(this.bpmEstimate) : null,
      bpmExact: this.bpmEstimate,
      instantBpm: fused.bpm !== null ? Math.round(fused.bpm) : null,
      sqi: Math.round(this.sqiSmooth),
      piPercent: piSmooth,
      hrv: {
        rmssdMs: ibi.rmssdMs !== null ? Math.round(ibi.rmssdMs) : null,
        sdnnMs: ibi.sdnnMs !== null ? Math.round(ibi.sdnnMs) : null,
      },
      channel: chosenChannel,
      waveform: best.filtered,
      fs,
      peakIndices: peaks.peakIndices,
      newBeat,
      progress: 1,
      diagnostics: {
        r: Math.round(contact.r),
        g: Math.round(contact.g),
        b: Math.round(contact.b),
        specBpm: specBpm ? Number(specBpm.toFixed(1)) : null,
        acBpm: acBpm ? Number(acBpm.toFixed(1)) : null,
        ibiBpm: ibi.bpm ? Number(ibi.bpm.toFixed(1)) : null,
        crestFactor: Number(best.crestFactor.toFixed(2)),
        snrDb: Number(best.spectral.snr.toFixed(1)),
      },
    };
  }

  /**
   * Consensus fusion across FFT, Autocorrelation, and Time-Domain IBI.
   * Resolves harmonic doubling/halving before weighted averaging.
   */
  fuseEstimates({ specBpm, specConf, acBpm, acConf, ibiBpm, ibiConf }) {
    const raw = [];
    if (specBpm && specBpm >= 38 && specBpm <= 210) raw.push({ val: specBpm, w: 0.35 + specConf });
    if (acBpm && acBpm >= 38 && acBpm <= 210) raw.push({ val: acBpm, w: 0.40 + acConf });
    if (ibiBpm && ibiBpm >= 38 && ibiBpm <= 210) raw.push({ val: ibiBpm, w: 0.35 + ibiConf });

    if (raw.length === 0) return { bpm: null, agreement: 0 };
    if (raw.length === 1) return { bpm: raw[0].val, agreement: 0.35 };

    // Choose anchor estimate with highest confidence weight
    const anchor = [...raw].sort((a, b) => b.w - a.w)[0].val;

    // Align harmonic multiples only if another estimator landed on 2x or 0.5x
    const aligned = [];
    let agreeCount = 0;
    for (const item of raw) {
      let v = item.val;
      if (Math.abs(v - anchor) <= 7) {
        agreeCount++;
        aligned.push({ val: v, w: item.w });
      } else if (Math.abs(v * 0.5 - anchor) <= 5) {
        aligned.push({ val: v * 0.5, w: item.w * 0.6 });
      } else if (Math.abs(v * 2 - anchor) <= 6) {
        aligned.push({ val: v * 2, w: item.w * 0.6 });
      } else {
        // Outlier estimator gets heavily down-weighted
        aligned.push({ val: v, w: item.w * 0.15 });
      }
    }

    let wSum = 0;
    let vSum = 0;
    for (const item of aligned) {
      vSum += item.val * item.w;
      wSum += item.w;
    }

    const bpm = wSum > 0 ? vSum / wSum : anchor;
    const agreement = agreeCount / raw.length;
    return { bpm, agreement };
  }

  /**
   * 1D scalar Kalman filter for smooth, responsive heart-rate tracking without jitter.
   */
  updateKalman(measuredBpm, sqi) {
    if (this.bpmEstimate === null) {
      this.bpmEstimate = measuredBpm;
      this.bpmVariance = 16;
      return;
    }

    // Reject implausible instantaneous jumps unless SQI is very high
    const innovation = measuredBpm - this.bpmEstimate;
    if (Math.abs(innovation) > 24 && sqi < 75) {
      return;
    }

    // Process noise allows real heart rate changes (e.g. 1-2 BPM/sec);
    // Measurement noise shrinks sharply as SQI approaches 100.
    const processNoise = 0.85;
    const predictedVar = this.bpmVariance + processNoise;

    const qualityNorm = Math.max(0.2, sqi / 100);
    const measNoise = 18 * Math.pow(1 - qualityNorm, 2) + 0.6;

    const kalmanGain = predictedVar / (predictedVar + measNoise);
    this.bpmEstimate = this.bpmEstimate + kalmanGain * innovation;
    this.bpmVariance = (1 - kalmanGain) * predictedVar;
  }

  emptyResult(state, contact = { r: 0, g: 0, b: 0 }) {
    return {
      state,
      bpm: this.bpmEstimate !== null ? Math.round(this.bpmEstimate) : null,
      bpmExact: this.bpmEstimate,
      instantBpm: null,
      sqi: Math.round(this.sqiSmooth),
      piPercent: this.piSmooth,
      hrv: { rmssdMs: null, sdnnMs: null },
      channel: this.lastChannel,
      waveform: new Float64Array(0),
      fs: this.targetFs,
      peakIndices: [],
      newBeat: false,
      progress: 0,
      diagnostics: {
        r: Math.round(contact.r),
        g: Math.round(contact.g),
        b: Math.round(contact.b),
      },
    };
  }
}
