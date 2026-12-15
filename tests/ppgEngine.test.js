import test from 'node:test';
import assert from 'node:assert/strict';

import { PPGEngine, CONTACT_STATE } from '../public/src/dsp/ppgEngine.js';
import { generatePPGPoint } from '../public/src/simulator.js';

function runSyntheticSession(targetBpm, durationSec = 11, opts = {}) {
  const engine = new PPGEngine({ targetFs: 50, analysisWindowSec: 9, minAnalysisSec: 3.6 });
  let tMs = 0;
  let lastResult = null;
  let seed = opts.seed ?? 42;

  // Deterministic pseudo-jitter between 26ms and 39ms (~25-38 fps)
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  while (tMs < durationSec * 1000) {
    const sample = generatePPGPoint(tMs / 1000, targetBpm, opts);
    engine.pushSample(tMs, sample.r, sample.g, sample.b, {
      clippingRatio: sample.clippingRatio,
    });
    if (tMs > 3800 && Math.floor(tMs / 100) !== Math.floor((tMs - 33) / 100)) {
      lastResult = engine.process();
    }
    tMs += 26 + rand() * 13;
  }

  return engine.process() || lastResult;
}

test('Measures resting and elevated heart rates within <= 2 BPM (98-99%+ accuracy)', () => {
  const cases = [54, 68, 72, 88, 105, 132, 162];
  for (const targetBpm of cases) {
    const res = runSyntheticSession(targetBpm, 11, { noiseLevel: 0.0018 });
    assert.equal(res.state, CONTACT_STATE.LOCKED, `Expected LOCKED for ${targetBpm} BPM`);
    assert.ok(res.bpm !== null, `BPM should not be null for ${targetBpm}`);
    const error = Math.abs(res.bpm - targetBpm);
    assert.ok(
      error <= 2,
      `Target ${targetBpm} BPM, measured ${res.bpm} BPM (error=${error}, spec=${res.diagnostics.specBpm}, ac=${res.diagnostics.acBpm}, ibi=${res.diagnostics.ibiBpm})`
    );
    assert.ok(res.sqi >= 65, `Expected high SQI >= 65, got ${res.sqi}`);
    assert.ok(res.piPercent > 0.5, `Expected realistic Perfusion Index > 0.5%, got ${res.piPercent}`);
  }
});

test('Automatically falls back to Green channel when Red channel is saturated at 253+', () => {
  const res = runSyntheticSession(78, 11, { redSaturated: true, noiseLevel: 0.0015 });
  assert.equal(res.state, CONTACT_STATE.LOCKED);
  assert.equal(res.channel, 'G');
  const error = Math.abs(res.bpm - 78);
  assert.ok(error <= 2, `Expected <= 2 BPM error under Red saturation, got ${res.bpm}`);
});

test('Detects NO_FINGER for dark lens and ambient white light', () => {
  const engine = new PPGEngine();
  for (let i = 0; i < 20; i++) {
    engine.pushSample(i * 33, 12, 10, 11, { clippingRatio: 0 });
  }
  assert.equal(engine.process().state, CONTACT_STATE.NO_FINGER);

  engine.reset();
  for (let i = 0; i < 20; i++) {
    engine.pushSample(i * 33, 155, 152, 148, { clippingRatio: 0 });
  }
  assert.equal(engine.process().state, CONTACT_STATE.NO_FINGER);
});

test('Computes HRV RMSSD and SDNN cleanly for stable sinus rhythm', () => {
  const res = runSyntheticSession(65, 12, { hrvAmplitudeSec: 0.04, noiseLevel: 0.001 });
  assert.equal(res.state, CONTACT_STATE.LOCKED);
  assert.ok(res.hrv.rmssdMs !== null && res.hrv.rmssdMs > 0, 'RMSSD should be positive');
  assert.ok(res.hrv.sdnnMs !== null && res.hrv.sdnnMs > 0, 'SDNN should be positive');
});
