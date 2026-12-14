/**
 * shared/color.cjs — the colour primitives the hot paths build on.
 *
 * Nothing here may import `effort/math.cjs`: the maths module mixes colours, so
 * reaching back for its `clamp01` would be a cycle. The clamp below is therefore
 * written out, and it is `clamp01` exactly — `!(t > 0) → 0`, else `t > 1 ? 1 : t` —
 * so a NaN or an absent `t` still lands on the ramp's first colour instead of
 * reaching CSS as `rgb(NaN,NaN,NaN)`.
 */
function mixColor(from, to, t) {
  const k = t > 0 ? (t > 1 ? 1 : t) : 0
  return [
    Math.round(from[0] + (to[0] - from[0]) * k),
    Math.round(from[1] + (to[1] - from[1]) * k),
    Math.round(from[2] + (to[2] - from[2]) * k),
  ]
}

/** An `[r, g, b]` triple as CSS. */
function rgbOf(color) {
  return `rgb(${color[0]},${color[1]},${color[2]})`
}

/** One `color(srgb ...)` channel, as a number (0–1) or a percentage, to 0–255. */
function srgbChannel(text) {
  if (text.endsWith('%')) {
    const value = Number(text.slice(0, -1))
    return Number.isFinite(value) ? (Math.min(100, Math.max(0, value)) * 255) / 100 : null
  }
  const value = Number(text)
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) * 255 : null
}

/** One alpha, as a number (0–1) or a percentage, to 0–1. */
function alphaChannel(text) {
  if (text === undefined) return 1
  const raw = text.endsWith('%') ? Number(text.slice(0, -1)) / 100 : Number(text)
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : null
}

/**
 * Parse the colour forms `getComputedStyle` returns, including alpha, so a fully
 * transparent surface can be told from a painted one.
 *
 * Besides the classic `rgb()`/`rgba()` forms, Chromium reports modern colour syntaxes
 * such as `color(srgb 0.0470588 0.109804 0.243137 / 0.6)` — the form the shell's
 * `color-mix()` panel colours compute to. Those channels are 0–1 (or percentages),
 * unlike the 0–255 channels of `rgb()`.
 */
function parseColor(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const rgb = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/u.exec(text)
  if (rgb !== null) {
    return {
      r: Number(rgb[1]),
      g: Number(rgb[2]),
      b: Number(rgb[3]),
      a: rgb[4] === undefined ? 1 : Math.min(1, Math.max(0, Number(rgb[4]))),
    }
  }
  const srgb = /^color\(\s*srgb\s+([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)$/u.exec(text)
  if (srgb === null) return null
  const r = srgbChannel(srgb[1])
  const g = srgbChannel(srgb[2])
  const b = srgbChannel(srgb[3])
  const a = alphaChannel(srgb[4])
  if (r === null || g === null || b === null || a === null) return null
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a }
}

/**
 * Re-emit a parsed colour at a new alpha; opaque black when unparseable.
 *
 * The alpha is rounded because it is usually computed as `1 - opacity`, and
 * that subtraction leaves values like `0.19999999999999996` in the DOM.
 */
function withAlpha(color, alpha) {
  const rounded = Math.round(alpha * 1000) / 1000
  return color === null ? `rgba(0, 0, 0, ${rounded})` : `rgba(${color.r}, ${color.g}, ${color.b}, ${rounded})`
}

module.exports = { mixColor, rgbOf, parseColor, withAlpha }
