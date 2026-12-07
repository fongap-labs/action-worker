import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import Lsp, { finalExtension } from '../src/index.ts'
import type { LspProvider, LspProviderId, LspQueryRequest } from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Lsp)
  return ctx
}

function provider(
  id: string,
  extensionToLanguage: Readonly<Record<string, string>>,
  query: LspProvider['query'] = async () => ({ kind: 'locations', locations: [], resolvedWorkspaceUri: 'file:///workspace' }),
): LspProvider {
  return { id: brandString<LspProviderId>(id), extensionToLanguage, query }
}

it('normalizes the final extension across path separators and excludes dotfiles', () => {
  expect(finalExtension('C:\\repo\\src\\Foo.TS')).toBe('.ts')
  expect(finalExtension('/repo/src/types.d.ts')).toBe('.ts')
  expect(finalExtension('/repo/.gitignore')).toBe('')
  expect(finalExtension('README')).toBe('')
})

it('routes each query by extension and supplies the registered language id', async () => {
  const ctx = await setup()
  const seen: unknown[] = []
  ctx.lsp.registerProvider(provider('typescript', { '.TS': 'typescript' }, async (request) => {
    seen.push(request)
    return { kind: 'locations', locations: [], resolvedWorkspaceUri: 'file:///workspace' }
  }))
  const request: LspQueryRequest = {
    operation: 'goToDefinition',
    filePath: 'src\\index.TS',
    position: { line: 0, character: 2 },
    workspaceRoot: 'C:\\workspace',
  }
  await ctx.lsp.query(request)
  expect(seen).toEqual([{ ...request, languageId: 'typescript' }])
})

it('rejects conflicting registrations atomically and releases the same id with its routes', async () => {
  const ctx = await setup()
  ctx.lsp.registerProvider(provider('shared-id', { '.ts': 'typescript' }))
  expect(() => ctx.lsp.registerProvider(provider('reusable-id', { '.TS': 'typescript', '.tsx': 'typescriptreact' })))
    .toThrow(expect.objectContaining({ name: 'LspError', code: 'LSP_CONFLICT' }))

  const release = ctx.lsp.registerProvider(provider('reusable-id', { '.tsx': 'typescriptreact' }))
  expect(await ctx.lsp.query({
    operation: 'hover',
    filePath: 'src/App.TSX',
    position: { line: 0, character: 0 },
    workspaceRoot: '/workspace',
  })).toEqual({ kind: 'locations', locations: [], resolvedWorkspaceUri: 'file:///workspace' })

  release()
  await expect(ctx.lsp.query({
    operation: 'hover',
    filePath: 'src/App.tsx',
    position: { line: 0, character: 0 },
    workspaceRoot: '/workspace',
  })).rejects.toMatchObject({ code: 'LSP_UNAVAILABLE' })
})

it('rejects malformed extension mappings before publishing any route', async () => {
  const ctx = await setup()
  expect(() => ctx.lsp.registerProvider(provider('invalid', { '..ts': 'typescript' })))
    .toThrow(expect.objectContaining({ code: 'LSP_INVALID_PROVIDER' }))
  expect(() => ctx.lsp.registerProvider(provider('invalid', { '.ts': '' })))
    .toThrow(expect.objectContaining({ code: 'LSP_INVALID_PROVIDER' }))
  ctx.lsp.registerProvider(provider('invalid', { '.ts': 'typescript' }))
})
