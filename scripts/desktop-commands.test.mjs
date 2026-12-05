import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { build } from '../packages/harness/node_modules/esbuild/lib/main.js'

const compiled = await build({ entryPoints: ['apps/desktop/src/features/shell/commands.tsx'], bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic' })
const { commandForKey } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'))
const key = (value, modifiers = {}) => ({ key: value, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, isComposing: false, repeat: false, ...modifiers })

test('task shortcuts and panel toggles follow one command mapping', () => {
 assert.equal(commandForKey(key('N', { shiftKey: true })), 'new')
 assert.equal(commandForKey(key('F', { shiftKey: true })), 'search')
 assert.equal(commandForKey(key('P', { shiftKey: true })), 'commands')
 assert.equal(commandForKey(key('J', { shiftKey: true })), 'running-tasks')
 assert.equal(commandForKey(key('b')), 'navigation')
 assert.equal(commandForKey(key('B', { shiftKey: true })), 'inspector')
 assert.equal(commandForKey(key(',')), 'settings')
 assert.equal(commandForKey(key('l')), 'compose')
})
test('shifted punctuation and number-row inspector shortcuts work', () => {
 assert.equal(commandForKey(key('F6', { ctrlKey: false })), 'next-pane')
 assert.equal(commandForKey(key('F6', { ctrlKey: false, shiftKey: true })), 'previous-pane')
 assert.equal(commandForKey(key('.', { shiftKey: true })), 'stop')
 assert.equal(commandForKey(key('>', { shiftKey: true })), 'stop')
 for (const [number, command] of [['1','dashboard'],['2','changes'],['3','timeline'],['4','team']]) assert.equal(commandForKey(key(number, { altKey: true })), command)
})
test('IME composition, held keys and non-Ctrl keys never invoke commands', () => {
 for (const modifiers of [{ isComposing: true }, { repeat: true }, { ctrlKey: false }, { metaKey: true }, { altKey: true, shiftKey: true }]) assert.equal(commandForKey(key('n', { shiftKey: true, ...modifiers })), undefined)
})
test('standard editing and operating-system chords remain available', () => {
 for (const value of ['a','c','v','x','z','y','f','w','Tab','Delete','Escape','ArrowLeft']) assert.equal(commandForKey(key(value)), undefined)
 assert.equal(commandForKey(key('F4', { ctrlKey: false, altKey: true })), undefined)
})
const stylesheet = await readFile(new URL('../apps/desktop/src/styles/desktop.css', import.meta.url), 'utf8')
const token = name => { const value = stylesheet.match(new RegExp('--'+name+': (#(?:[a-f0-9]{6}));'))?.[1]; assert.ok(value); return value }
const luminance = hex => { const rgb = hex.slice(1).match(/../g).map(value => parseInt(value,16)/255).map(value => value <= .04045 ? value/12.92 : ((value+.055)/1.055)**2.4); return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722 }
const contrast = (a,b) => { const x=luminance(a),y=luminance(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05) }
test('normal, secondary and status text meet 4.5:1 on every workbench surface', () => {
 for (const ink of ['ink','ink-muted','ink-faint','accent','danger','ok']) for (const surface of ['bg','panel','panel-inset']) assert.ok(contrast(token(ink),token(surface))>=4.5, ink+' on '+surface)
})
test('keyboard focus remains at least 3:1 against workbench surfaces', () => {
 for (const surface of ['bg','panel','panel-inset']) assert.ok(contrast(token('focus-ring'),token(surface))>=3)
})
