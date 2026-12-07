import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserSettings } from '../lib/runtime.mjs';

const flat = { engine: 'canvas', look: { dimension: '2d' } };
const tall = { engine: 'three', look: { dimension: '3d' } };

test('a 3D manifest falls back to branded Chrome when nothing overrides it', () => {
  const saved = process.env.GA_CHROMIUM_CHANNEL;
  delete process.env.GA_CHROMIUM_CHANNEL;
  try {
    assert.deepEqual(browserSettings('chromium', { manifest: tall }), { engine: 'chromium', channel: 'chrome' });
    assert.deepEqual(browserSettings('chromium', { manifest: flat }), { engine: 'chromium', channel: undefined });
  } finally {
    if (saved !== undefined) process.env.GA_CHROMIUM_CHANNEL = saved;
  }
});

test('GA_CHROMIUM_CHANNEL overrides the 3D Chrome default', () => {
  const saved = process.env.GA_CHROMIUM_CHANNEL;
  process.env.GA_CHROMIUM_CHANNEL = 'chromium';
  try {
    assert.deepEqual(browserSettings('chromium', { manifest: tall }), { engine: 'chromium', channel: 'chromium' });
  } finally {
    if (saved === undefined) delete process.env.GA_CHROMIUM_CHANNEL;
    else process.env.GA_CHROMIUM_CHANNEL = saved;
  }
});

test('an explicit channel argument still beats the environment', () => {
  const saved = process.env.GA_CHROMIUM_CHANNEL;
  process.env.GA_CHROMIUM_CHANNEL = 'chromium';
  try {
    assert.deepEqual(browserSettings('chromium', { manifest: tall, channel: 'chrome' }), { engine: 'chromium', channel: 'chrome' });
  } finally {
    if (saved === undefined) delete process.env.GA_CHROMIUM_CHANNEL;
    else process.env.GA_CHROMIUM_CHANNEL = saved;
  }
});
