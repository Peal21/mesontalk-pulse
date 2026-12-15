import { PPGEngine, CONTACT_STATE } from './dsp/ppgEngine.js';
import { CameraPPGSource } from './camera.js';
import { PPGSimulatorSource } from './simulator.js';
import { WaveformRenderer } from './ui/waveform.js';

const STORAGE_KEY = 'pulsesense_history_v1';

const els = {
  statusDot: document.getElementById('statusDot'),
  modeCameraBtn: document.getElementById('modeCameraBtn'),
  modeSimBtn: document.getElementById('modeSimBtn'),
  heartIcon: document.getElementById('heartIcon'),
  stateBadge: document.getElementById('stateBadge'),
  soundToggleBtn: document.getElementById('soundToggleBtn'),
  soundLabel: document.getElementById('soundLabel'),
  soundMuteLine1: document.getElementById('soundMuteLine1'),
  soundMuteLine2: document.getElementById('soundMuteLine2'),
  bpmValue: document.getElementById('bpmValue'),
  hrZone: document.getElementById('hrZone'),
  calibFill: document.getElementById('calibFill'),
  guidanceText: document.getElementById('guidanceText'),
  channelTag: document.getElementById('channelTag'),
  waveformCanvas: document.getElementById('waveformCanvas'),
  startStopBtn: document.getElementById('startStopBtn'),
  torchBtn: document.getElementById('torchBtn'),
  aeLockBtn: document.getElementById('aeLockBtn'),
  saveReadingBtn: document.getElementById('saveReadingBtn'),
  sqiValue: document.getElementById('sqiValue'),
  sqiBar: document.getElementById('sqiBar'),
  piValue: document.getElementById('piValue'),
  rmssdValue: document.getElementById('rmssdValue'),
  sdnnValue: document.getElementById('sdnnValue'),
  fpsSub: document.getElementById('fpsSub'),
  simPanel: document.getElementById('simPanel'),
  simBpmSlider: document.getElementById('simBpmSlider'),
  simBpmLabel: document.getElementById('simBpmLabel'),
  simSatCheck: document.getElementById('simSatCheck'),
  simNoiseCheck: document.getElementById('simNoiseCheck'),
  cameraVideo: document.getElementById('cameraVideo'),
  torchSupportBadge: document.getElementById('torchSupportBadge'),
  diagFft: document.getElementById('diagFft'),
  diagAc: document.getElementById('diagAc'),
  diagIbi: document.getElementById('diagIbi'),
  diagRgb: document.getElementById('diagRgb'),
  diagSnr: document.getElementById('diagSnr'),
  historyList: document.getElementById('historyList'),
  exportCsvBtn: document.getElementById('exportCsvBtn'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
};

const engine = new PPGEngine({ targetFs: 50, analysisWindowSec: 9, minAnalysisSec: 3.6 });
const cameraSource = new CameraPPGSource(els.cameraVideo);
const simSource = new PPGSimulatorSource(72);
const waveformRenderer = new WaveformRenderer(els.waveformCanvas);

const AUTO_LOG_INITIAL_DELAY_MS = 1500;
const AUTO_LOG_INTERVAL_MS = 10000;
const MAX_HISTORY_ITEMS = 200;

let mode = 'camera'; // 'camera' | 'simulator'
let isRunning = false;
let soundEnabled = false;
let audioCtx = null;
let lastResult = null;
let lastUiRenderMs = 0;
let autoAeAttempted = false;
let latestFps = 0;
let lockedFirstSeenMs = null;
let lastAutoLogMs = 0;

function playPulseBeep() {
  if (!soundEnabled) return;
  try {
    if (!audioCtx) {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return;
      audioCtx = new AudioContextCtor();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(760, audioCtx.currentTime);
    gain.gain.setValueAtTime(0.06, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.065);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.07);
  } catch {
    // Ignore audio errors
  }
}

function triggerHeartBeatAnimation() {
  els.heartIcon.classList.add('beat');
  setTimeout(() => els.heartIcon.classList.remove('beat'), 130);
  playPulseBeep();
}

function classifyZone(bpm) {
  if (!bpm) return 'বিশ্লেষণ চলছে...';
  if (bpm < 60) return 'বিশ্রাম / কম হার্ট রেট';
  if (bpm <= 100) return 'স্বাভাবিক বিশ্রাম (Resting)';
  if (bpm <= 130) return 'হালকা অ্যাক্টিভ / এলিভেটেড';
  if (bpm <= 160) return 'কার্ডিও / অ্যারোবিক জোন';
  return 'হাই ইনটেনসিটি জোন';
}

function updateGuidance(res) {
  const { state, sqi } = res;
  els.stateBadge.className = 'state-badge';

  switch (state) {
    case CONTACT_STATE.NO_FINGER:
      els.stateBadge.textContent = 'NO FINGER';
      els.stateBadge.classList.add('alert');
      els.statusDot.className = 'brand-dot';
      els.guidanceText.textContent =
        'পেছনের ক্যামেরা ও ফ্ল্যাশের ওপর আঙুলের ডগা আলতো করে রাখুন যাতে লেন্স পুরোপুরি ঢেকে যায়।';
      break;
    case CONTACT_STATE.SATURATED:
      els.stateBadge.textContent = 'SATURATED';
      els.stateBadge.classList.add('alert');
      els.statusDot.className = 'brand-dot';
      els.guidanceText.textContent =
        'আলো অতিরিক্ত বেশি হচ্ছে — আঙুল সামান্য সরিয়ে ক্যামেরা ও ফ্ল্যাশ ঢাকুন।';
      break;
    case CONTACT_STATE.MOTION:
      els.stateBadge.textContent = 'MOTION';
      els.stateBadge.classList.add('alert');
      els.statusDot.className = 'brand-dot calibrating';
      els.guidanceText.textContent =
        'হাত নড়ে গেছে! সঠিক ৯৯% কাছাকাছি রিডিং পেতে আঙুল ও ফোন স্থির রাখুন।';
      break;
    case CONTACT_STATE.POOR_CONTACT:
      els.stateBadge.textContent = 'WEAK SIGNAL';
      els.stateBadge.classList.add('alert');
      els.statusDot.className = 'brand-dot calibrating';
      els.guidanceText.textContent =
        'পালস সিগন্যাল দুর্বল। আঙুলে খুব বেশি চাপ দেবেন না — হালকাভাবে ধরে রাখুন।';
      break;
    case CONTACT_STATE.CALIBRATING:
      els.stateBadge.textContent = 'CALIBRATING';
      els.stateBadge.classList.add('calibrating');
      els.statusDot.className = 'brand-dot calibrating';
      els.guidanceText.textContent =
        'রক্ত প্রবাহের পালস ওয়েভ বিশ্লেষণ করা হচ্ছে... অনুগ্রহ করে আঙুল স্থির রাখুন।';
      break;
    case CONTACT_STATE.LOCKED:
      els.stateBadge.textContent = sqi >= 70 ? 'HIGH ACCURACY' : 'LOCKED';
      els.stateBadge.classList.add('locked');
      els.statusDot.className = 'brand-dot live';
      els.guidanceText.textContent =
        sqi >= 70
          ? 'উচ্চ-নির্ভুল সিগন্যাল লক হয়েছে ✓ রিয়েল-টাইম হার্ট রেট পরিমাপ চলছে।'
          : 'সিগন্যাল লক হয়েছে — আরও স্থির থাকলে সিগন্যাল কোয়ালিটি আরও বাড়বে।';
      break;
  }
}

function renderResult(res) {
  lastResult = res;
  const isLocked = res.state === CONTACT_STATE.LOCKED;

  updateGuidance(res);

  els.bpmValue.textContent = res.bpm !== null ? String(res.bpm) : '--';
  els.hrZone.textContent = res.bpm !== null ? classifyZone(res.bpm) : 'ক্যালিব্রেট হচ্ছে...';
  els.calibFill.style.width = `${Math.round((res.progress ?? 0) * 100)}%`;

  const chLabel = res.channel === 'G' ? 'CH: GREEN (530nm)' : 'CH: RED (660nm)';
  els.channelTag.textContent = chLabel;

  // Metrics
  els.sqiValue.textContent = `${res.sqi}%`;
  els.sqiBar.style.width = `${res.sqi}%`;
  els.sqiBar.style.background =
    res.sqi >= 68 ? 'var(--ok)' : res.sqi >= 40 ? 'var(--warn)' : 'var(--danger)';

  els.piValue.textContent =
    res.piPercent !== null && res.piPercent !== undefined
      ? `${res.piPercent.toFixed(2)}%`
      : '--';

  els.rmssdValue.textContent =
    res.hrv?.rmssdMs !== null && res.hrv?.rmssdMs !== undefined
      ? `${res.hrv.rmssdMs} ms`
      : '--';

  els.sdnnValue.textContent =
    res.hrv?.sdnnMs !== null && res.hrv?.sdnnMs !== undefined
      ? `${res.hrv.sdnnMs} ms`
      : '--';

  els.fpsSub.textContent = `FPS: ${latestFps || '--'}`;

  // Diagnostics
  const d = res.diagnostics || {};
  els.diagFft.textContent = d.specBpm ? `${d.specBpm} BPM` : '--';
  els.diagAc.textContent = d.acBpm ? `${d.acBpm} BPM` : '--';
  els.diagIbi.textContent = d.ibiBpm ? `${d.ibiBpm} BPM` : '--';
  els.diagRgb.textContent =
    d.r !== undefined ? `R:${d.r} G:${d.g} B:${d.b}` : '--';
  els.diagSnr.textContent =
    d.snrDb !== undefined ? `${d.snrDb} dB / ${d.crestFactor}` : '--';

  els.saveReadingBtn.disabled = !(isLocked && res.bpm !== null);

  if (res.newBeat && isLocked) {
    triggerHeartBeatAnimation();
  }

  // Auto-lock exposure after ~2.5s of stable finger contact (prevents AE drift)
  if (
    mode === 'camera' &&
    !autoAeAttempted &&
    cameraSource.aeLockSupported &&
    res.progress >= 0.7 &&
    res.state !== CONTACT_STATE.NO_FINGER
  ) {
    autoAeAttempted = true;
    cameraSource.setExposureLock(true).then((locked) => {
      els.aeLockBtn.classList.toggle('on', locked);
      els.aeLockBtn.textContent = locked ? 'AE: LOCKED' : 'AE Lock';
    });
  }

  waveformRenderer.render(res.waveform, res.peakIndices, res.fs, isLocked);

  // Automatic moment-by-moment history saving while locked with good SQI
  const nowMs = performance.now();
  if (isLocked && res.bpm !== null && res.sqi >= 45) {
    if (lockedFirstSeenMs === null) {
      lockedFirstSeenMs = nowMs;
    }
    const elapsedSinceLock = nowMs - lockedFirstSeenMs;
    const elapsedSinceLastLog = nowMs - lastAutoLogMs;
    if (
      (lastAutoLogMs === 0 && elapsedSinceLock >= AUTO_LOG_INITIAL_DELAY_MS) ||
      (lastAutoLogMs > 0 && elapsedSinceLastLog >= AUTO_LOG_INTERVAL_MS)
    ) {
      lastAutoLogMs = nowMs;
      recordMeasurement(res, 'Auto');
    }
  } else if (res.state === CONTACT_STATE.NO_FINGER) {
    lockedFirstSeenMs = null;
  }
}

function handleFrame(frame) {
  latestFps = frame.fps || latestFps;
  engine.pushSample(frame.tMs, frame.r, frame.g, frame.b, {
    clippingRatio: frame.clippingRatio,
  });

  const now = performance.now();
  // Run DSP & UI redraw at ~15 Hz for ultra-responsive real-time feel without draining battery
  if (now - lastUiRenderMs >= 66) {
    lastUiRenderMs = now;
    const res = engine.process();
    renderResult(res);
  }
}

async function startSensor() {
  if (isRunning) {
    stopSensor();
    return;
  }

  engine.reset();
  autoAeAttempted = false;
  lastUiRenderMs = 0;
  lockedFirstSeenMs = null;
  lastAutoLogMs = 0;

  try {
    if (mode === 'camera') {
      els.guidanceText.textContent = 'ক্যামেরা ও ফ্ল্যাশ চালু হচ্ছে... অনুমতি চাইলে Allow দিন।';
      const info = await cameraSource.start(handleFrame);

      els.torchSupportBadge.textContent = info.torchSupported
        ? 'Torch: Ready'
        : 'Torch: Unavailable';
      els.torchBtn.disabled = !info.torchSupported;
      els.torchBtn.textContent = info.torchEnabled ? 'Flash: ON' : 'Flash: OFF';
      els.torchBtn.classList.toggle('on', info.torchEnabled);

      els.aeLockBtn.disabled = !info.aeLockSupported;
      els.aeLockBtn.textContent = 'AE Lock';
      els.aeLockBtn.classList.remove('on');
    } else {
      els.torchSupportBadge.textContent = 'Simulator Active';
      els.torchBtn.disabled = true;
      els.aeLockBtn.disabled = true;
      simSource.start(handleFrame);
    }

    isRunning = true;
    els.startStopBtn.textContent = 'Stop';
    els.startStopBtn.classList.add('running');
  } catch (err) {
    els.stateBadge.textContent = 'ERROR';
    els.stateBadge.className = 'state-badge alert';
    els.guidanceText.textContent = `ক্যামেরা চালু করা যায়নি: ${err.message}`;
  }
}

function stopSensor() {
  if (
    lastResult &&
    lastResult.state === CONTACT_STATE.LOCKED &&
    lastResult.bpm !== null &&
    performance.now() - lastAutoLogMs >= 2500
  ) {
    lastAutoLogMs = performance.now();
    recordMeasurement(lastResult, 'Auto');
  }

  cameraSource.stop();
  simSource.stop();
  isRunning = false;
  els.startStopBtn.textContent = 'Start';
  els.startStopBtn.classList.remove('running');
  els.torchBtn.disabled = true;
  els.torchBtn.textContent = 'Flash: OFF';
  els.torchBtn.classList.remove('on');
  els.aeLockBtn.disabled = true;
  els.aeLockBtn.classList.remove('on');
  els.statusDot.className = 'brand-dot';
  els.stateBadge.textContent = 'STOPPED';
  els.stateBadge.className = 'state-badge';
}

function switchMode(nextMode) {
  if (mode === nextMode) return;
  if (isRunning) stopSensor();
  mode = nextMode;
  els.modeCameraBtn.classList.toggle('active', mode === 'camera');
  els.modeSimBtn.classList.toggle('active', mode === 'simulator');
  els.simPanel.classList.toggle('hidden', mode !== 'simulator');
  engine.reset();
  waveformRenderer.render(new Float64Array(0), [], 50, false);
  els.bpmValue.textContent = '--';
  els.guidanceText.textContent =
    mode === 'simulator'
      ? 'সিমুলেটর মোড চালু আছে — স্লাইডার দিয়ে যেকোনো BPM সেট করে Start চাপুন।'
      : 'শুরু করতে Start চাপুন এবং পেছনের ক্যামেরা ও ফ্ল্যাশের ওপর আঙুল রাখুন।';
}

function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function renderHistory() {
  const items = loadHistory();
  if (items.length === 0) {
    els.historyList.innerHTML = '<li class="empty-note">কোনো রিডিং সেভ করা হয়নি।</li>';
    return;
  }
  els.historyList.innerHTML = items
    .map((item) => {
      const tagClass = item.kind === 'Manual' ? 'history-tag manual' : 'history-tag';
      const rmssdLabel = item.rmssd && item.rmssd !== '--' ? ` · HRV ${item.rmssd}ms` : '';
      const timeLabel = item.dateStr ? `${item.dateStr}, ${item.time}` : item.time;
      return `
    <li class="history-item">
      <div>
        <strong>${item.bpm} BPM</strong>
        <span class="${tagClass}">${item.kind || 'Auto'}</span>
        <div style="color:var(--muted); font-size:0.74rem; margin-top:2px;">SQI ${item.sqi}% · PI ${item.pi}%${rmssdLabel}</div>
      </div>
      <span style="color:var(--muted); font-size:0.74rem; text-align:right;">${timeLabel}</span>
    </li>
  `;
    })
    .join('');
}

function recordMeasurement(res, kind = 'Auto') {
  if (!res || res.bpm === null) return;
  const now = new Date();
  const items = loadHistory();
  items.unshift({
    timestampIso: now.toISOString(),
    dateStr: now.toLocaleDateString([], { month: 'short', day: 'numeric' }),
    time: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    bpm: res.bpm,
    sqi: res.sqi,
    pi: res.piPercent ? res.piPercent.toFixed(1) : '--',
    rmssd: res.hrv?.rmssdMs ?? '--',
    sdnn: res.hrv?.sdnnMs ?? '--',
    channel: res.channel || '--',
    mode,
    kind,
  });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
  renderHistory();
}

function saveCurrentReading() {
  if (!lastResult || lastResult.bpm === null) return;
  lastAutoLogMs = performance.now();
  recordMeasurement(lastResult, 'Manual');
}

function exportHistoryCsv() {
  const items = loadHistory();
  if (items.length === 0) return;
  const header = 'Timestamp,BPM,SQI_Percent,Perfusion_Index_Percent,HRV_RMSSD_ms,HRV_SDNN_ms,Channel,Mode,Type';
  const rows = items.map((x) =>
    [
      x.timestampIso || x.time,
      x.bpm,
      x.sqi,
      x.pi,
      x.rmssd,
      x.sdnn ?? '--',
      x.channel ?? '--',
      x.mode ?? '--',
      x.kind ?? 'Auto',
    ].join(',')
  );
  const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pulsesense-history-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// Event Wiring
els.startStopBtn.addEventListener('click', startSensor);
els.modeCameraBtn.addEventListener('click', () => switchMode('camera'));
els.modeSimBtn.addEventListener('click', () => switchMode('simulator'));

els.torchBtn.addEventListener('click', async () => {
  const next = !cameraSource.torchEnabled;
  const applied = await cameraSource.setTorch(next);
  els.torchBtn.textContent = applied ? 'Flash: ON' : 'Flash: OFF';
  els.torchBtn.classList.toggle('on', applied);
});

els.aeLockBtn.addEventListener('click', async () => {
  const next = !cameraSource.aeLocked;
  const applied = await cameraSource.setExposureLock(next);
  els.aeLockBtn.textContent = applied ? 'AE: LOCKED' : 'AE Lock';
  els.aeLockBtn.classList.toggle('on', applied);
});

els.soundToggleBtn.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  els.soundLabel.textContent = soundEnabled ? 'Audio On' : 'Audio Off';
  els.soundMuteLine1.classList.toggle('hidden', soundEnabled);
  els.soundMuteLine2.classList.toggle('hidden', soundEnabled);
  els.soundToggleBtn.setAttribute('aria-pressed', String(soundEnabled));
});

els.saveReadingBtn.addEventListener('click', saveCurrentReading);
els.exportCsvBtn.addEventListener('click', exportHistoryCsv);
els.clearHistoryBtn.addEventListener('click', () => {
  localStorage.removeItem(STORAGE_KEY);
  renderHistory();
});

els.simBpmSlider.addEventListener('input', (e) => {
  const val = Number(e.target.value);
  els.simBpmLabel.textContent = String(val);
  simSource.setTargetBpm(val);
});

els.simSatCheck.addEventListener('change', (e) => {
  simSource.redSaturated = e.target.checked;
});

els.simNoiseCheck.addEventListener('change', (e) => {
  simSource.noiseLevel = e.target.checked ? 0.008 : 0.0018;
});

// Initial draw & SW registration
renderHistory();
waveformRenderer.render(new Float64Array(0), [], 50, false);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
