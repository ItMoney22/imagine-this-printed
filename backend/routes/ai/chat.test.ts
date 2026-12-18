// The store chat through its real router, with the model and the database stood in (task bb494625).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const create = vi.hoisted(() => vi.fn())
const inserts = vi.hoisted(() => [] as { table: string; row: any }[])
const startLiveChat = vi.hoisted(() => vi.fn())

vi.mock('openai', () => ({ default: class { chat = { completions: { create } } } }))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => ({
      insert: (row: any) => {
        inserts.push({ table, row })
        const saved = Promise.resolve({ data: { id: 'ticket-1', ...row }, error: null })
        return Object.assign(saved, { select: () => ({ single: () => saved }) })
      },
    }),
  }),
}))
vi.mock('../../middleware/supabaseAuth.js', () => ({ optionalAuth: (_q: unknown, _s: unknown, next: () => void) => next() }))
vi.mock('../admin/support.js', () => ({ checkAgentAvailability: vi.fn(), createNotification: vi.fn() }))
vi.mock('../../utils/email.js', () => ({
  sendNewSupportTicketEmail: async () => undefined,
  sendTicketConfirmationEmail: async () => undefined,
}))
vi.mock('../../services/support-ping.js', () => ({ pingChristinaAboutTicket: async () => true }))
vi.mock('../../services/live-chat.js', () => ({ startLiveChat }))

process.env.SUPABASE_URL = 'https://test-project.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key'
const { default: chat } = await import('./chat.js')

let server: Server
let url = ''
beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/', chat)
  server = await new Promise<Server>((ready) => { const s = app.listen(0, () => ready(s)) })
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
})
afterAll(() => new Promise((done) => server.close(done)))
beforeEach(() => {
  create.mockReset()
  startLiveChat.mockReset()
  inserts.length = 0
})

const says = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] })
const calls = (name: string, args: object) => ({
  choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
})
const ask = async (body: object) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}
const tickets = () => inserts.filter((i) => i.table === 'support_tickets').map((i) => i.row)
const ISSUE = { issue_summary: 'Hole in shirt', priority: 'medium', category: 'order', description: 'Arrived with a hole' }

describe('store chat', () => {
  it('answers on the shop model with thinking off, whatever model the browser names', async () => {
    create.mockResolvedValueOnce(says('We print **tees** and hoodies.'))

    const res = await ask({ message: 'what do you sell?', model: 'o1-pro' })

    expect(res).toEqual({ status: 200, body: { response: 'We print tees and hoodies.' } })
    expect(create.mock.calls[0][0]).toMatchObject({ model: 'gpt-6-luna', reasoning_effort: 'none' })
  })

  it('opens a ticket the shop can answer', async () => {
    create.mockResolvedValueOnce(calls('create_support_ticket', { ...ISSUE, user_email: 'casey@example.com' }))
    create.mockResolvedValueOnce(says('Reported.'))

    const res = await ask({ message: 'my shirt has a hole, casey@example.com' })

    expect(res.body).toEqual({ response: 'Reported.', meta: { ticket_id: 'ticket-1', ticket_status: 'open' } })
    expect(tickets()).toMatchObject([{ email: 'casey@example.com', subject: 'Hole in shirt', status: 'open' }])
  })

  it('asks a guest for an email before it opens a ticket', async () => {
    create.mockResolvedValueOnce(calls('create_support_ticket', ISSUE))
    create.mockResolvedValueOnce(says('What is your email?'))

    const res = await ask({ message: 'my shirt has a hole' })

    expect(tickets()).toEqual([])
    expect(res.body).toEqual({ response: 'What is your email?', meta: {} })
    expect(create.mock.calls[1][0].messages.at(-1).content).toContain('Not sent yet')
  })

  it('hands the chat to a person in one step', async () => {
    startLiveChat.mockResolvedValueOnce({ ok: true, live: true, ticketId: 'ticket-2', email: null })
    create.mockResolvedValueOnce(calls('request_live_chat', { reason: 'wants a person' }))
    create.mockResolvedValueOnce(says('Christina has your message.'))

    const res = await ask({ message: 'can I talk to a person?' })

    expect(res.body.meta).toEqual({ ticket_id: 'ticket-2', handoff: true, live_chat: true })
    const offered = create.mock.calls[0][0].tools.map((t: any) => t.function.name)
    expect(offered).toEqual(['create_support_ticket', 'request_live_chat'])
  })
})
