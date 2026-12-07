import { describe, expect, it } from 'vitest'
import { LspError } from '@deepseek-ai/dsh-lsp'
import { encodeMessage, MessageDecoder } from '../src/framing.ts'
import {
  initializeCapabilities,
  negotiatePositionEncoding,
  normalizeHover,
  normalizeLocations,
  requestMethod,
  supportsOperation,
  supportsTransientOpen,
} from '../src/translate.ts'

describe('LSP framing', () => {
  it('decodes partial and adjacent UTF-8 JSON-RPC frames', () => {
    const first = { jsonrpc: '2.0', id: 1, result: { label: '定义' } }
    const second = { jsonrpc: '2.0', method: 'window/logMessage', params: { type: 3, message: 'ready' } }
    const bytes = Buffer.concat([encodeMessage(first), encodeMessage(second)])
    const decoder = new MessageDecoder(1024)
    expect(decoder.push(bytes.subarray(0, 12))).toEqual([])
    expect(decoder.push(bytes.subarray(12))).toEqual([first, second])
  })

  it('rejects invalid framing and bodies over the configured cap', () => {
    expect(() => new MessageDecoder(2).push(Buffer.from('Content-Length: x\r\n\r\n')))
      .toThrow(expect.objectContaining({ name: 'LspError', code: 'LSP_PROTOCOL_ERROR' }))
    expect(() => new MessageDecoder(2).push(Buffer.from('Content-Length: 3\r\n\r\nabc')))
      .toThrow(expect.objectContaining({ name: 'LspError', code: 'LSP_MESSAGE_TOO_LARGE' }))
  })
})

describe('LSP protocol translation', () => {
  it('maps only the four supported read-only operations', () => {
    expect(requestMethod('goToDefinition')).toBe('textDocument/definition')
    expect(requestMethod('findReferences')).toBe('textDocument/references')
    expect(requestMethod('goToImplementation')).toBe('textDocument/implementation')
    expect(requestMethod('hover')).toBe('textDocument/hover')
  })

  it('validates negotiated capabilities and normalizes locations and hover text', () => {
    const capabilities = initializeCapabilities({ capabilities: { definitionProvider: true, textDocumentSync: { openClose: true } } })
    expect(supportsOperation(capabilities, 'goToDefinition')).toBe(true)
    expect(supportsOperation(capabilities, 'hover')).toBe(false)
    expect(supportsTransientOpen(capabilities.textDocumentSync)).toBe(true)
    expect(supportsTransientOpen({ change: 1 })).toBe(false)
    expect(negotiatePositionEncoding(undefined)).toBe('utf-16')
    expect(() => negotiatePositionEncoding('utf-8')).toThrow(expect.objectContaining({ code: 'LSP_UNSUPPORTED_ENCODING' }))
    expect(normalizeLocations({ uri: 'file:///workspace/a.ts', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } } }))
      .toEqual([{ uri: 'file:///workspace/a.ts', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } } }])
    expect(normalizeHover({ contents: { kind: 'markdown', value: '**value**' } })).toEqual({ contents: '**value**' })
  })

  it('returns coded failures for malformed server payloads', () => {
    expect(() => initializeCapabilities(null)).toThrow(expect.objectContaining({ code: 'LSP_MALFORMED_RESPONSE' }))
    expect(() => normalizeLocations({ uri: 'file:///a.ts' })).toThrow(expect.objectContaining({ code: 'LSP_MALFORMED_RESPONSE' }))
    expect(() => normalizeHover({ contents: { kind: 'markdown', value: 7 } })).toThrow(expect.objectContaining({ code: 'LSP_MALFORMED_RESPONSE' }))
    expect(new LspError('failure', 'LSP_SERVER_ERROR')).toMatchObject({ name: 'LspError', code: 'LSP_SERVER_ERROR' })
  })
})
