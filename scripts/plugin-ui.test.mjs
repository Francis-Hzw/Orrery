import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from '../packages/harness/node_modules/esbuild/lib/main.js'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const compiled = await build({ entryPoints: ['apps/desktop/src/lib/plugins.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { applyPluginTheme, pluginComposeMessage, pluginCloseMessage, pluginFocusMessage, panelDocument } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'))
const example = JSON.parse(await readFile('examples/plugins/hello-orrery/orrery.plugin.json', 'utf8'))

test('theme changes and disable restore all host tokens without leaving stale overrides', () => {
  const values = new Map(), style = { setProperty: (key, value) => values.set(key, value), removeProperty: key => values.delete(key) }
  const reset = applyPluginTheme(example.contributes.themes[0], style)
  assert.equal(values.get('--bg'), '#101a18')
  assert.equal(values.get('color-scheme'), 'dark')
  reset(); assert.equal(values.size, 0)
  applyPluginTheme({ ...example.contributes.themes[0], tokens: { ...example.contributes.themes[0].tokens, text: '#152421' } }, style)
  assert.equal(values.size, 0)
})

test('panel messages require the current opaque frame, token, permission and bounded text', () => {
  const source = {}, token = 'this-instance'
  const event = { source, origin: 'null', data: { protocol: 'orrery.plugin.v1', token, type: 'compose', text: 'Review this code' } }
  assert.equal(pluginComposeMessage(event, source, token, true), 'Review this code')
  for (const [changed, frame, secret, permission] of [
    [{ ...event, source: {} }, source, token, true],
    [{ ...event, origin: 'http://localhost:1420' }, source, token, true],
    [event, source, 'previous-instance', true], [event, source, token, false], [event, null, token, true],
    [{ ...event, data: null }, source, token, true],
    [{ ...event, data: { ...event.data, text: 'x'.repeat(8001) } }, source, token, true],
  ]) assert.equal(pluginComposeMessage(changed, frame, secret, permission), null)
  const close = { ...event, data: { ...event.data, type: 'close' } }
  assert.equal(pluginCloseMessage(close, source, token), true)
  assert.equal(pluginCloseMessage(close, {}, token), false)
  const focus = { ...event, data: { ...event.data, type: 'focus-next' } }
  assert.equal(pluginFocusMessage(focus, source, token), 1)
  assert.equal(pluginFocusMessage(focus, source, 'wrong-token'), null)
})

test('SDK is initialized after the trusted policy and before panel scripts', () => {
  const html = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src none"><script>pluginCode()</script>'
  const result = panelDocument(html, 'instance', 'en')
  assert.ok(result.indexOf('Content-Security-Policy') < result.indexOf('window.Orrery'))
  assert.ok(result.indexOf('window.Orrery') < result.indexOf('pluginCode()'))
  assert.ok(result.includes('apiVersion:1'))
})

test('creator generates a valid package and refuses overwriting an existing directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orrery-plugin-author-'))
  const target = join(root, 'plugin')
  const run = (...args) => spawnSync(process.execPath, ['--import', './packages/harness/node_modules/tsx/dist/loader.mjs', 'scripts/plugin.mts', ...args], { encoding: 'utf8', windowsHide: true })
  try {
    const create = run('create', target, 'tester.extension')
    assert.equal(create.status, 0, create.stderr)
    const validate = run('validate', target)
    assert.equal(validate.status, 0, validate.stderr)
    assert.equal(JSON.parse(validate.stdout).id, 'tester.extension')
    assert.notEqual(run('create', target, 'tester.overwrite').status, 0)
    const schema = run('schema', '--check')
    assert.equal(schema.status, 0, schema.stderr)
  } finally { await rm(root, { recursive: true, force: true }) }
})
