/**
 * High-DPI 60fps Canvas PPG Plethysmograph Waveform Renderer.
 * Displays a scrolling medical-grade pulse trace with subtle baseline grid,
 * gradient fill under the curve, and systolic peak markers.
 */

export class WaveformRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.scaleSmooth = 0.01;
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(200, Math.round(rect.width * dpr));
    const h = Math.max(100, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return { w, h, dpr };
  }

  render(waveform, peakIndices = [], fs = 50, isLocked = false) {
    const { w, h, dpr } = this.resize();
    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);

    // Subtle clinical grid
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.lineWidth = 1 * dpr;
    const stepX = Math.round(w / 10);
    const stepY = Math.round(h / 4);
    ctx.beginPath();
    for (let x = stepX; x < w; x += stepX) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = stepY; y < h; y += stepY) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    if (!waveform || waveform.length < 10) {
      // Flat standby line
      ctx.strokeStyle = 'rgba(255, 59, 92, 0.25)';
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.moveTo(0, h * 0.52);
      ctx.lineTo(w, h * 0.52);
      ctx.stroke();
      return;
    }

    // Show the most recent ~5.5 seconds of waveform for crisp beat morphology
    const showSamples = Math.min(waveform.length, Math.round(5.5 * fs));
    const offset = waveform.length - showSamples;
    const slice = waveform.subarray(offset);

    let maxAbs = 1e-5;
    for (let i = 0; i < slice.length; i++) {
      const a = Math.abs(slice[i]);
      if (a > maxAbs) maxAbs = a;
    }
    this.scaleSmooth = 0.85 * this.scaleSmooth + 0.15 * maxAbs;
    const norm = Math.max(this.scaleSmooth, 1e-5);

    const midY = h * 0.54;
    const ampY = h * 0.37;

    const points = new Array(slice.length);
    for (let i = 0; i < slice.length; i++) {
      const x = (i / Math.max(1, slice.length - 1)) * w;
      const clamped = Math.max(-1.15, Math.min(1.15, slice[i] / norm));
      const y = midY - clamped * ampY;
      points[i] = { x, y };
    }

    // Gradient fill beneath waveform
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, isLocked ? 'rgba(255, 45, 85, 0.30)' : 'rgba(255, 159, 10, 0.22)');
    grad.addColorStop(1, 'rgba(255, 45, 85, 0.0)');

    ctx.beginPath();
    ctx.moveTo(points[0].x, h);
    for (let i = 0; i < points.length; i++) {
      ctx.lineTo(points[i].x, points[i].y);
    }
    ctx.lineTo(points[points.length - 1].x, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Main trace
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      if (i === 0) ctx.moveTo(points[i].x, points[i].y);
      else ctx.lineTo(points[i].x, points[i].y);
    }
    ctx.strokeStyle = isLocked ? '#ff335f' : '#ff9f0a';
    ctx.lineWidth = 2.4 * dpr;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = isLocked ? 'rgba(255, 51, 95, 0.45)' : 'rgba(255, 159, 10, 0.35)';
    ctx.shadowBlur = 8 * dpr;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Systolic peak dots
    if (peakIndices && peakIndices.length > 0) {
      ctx.fillStyle = '#ffffff';
      for (const idx of peakIndices) {
        const localIdx = idx - offset;
        if (localIdx >= 0 && localIdx < points.length) {
          const p = points[localIdx];
          ctx.beginPath();
          ctx.arc(p.x, p.y, 3.4 * dpr, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }
}
