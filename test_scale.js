// ponytail: guards the scale math the drag/preset UI depends on. Run: node test_scale.js
const assert = require('assert')

const MIN_SCALE = 0.7, MAX_SCALE = 1.8
const SIZE_PRESETS = { Small: 0.8, Medium: 1, Large: 1.2, 'Extra large': 1.4 }
const clampScale = s => Math.max(MIN_SCALE, Math.min(MAX_SCALE, s || 1))
const WIDGET_W = 560

// clampScale bounds
assert.equal(clampScale(0.1), MIN_SCALE)
assert.equal(clampScale(99), MAX_SCALE)
assert.equal(clampScale(0), 1)   // 0/NaN falls back to 1, not to MIN
assert.equal(clampScale(1.2), 1.2)

// every preset must survive clampScale unchanged, else its tray/settings checked-state never matches
for (const [label, v] of Object.entries(SIZE_PRESETS)) assert.equal(clampScale(v), v, `preset ${label} out of range`)

// corner-drag maps cursor-from-left-edge to scale, clamped and monotonic
const scaleFromCursor = (cursorX, winLeft) => clampScale((cursorX - winLeft) / WIDGET_W)
assert.equal(scaleFromCursor(560, 0), 1)          // corner one widget-width out = 1.0
assert.equal(scaleFromCursor(100, 0), MIN_SCALE)  // dragged tiny = floor
assert(scaleFromCursor(900, 0) > scaleFromCursor(700, 0)) // wider = larger

console.log('test_scale: ok')
