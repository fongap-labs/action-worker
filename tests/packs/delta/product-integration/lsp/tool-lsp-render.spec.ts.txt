import { expect, it } from 'vitest'
import { parseLspArgs, formatHover, formatLocations, renderUri, presentLspCall } from '../src/render.ts'

it('converts one-based model positions to zero-based UTF-16 positions', () => {
  expect(parseLspArgs({ operation: 'hover', file_path: 'src/index.ts', line: 1, character: 4 }))
    .toEqual({ operation: 'hover', filePath: 'src/index.ts', position: { line: 0, character: 3 } })
  expect(() => parseLspArgs({ operation: 'hover', file_path: 'src/index.ts', line: 0, character: 4 })).toThrow()
  expect(() => parseLspArgs({ operation: 'rename', file_path: 'src/index.ts', line: 1, character: 4 })).toThrow()
})

it('renders workspace-relative locations and bounds complete output', () => {
  expect(renderUri('file:///repo/src/a.ts', 'file:///repo')).toBe('src/a.ts')
  const location = { uri: 'file:///repo/src/a.ts', range: { start: { line: 2, character: 4 }, end: { line: 2, character: 5 } } }
  expect(formatLocations([location], 'file:///repo', 10, 200)).toBe('src/a.ts:3:5')
  expect(formatLocations([location], 'file:///repo', 0, 200)).toContain('omitted')
  expect(formatHover({ contents: 'x'.repeat(100) }, 32).length).toBeLessThanOrEqual(32)
})

it('keeps call presentation derived from raw tool arguments', () => {
  expect(presentLspCall({ operation: 'hover', file_path: 'src/a.ts', line: 5, character: 2 })).toMatchObject({
    card: 'generic',
    kind: 'search',
    title: 'LSP hover src/a.ts:5:2',
    locations: [{ path: 'src/a.ts', line: 5 }],
  })
})
