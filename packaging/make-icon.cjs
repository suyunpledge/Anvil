// Run with Node and ImageMagick 7 after replacing resources/anvil.png.
// Both generated assets are checked in so normal builds do not need ImageMagick.
const { execFileSync } = require('node:child_process')
const { resolve } = require('node:path')
const root = resolve(__dirname, '..')
const sizes = [256, 128, 96, 64, 48, 40, 32, 24, 20, 16]
function convert(...args) {
  execFileSync('magick', ['-limit', 'thread', '1', ...args], {
    cwd: root, windowsHide: true, stdio: 'inherit'
  })
}
// Suppress resampling halos in the transparent corners at taskbar sizes.
convert('resources/anvil.png', '-alpha', 'on', '-type', 'TrueColorAlpha',
  ...sizes.flatMap(size => ['(', '-clone', '0', '-resize', size + 'x' + size,
    '-channel', 'A', '-black-threshold', '3%', '+channel', ')']),
  '-delete', '0', 'resources/icon.ico')
convert('resources/icon.ico[0]', '-strip', 'src/renderer/anvil.png')
