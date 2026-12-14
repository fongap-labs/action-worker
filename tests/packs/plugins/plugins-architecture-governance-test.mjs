import { test, assert } from '../../kit/harness.mjs'
import { targetRoot as root } from '../../kit/target.mjs'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { resolve, relative, dirname, sep } from 'node:path'
const read = path => readFileSync(resolve(root, path), 'utf8')
const json = path => JSON.parse(read(path))
const contract = json('projects/architecture.json')
const migrationPresent = existsSync(resolve(root, 'packages/delta-ui/package.json'))
const packages = readdirSync(resolve(root, 'packages'), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && existsSync(resolve(root, 'packages', entry.name, 'package.json')))
  .map(entry => {
    const path = 'packages/' + entry.name
    const manifest = json(path + '/package.json')
    return {
      package: manifest.name,
      path,
      declaredDependencies: Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      }),
    }
  })

function* sources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) yield* sources(path)
    else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) yield path
  }
}

test('workspace source imports use declared package dependencies', () => {
  for (const p of packages) {
    for (const path of sources(resolve(root, p.path, 'src'))) {
      const source = readFileSync(path, 'utf8')
      const imports = source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)
      for (const [, specifier] of imports) {
        const target = specifier.startsWith('.') ? resolve(dirname(path), specifier) : undefined
        for (const other of packages) {
          if (other === p) continue
          const prefix = resolve(root, other.path)
          if (specifier === other.package || specifier.startsWith(other.package + '/') ||
              target === prefix || target?.startsWith(prefix + sep)) {
            assert.ok(p.declaredDependencies.includes(other.package),
              relative(root, path) + ' imports undeclared workspace dependency ' + specifier)
          }
        }
      }
    }
  }
})

test('internal packages are not release products and runtime dependencies are bundled', () => {
  const internalNames = new Set(contract.internal_packages.map(p => p.package))
  for (const internal of contract.internal_packages) {
    const manifest = json(internal.path + '/package.json')
    assert.equal(internal.standalone_release, false)
    assert.ok(!manifest.dsh?.bundle?.patch, 'internal package declares a plugin release entry: ' + internal.package)
  }
  for (const product of contract.products) {
    const manifest = json(product.path + '/package.json')
    const bundled = manifest.bundleDependencies || manifest.bundledDependencies || []
    for (const [dependency, version] of Object.entries(manifest.dependencies || {})) {
      if (!internalNames.has(dependency)) continue
      assert.equal(version, 'workspace:*', 'internal runtime dependency must resolve from workspace: ' + dependency)
      assert.ok(bundled.includes(dependency), 'missing bundled runtime dependency: ' + dependency)
    }
    for (const dependency of bundled) {
      if (internalNames.has(dependency)) assert.ok(Object.hasOwn(manifest.dependencies || {}, dependency))
    }
  }
})

function literalImports(source) {
  return [...source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)]
    .map(match => match[1])
}

function boundaryRuntimeImports(source) {
  const withoutTypes = source.replace(
    /^[ \t]*import[ \t]+type\b[^;]*?\bfrom\s*['"][^'"\r\n]+['"][ \t]*;?/gm, '')
  return [...new Set(literalImports(withoutTypes))].sort()
}

function assertProductRuntimeImportGraph(product, browserSources) {
  const sourceRoot = resolve(root, product.path, 'src')
  const files = [...sources(sourceRoot)].filter(file => !file.endsWith('.d.ts')).sort()
  assert.ok(files.length > 0, product.id + ' source graph must not be empty')
  const fileSet = new Set(files)
  const browser = new Set(browserSources.map(file => resolve(root, product.path, file)))
  for (const file of browser) assert.ok(fileSet.has(file), 'missing browser graph input: ' + relative(root, file))

  const graph = new Map()
  for (const file of files) {
    const targets = []
    for (const specifier of boundaryRuntimeImports(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) continue
      const candidate = resolve(dirname(file), specifier)
      assert.ok(candidate.startsWith(sourceRoot + sep),
        'relative dependency escapes ' + product.id + ' source: ' + relative(root, file) + ' -> ' + specifier)
      const target = [
        candidate, candidate.replace(/\.js$/, '.ts'), candidate.replace(/\.js$/, '.tsx'),
        candidate.replace(/\.mjs$/, '.mts'), candidate.replace(/\.cjs$/, '.cts'),
        candidate + '.ts', candidate + '.tsx', resolve(candidate, 'index.ts'),
      ].find(path => fileSet.has(path))
      assert.ok(target, 'unresolved relative dependency: ' + relative(root, file) + ' -> ' + specifier)
      assert.equal(browser.has(file), browser.has(target),
        'Host/browser import boundary crossed: ' + relative(root, file) + ' -> ' + relative(root, target))
      targets.push(target)
    }
    graph.set(file, targets)
  }

  const visiting = new Set()
  const visited = new Set()
  const stack = []
  function visit(file) {
    if (visiting.has(file)) {
      const cycle = [...stack.slice(stack.indexOf(file)), file].map(path => relative(root, path))
      assert.fail(product.id + ' internal runtime import cycle: ' + cycle.join(' -> '))
    }
    if (visited.has(file)) return
    visiting.add(file)
    stack.push(file)
    for (const dependency of graph.get(file)) visit(dependency)
    stack.pop()
    visiting.delete(file)
    visited.add(file)
  }
  for (const file of files) visit(file)
  assert.equal(visited.size, files.length)
}

test('Delta UI literal internal runtime import graph is resolvable, acyclic and Host/browser isolated', {
  skip: migrationPresent ? false : 'Delta UI product migration is not present in this target revision',
}, () => {
  const suite = contract.products.find(product => product.id === 'delta-ui')
  const config = json(suite.path + '/tsconfig.client.json')
  assertProductRuntimeImportGraph(suite, config.include.filter(file => !file.endsWith('.d.ts')))
})

test('Code literal internal runtime import graph is resolvable, acyclic and Host/browser isolated', () => {
  const code = contract.products.find(product => product.id === 'delta-code')
  const manifest = json(code.path + '/package.json')
  assert.equal(manifest.exports['./client'], './lib/client.js')
  const client = read(code.path + '/src/client.ts')
  // The Host supplies React to the classic script through its loader factory;
  // it is not a package import. All other literal runtime dependencies remain forbidden.
  assert.doesNotMatch(client, /^\s*(?:import|export)\s/m,
    'Code classic browser script must not use static module syntax')
  assert.match(client, /function installClient\(require: \(id: string\) => unknown\)/)
  assert.match(client, /__ModuleLoader__\.load\(\{\s*id:\s*NAME,\s*factory:\s*installClient\s*\}\)/)
  assert.match(client, /\brequire\(['"]react['"]\)/)
  assert.deepEqual(boundaryRuntimeImports(client), ['react'],
    'Code classic browser script may use only the Host loader React dependency')
  assertProductRuntimeImportGraph(code, ['src/client.ts'])
})
