import { assert, test } from '#kit/harness.mjs';
import { requestIdFromHeaders } from '#target/rust/request-id.js';

const MAX_REQUEST_ID_LENGTH = 128;

test('rust gateway keeps a bounded client request id', () => {
  assert.equal(requestIdFromHeaders({ 'x-gateway-request-id': 'client-id' }), 'client-id');
  assert.equal(
    requestIdFromHeaders({ 'x-gateway-request-id': 'x'.repeat(MAX_REQUEST_ID_LENGTH) }),
    'x'.repeat(MAX_REQUEST_ID_LENGTH),
  );
});

test('rust gateway replaces empty, oversized or non-string request ids', () => {
  for (const supplied of ['', 'x'.repeat(MAX_REQUEST_ID_LENGTH + 1), 42, null]) {
    assert.match(requestIdFromHeaders({ 'x-gateway-request-id': supplied }), /^chatcmpl-[0-9a-f-]{36}$/);
  }
});

test('rust gateway generates request ids through Web Crypto', () => {
  const original = globalThis.crypto;
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    });
    assert.equal(requestIdFromHeaders({}), 'chatcmpl-00000000-0000-4000-8000-000000000000');
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: original });
  }
});
