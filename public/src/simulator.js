/**
 * Physiological PPG Signal Simulator.
 * Generates realistic fingertip RGB reflectance frames (systolic upstroke + dicrotic notch,
 * respiratory baseline wander, frame-rate jitter, and optional sensor noise)
 * so the exact DSP pipeline can be verified on desktop or compared with reference BPMs.
 */

export function generatePPGPoint(tSec, targetBpm = 72, options = {}) {
  const {
    hrvAmplitudeSec = 0.025,
    perfusionIndex = 0.022, // ~2.2% pulsatile modulation
    noiseLevel = 0.0018,
    redSaturated = false,
  } = options;

  // Instantaneous HR modulated smoothly by respiratory sinus arrhythmia (~0.25 Hz)
  const respPhase = 2 * Math.PI * 0.24 * tSec;
  const beatPhase =
    (tSec * (targetBpm / 60) +
      (hrvAmplitudeSec * (targetBpm / 60) / (2 * Math.PI * 0.24)) *
        (1 - Math.cos(respPhase))) %
    1;

  // Realistic arterial PPG pulse shape (skewed systolic peak + dicrotic notch + diastolic wave)
  const systolic = Math.exp(-Math.pow((beatPhase - 0.22) / 0.095, 2));
  const dicrotic = 0.36 * Math.exp(-Math.pow((beatPhase - 0.46) / 0.11, 2));
  const pulse = systolic + dicrotic; // [0..~1.05]

  // Beer-Lambert: arterial blood volume surge *reduces* reflected brightness
  const respDrift = 0.006 * Math.sin(respPhase);
  const gaussNoise = () => (Math.random() + Math.random() + Math.random() - 1.5) * 0.8 * noiseLevel;

  const dcR = redSaturated ? 253 : 212;
  const dcG = 94;
  const dcB = 34;

  const modG = 1 - perfusionIndex * pulse + respDrift + gaussNoise();
  const modR = 1 - perfusionIndex * 0.72 * pulse + respDrift * 1.1 + gaussNoise();
  const modB = 1 - perfusionIndex * 0.35 * pulse + respDrift + gaussNoise();

  const r = Math.min(255, Math.max(0, dcR * modR));
  const g = Math.min(255, Math.max(0, dcG * modG));
  const b = Math.min(255, Math.max(0, dcB * modB));

  return {
    r,
    g,
    b,
    clippingRatio: r >= 253 && g >= 253 ? 1 : 0,
  };
}

export class PPGSimulatorSource {
  constructor(targetBpm = 72) {
    this.targetBpm = targetBpm;
    this.noiseLevel = 0.0018;
    this.redSaturated = false;
    this.running = false;
    this._timer = null;
    this._startMs = 0;
  }

  setTargetBpm(bpm) {
    this.targetBpm = bpm;
  }

  start(onFrame) {
    this.stop();
    this.running = true;
    this._startMs = performance.now();

    const tick = () => {
      if (!this.running) return;
      const now = performance.now();
      const tSec = (now - this._startMs) / 1000;
      const sample = generatePPGPoint(tSec, this.targetBpm, {
        noiseLevel: this.noiseLevel,
        redSaturated: this.redSaturated,
      });
      onFrame({
        tMs: now,
        ...sample,
        fps: 30,
      });
      // Slight realistic camera frame jitter (28-36 ms)
      const jitterMs = 31 + (Math.random() - 0.5) * 8;
      this._timer = setTimeout(tick, jitterMs);
    };

    tick();
  }

  stop() {
    this.running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }
}
