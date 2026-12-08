import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  SessionEventLikeEntry, SessionRequestId, SideChatId,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { latestSideChatReturn, sideChatReturnProgress } from '../src/client/side-chat/return-status.ts'

const SIDE_CHAT = brandString<SessionId>('side-chat-status')
const SIDE_CHAT_ID = brandString<SideChatId>('side-chat-status-id')
const PARENT = brandString<SessionId>('side-chat-parent')
const REQUEST = brandString<SessionRequestId>('side-chat-request')
const source = {
  kind: 'user',
  rpcId: REQUEST,
  sideChatSessionId: SIDE_CHAT,
  sideChatId: SIDE_CHAT_ID,
  targetSessionId: PARENT,
  action: 'send-to-main',
} as const
const message = {
  ...createUserMessage({
    content: [{ type: 'text', text: 'reviewed result' }],
    source: { kind: 'user', rpcId: REQUEST },
  }),
  source,
} satisfies UserMessage
const inserted = {
  type: 'event',
  event: {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(1),
    time: 1,
    data: { target: 'next-turn', start: 0, inserted: [message] },
  } satisfies SessionEvent<'agent/inbox/spliced'>,
} satisfies SessionEventLikeEntry
const removed = {
  type: 'event',
  event: {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(2),
    time: 2,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
  } satisfies SessionEvent<'agent/inbox/spliced'>,
} satisfies SessionEventLikeEntry
const claimed = {
  type: 'event',
  event: {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(2),
    time: 2,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
  } satisfies SessionEvent<'agent/inbox/spliced'>,
} satisfies SessionEventLikeEntry
const processed = {
  type: 'event',
  event: { type: 'user/message', seq: SessionSeq(3), time: 3, data: message, surfaceOp: 'append' } satisfies SessionEvent<'user/message'>,
} satisfies SessionEventLikeEntry
const nextRequest = brandString<SessionRequestId>('side-chat-next-request')
const nextSource = { ...source, rpcId: nextRequest, action: 'steer-main' } as const
const nextMessage = {
  ...createUserMessage({
    content: [{ type: 'text', text: 'steering note' }],
    source: { kind: 'user', rpcId: nextRequest },
  }),
  source: nextSource,
} satisfies UserMessage
const nextInserted = {
  type: 'event',
  event: {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(4),
    time: 4,
    data: { target: 'next-step', start: 0, inserted: [nextMessage] },
  } satisfies SessionEvent<'agent/inbox/spliced'>,
} satisfies SessionEventLikeEntry
const emptyInbox: InboxState = { 'next-turn': [], 'next-step': [] }

describe('Side Chat return progress', () => {
  it('reports a pending result from the live Inbox projection', () => {
    const inbox: InboxState = { 'next-turn': [message], 'next-step': [] }
    expect(sideChatReturnProgress([], inbox, SIDE_CHAT, REQUEST)).toBe('queued')
  })

  it('reports user withdrawal and later processing from durable events', () => {
    expect(sideChatReturnProgress([inserted, removed], emptyInbox, SIDE_CHAT, REQUEST)).toBe('withdrawn')
    expect(sideChatReturnProgress([inserted, claimed, processed], emptyInbox, SIDE_CHAT, REQUEST)).toBe('processed')
  })

  it('ignores unrelated Inbox entries', () => {
    expect(sideChatReturnProgress([inserted], emptyInbox, SIDE_CHAT, brandString<SessionRequestId>('other')))
      .toBeUndefined()
  })

  it('restores the latest return text, action, and durable status', () => {
    expect(latestSideChatReturn([inserted, removed], emptyInbox, SIDE_CHAT, SIDE_CHAT_ID, PARENT))
      .toMatchObject({ requestId: REQUEST, text: 'reviewed result', action: 'send-to-main', progress: 'withdrawn' })
    expect(latestSideChatReturn([inserted, claimed, processed], emptyInbox, SIDE_CHAT, SIDE_CHAT_ID, PARENT))
      .toMatchObject({ requestId: REQUEST, text: 'reviewed result', action: 'send-to-main', progress: 'processed' })
    expect(latestSideChatReturn([inserted, processed, nextInserted], {
      'next-turn': [], 'next-step': [nextMessage],
    }, SIDE_CHAT, SIDE_CHAT_ID, PARENT)).toEqual({
      requestId: nextRequest,
      text: 'steering note',
      action: 'steer-main',
      progress: 'queued',
    })
  })
})
