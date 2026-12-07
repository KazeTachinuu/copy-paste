import assert from 'node:assert/strict';
import { fitWithin } from '../src/image.js';

assert.deepEqual(fitWithin(800, 600, 2560), { width: 800, height: 600 }, 'never upscales');
assert.deepEqual(fitWithin(5120, 2880, 2560), { width: 2560, height: 1440 }, 'landscape fits');
assert.deepEqual(fitWithin(3000, 6000, 2560), { width: 1280, height: 2560 }, 'portrait fits');
assert.deepEqual(fitWithin(100000, 1, 2560), { width: 2560, height: 1 }, 'never collapses to 0');
console.log('image OK: fitWithin scales down only and keeps aspect ratio');
