/**
 * Smartphone Camera & Flashlight (Torch) PPG Frame Extractor.
 * Uses requestVideoFrameCallback when available for jitter-free frame timestamps,
 * locks rear camera torch/exposure when supported, and samples the center ROI.
 */

export class CameraPPGSource {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
    this.track = null;
    this.running = false;
    this.torchSupported = false;
    this.torchEnabled = false;
    this.aeLockSupported = false;
    this.aeLocked = false;

    this.canvas = document.createElement('canvas');
    this.canvas.width = 120;
    this.canvas.height = 90;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

    this._rafId = null;
    this._vfcId = null;
    this._onFrame = null;
    this._fpsFrames = 0;
    this._fpsLastTs = 0;
    this.measuredFps = 0;
  }

  async start(onFrame) {
    this.stop();
    this._onFrame = onFrame;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Camera API unavailable. Please open over HTTPS or localhost in a modern mobile browser.'
      );
    }

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 320, max: 640 },
        height: { ideal: 240, max: 480 },
        frameRate: { ideal: 60, min: 24 },
      },
    };

    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.track = this.stream.getVideoTracks()[0];

    this.videoEl.srcObject = this.stream;
    this.videoEl.playsInline = true;
    this.videoEl.muted = true;
    await this.videoEl.play();

    const caps = typeof this.track.getCapabilities === 'function' ? this.track.getCapabilities() : {};
    this.torchSupported = Boolean(caps.torch);
    this.aeLockSupported =
      Array.isArray(caps.exposureMode) && caps.exposureMode.includes('manual');

    // Automatically turn on flashlight for fingertip trans-illumination
    if (this.torchSupported) {
      await this.setTorch(true);
    }

    // Lock white balance if supported to reduce color drift
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('manual')) {
      try {
        await this.track.applyConstraints({ advanced: [{ whiteBalanceMode: 'manual' }] });
      } catch {
        // Ignore if unsupported by device driver
      }
    }

    this.running = true;
    this._fpsFrames = 0;
    this._fpsLastTs = performance.now();
    this.scheduleNextFrame();

    return {
      torchSupported: this.torchSupported,
      torchEnabled: this.torchEnabled,
      aeLockSupported: this.aeLockSupported,
      settings: typeof this.track.getSettings === 'function' ? this.track.getSettings() : {},
    };
  }

  async setTorch(enabled) {
    if (!this.track || !this.torchSupported) {
      this.torchEnabled = false;
      return false;
    }
    try {
      await this.track.applyConstraints({ advanced: [{ torch: Boolean(enabled) }] });
      this.torchEnabled = Boolean(enabled);
      return this.torchEnabled;
    } catch {
      this.torchEnabled = false;
      return false;
    }
  }

  async setExposureLock(locked) {
    if (!this.track || !this.aeLockSupported) return false;
    try {
      await this.track.applyConstraints({
        advanced: [{ exposureMode: locked ? 'manual' : 'continuous' }],
      });
      this.aeLocked = Boolean(locked);
      return this.aeLocked;
    } catch {
      return false;
    }
  }

  scheduleNextFrame() {
    if (!this.running) return;
    if (typeof this.videoEl.requestVideoFrameCallback === 'function') {
      this._vfcId = this.videoEl.requestVideoFrameCallback((now) => {
        this.processFrame(now);
        this.scheduleNextFrame();
      });
    } else {
      this._rafId = requestAnimationFrame((now) => {
        this.processFrame(now);
        this.scheduleNextFrame();
      });
    }
  }

  processFrame(timestampMs) {
    if (!this.running || this.videoEl.readyState < 2) return;

    this._fpsFrames++;
    if (timestampMs - this._fpsLastTs >= 1000) {
      this.measuredFps = Math.round(
        (this._fpsFrames * 1000) / Math.max(1, timestampMs - this._fpsLastTs)
      );
      this._fpsFrames = 0;
      this._fpsLastTs = timestampMs;
    }

    const w = this.canvas.width;
    const h = this.canvas.height;
    this.ctx.drawImage(this.videoEl, 0, 0, w, h);

    // Sample center 60% ROI to avoid lens edge vignette & side ambient light leakage
    const x0 = Math.floor(w * 0.2);
    const y0 = Math.floor(h * 0.2);
    const rw = Math.floor(w * 0.6);
    const rh = Math.floor(h * 0.6);

    const img = this.ctx.getImageData(x0, y0, rw, rh).data;
    const pixelCount = rw * rh;

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let clipped = 0;

    for (let i = 0; i < img.length; i += 4) {
      const r = img[i];
      const g = img[i + 1];
      const b = img[i + 2];
      sumR += r;
      sumG += g;
      sumB += b;
      if (r >= 253 && g >= 253) clipped++;
    }

    if (this._onFrame) {
      this._onFrame({
        tMs: timestampMs,
        r: sumR / pixelCount,
        g: sumG / pixelCount,
        b: sumB / pixelCount,
        clippingRatio: clipped / pixelCount,
        fps: this.measuredFps,
      });
    }
  }

  stop() {
    this.running = false;
    if (this._vfcId !== null && typeof this.videoEl.cancelVideoFrameCallback === 'function') {
      try {
        this.videoEl.cancelVideoFrameCallback(this._vfcId);
      } catch {
        // Ignore
      }
      this._vfcId = null;
    }
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this.track) {
      if (this.torchEnabled) {
        this.setTorch(false).catch(() => {});
      }
      this.track.stop();
      this.track = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.videoEl.srcObject = null;
    this.torchEnabled = false;
    this.aeLocked = false;
  }
}
