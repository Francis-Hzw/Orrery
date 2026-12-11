import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectPlugin } from '../packages/harness/src/extensions/plugins.ts'
import { pluginIdSchema, pluginManifestSchema } from '../packages/shared/src/plugins.ts'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [command, argument, id] = process.argv.slice(2)
try {
  if (command === 'create') {
    if (!argument || !id) throw new Error('Usage: pnpm plugin:create <directory> <publisher.name>')
    pluginIdSchema.parse(id)
    const target = resolve(argument)
    if (existsSync(target)) throw new Error('Target already exists; use a new directory')
    const example = join(repository, 'examples/plugins/hello-orrery')
    inspectPlugin(example)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(example, target, { recursive: true, errorOnExist: true, force: false })
    const manifest = JSON.parse(readFileSync(join(target, 'orrery.plugin.json'), 'utf8'))
    delete manifest.$schema
    manifest.id = id; manifest.name = id; manifest.author = id.split('.')[0]
    writeFileSync(join(target, 'orrery.plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
    inspectPlugin(target)
    console.log('Created plugin: ' + target)
  } else if (command === 'validate') {
    if (!argument) throw new Error('Usage: pnpm plugin:validate <directory>')
    const result = inspectPlugin(resolve(argument))
    console.log(JSON.stringify({ id: result.manifest.id, version: result.manifest.version, apiVersion: result.manifest.apiVersion,
      permissions: result.manifest.permissions, files: result.files.size, bytes: result.bytes, sha256: result.digest }, null, 2))
  } else if (command === 'schema') {
    const schema = pluginManifestSchema.toJSONSchema({ target: 'draft-2020-12' })
    const text = JSON.stringify({ ...schema, title: 'Orrery Plugin API v1',
      description: 'Structural validation only. Run pnpm plugin:validate for references, permissions, package paths and theme contrast.' }, null, 2) + '\n'
    const target = join(repository, 'docs/plugin.schema.json')
    if (argument === '--check') {
      if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== text) throw new Error('Plugin schema is stale; run pnpm plugin:schema')
    } else writeFileSync(target, text)
    console.log('Plugin schema: ' + target)
  } else throw new Error('Use create, validate or schema')
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Plugin operation failed')
  process.exitCode = 1
}
