import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { parseAst } from '../apps/desktop/node_modules/vite/dist/node/index.js'
import { build } from '../packages/harness/node_modules/esbuild/lib/main.js'

const compiled = await build({ entryPoints: ['apps/desktop/src/lib/i18n-core.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { createLanguageStore, LANGUAGE_KEY, resolveLocale, translate } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'))
const memory = (initial = null) => {
  let value = initial
  return { getItem: () => value, setItem: (key, next) => { assert.equal(key, LANGUAGE_KEY); value = next } }
}

test('system language resolves Chinese variants and falls back to English', () => {
  for (const tag of ['zh-CN', 'zh-TW', 'zh-HK']) assert.equal(resolveLocale('system', [tag]), 'zh-CN')
  for (const languages of [['en-US'], ['fr-FR', 'zh-CN'], []]) assert.equal(resolveLocale('system', languages), 'en')
  assert.equal(resolveLocale('zh-CN', ['en-US']), 'zh-CN')
  assert.equal(resolveLocale('en', ['zh-CN']), 'en')
})

test('explicit choices persist across store recreation and notify immediately', () => {
  const storage = memory()
  const store = createLanguageStore(storage, () => ['zh-CN'])
  let notifications = 0
  const unsubscribe = store.subscribe(() => notifications++)
  assert.equal(store.setLanguage('en'), true)
  assert.equal(store.getLocale(), 'en')
  assert.equal(notifications, 1)
  assert.equal(createLanguageStore(storage, () => ['zh-CN']).getLocale(), 'en')
  store.setLanguage('zh-CN')
  assert.equal(createLanguageStore(storage, () => ['en-US']).getLocale(), 'zh-CN')
  unsubscribe(); store.setLanguage('en'); assert.equal(notifications, 2)
})

test('invalid or unavailable storage never prevents startup or live switching', () => {
  assert.equal(createLanguageStore(memory('invalid'), () => ['zh-CN']).getLanguage(), 'system')
  const store = createLanguageStore({ getItem() { throw Error('denied') }, setItem() { throw Error('quota') } }, () => ['zh-CN'])
  assert.equal(store.getLocale(), 'zh-CN')
  assert.equal(store.setLanguage('en'), false)
  assert.equal(store.getLocale(), 'en')
  assert.equal(store.setLanguage('invalid'), false)
  assert.equal(store.getLocale(), 'en')
  assert.equal(createLanguageStore(undefined, () => ['en']).setLanguage('zh-CN'), false)
})

test('system changes and cross-window storage updates respect explicit preference', () => {
  let languages = ['zh-CN']
  const storage = memory()
  const store = createLanguageStore(storage, () => languages)
  languages = ['en-US']; store.systemChanged(); assert.equal(store.getLocale(), 'en')
  store.setLanguage('zh-CN'); store.systemChanged(); assert.equal(store.getLocale(), 'zh-CN')
  storage.setItem(LANGUAGE_KEY, 'en'); store.sync(); assert.equal(store.getLanguage(), 'en')
  storage.setItem(LANGUAGE_KEY, 'system'); store.sync(); assert.equal(store.getLocale(), 'en')
})

test('interpolation preserves paths, user text and literal replacement characters', () => {
  const value = '新任务 / workspace/{0}/$&/<script>'
  assert.equal(translate('en', '删除会话：{0}', value), 'Delete conversation: ' + value)
  assert.equal(translate('zh-CN', '删除会话：{0}', value), '删除会话：' + value)
  assert.equal(translate('en', 'unknown diagnostic'), 'unknown diagnostic')
  for (const key of ['constructor', 'toString', '__proto__']) assert.equal(translate('en', key), key)
  assert.equal(translate('en', '{0} 字', 0), '0 chars')
})

const catalogBundle = await build({ entryPoints: ['apps/desktop/src/lib/locales/en.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const { english } = await import('data:text/javascript;base64,' + Buffer.from(catalogBundle.outputFiles[0].text).toString('base64'))
const placeholders = value => [...value.matchAll(/\{\d+\}/g)].map(match => match[0]).sort()
test('every catalog entry has matching interpolation parameters and English text', () => {
  for (const [source, value] of Object.entries(english)) {
    assert.deepEqual(placeholders(value), placeholders(source), source)
    assert.equal(/[一-鿿]/.test(value), false, source)
  }
})

async function sourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const groups = await Promise.all(entries.map(entry => entry.isDirectory() ? sourceFiles(dir + '/' + entry.name) : /\.tsx?$/.test(entry.name) ? [dir + '/' + entry.name] : []))
  return groups.flat()
}
test('all Chinese UI source messages have translations, including static starter labels', async () => {
  const missing = []
  for (const file of await sourceFiles('apps/desktop/src')) {
    if (file.includes('/locales/')) continue
    const source = await readFile(file, 'utf8')
    const ast = parseAst(source, { lang: file.endsWith('.tsx') ? 'tsx' : 'ts' }, file)
    function visit(node) {
      if (node.type === 'Literal' && typeof node.value === 'string' && /[一-鿿]/.test(node.value) && node.value !== '简体中文' && !Object.hasOwn(english, node.value)) missing.push(file + ': ' + node.value)
      if (node.type === 'JSXText' && /[一-鿿]/.test(node.value) && node.value.trim() !== '简体中文') missing.push(file + ': untranslated JSX ' + node.value)
      if (node.type === 'TemplateLiteral' && node.quasis.some(q => /[一-鿿]/.test(q.value.cooked))) missing.push(file + ': untranslated template')
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(child => { if (child?.type) visit(child) })
        else if (value?.type) visit(value)
      }
    }
    visit(ast)
  }
  assert.deepEqual(missing, [])
})
