import { Router, Request, Response } from 'express'
import OpenAI from 'openai'
import { createClient } from '@supabase/supabase-js'
import dotenv from 'dotenv'
import { sendNewSupportTicketEmail, sendTicketConfirmationEmail } from '../../utils/email.js'
import { createNotification, checkAgentAvailability } from '../admin/support.js'
import { optionalAuth } from '../../middleware/supabaseAuth.js'
import { pingChristinaAboutTicket } from '../../services/support-ping.js'
import { startLiveChat } from '../../services/live-chat.js'
import { scrubEngineErrors } from '../../middleware/engine-error-scrub.js'
import { BRAIN_MODEL, brainSettings, withoutBold } from '../../lib/openai-brain.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

dotenv.config()

const router = Router()
router.use(scrubEngineErrors)

// Per-IP rate limit for anonymous callers. Authenticated users are
// rate-limited at a higher tier (their JWT also gives us an audit trail).
const anonChatRateLimit = new Map<string, { count: number; resetAt: number }>()
const ANON_LIMIT = 20 // requests per window
const AUTH_LIMIT = 60
const RATE_WINDOW_MS = 60_000 // 1 minute

function checkChatRateLimit(key: string, limit: number): boolean {
  const now = Date.now()
  const state = anonChatRateLimit.get(key)
  if (!state || state.resetAt < now) {
    anonChatRateLimit.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS })
    return true
  }
  if (state.count >= limit) return false
  state.count++
  return true
}

// Initialize Supabase client for Ticket Creation
const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  // Anon fallback would silently re-enable RLS on privileged queries and mask a misconfigured deploy — dev only.
  || (process.env.NODE_ENV !== 'production' ? process.env.VITE_SUPABASE_ANON_KEY : undefined)
const supabase = (supabaseUrl && supabaseKey) ? createClient(supabaseUrl, supabaseKey) : null

if (!supabase) {
    console.warn('[chat] Supabase credentials missing given env. Ticket creation will happen in-memory/mock.')
}

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

// The server picks the model. Anyone can call this route signed out, so a `model` in the body
// is ignored: honouring it would let a visitor bill the shop for any model they like.
const CHAT_SETTINGS = { model: BRAIN_MODEL, ...brainSettings(BRAIN_MODEL, { temperature: 0.7 }) }

/**
 * POST /api/ai/chat
 * Generate conversational AI response with Tool Calling.
 * optionalAuth: works for anonymous browsing visitors (Mr. Imagine on the
 * landing page) AND authenticated users; the body-supplied userId is ONLY
 * trusted when there's no authenticated session.
 */
router.post('/', optionalAuth, async (req: Request, res: Response): Promise<any> => {
    try {
        const { message, context, systemPrompt, history, userId: bodyUserId, userEmail: providedEmail } = req.body

        if (!message) {
            return res.status(400).json({ error: 'Message is required' })
        }

        // Rate-limit. Authenticated users keyed by sub (JWT subject); anonymous
        // by IP. Authenticated users get a higher cap because we have an audit trail.
        const isAuthed = !!req.user?.sub
        const rateKey = isAuthed ? `u:${req.user!.sub}` : `ip:${req.ip || 'unknown'}`
        const limit = isAuthed ? AUTH_LIMIT : ANON_LIMIT
        if (!checkChatRateLimit(rateKey, limit)) {
            return res.status(429).json({ error: 'Too many requests' })
        }

        // userId / userEmail used by the create_support_ticket tool. Prefer
        // values from the JWT when authenticated; only fall back to body-
        // supplied values for anonymous callers (and the support-ticket flow
        // already requires the user to confirm their email).
        const userId = req.user?.sub ?? bodyUserId ?? null

        console.log('[chat] 💬 Processing message:', message.substring(0, 50) + '...')

        // Define tools
        const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
            {
                type: 'function',
                function: {
                    name: 'create_support_ticket',
                    description: 'Send the shop a problem with an order, a payment or the website, once you know what went wrong. Never call it again for a problem this chat already sent.',
                    parameters: {
                        type: 'object',
                        properties: {
                            issue_summary: {
                                type: 'string',
                                description: 'Brief summary of the user\'s issue (max 100 chars)',
                            },
                            priority: {
                                type: 'string',
                                enum: ['low', 'medium', 'high', 'urgent'],
                                description: 'Priority level based on user urgency',
                            },
                            category: {
                                type: 'string',
                                enum: ['general', 'order', 'technical', 'billing', 'other'],
                                description: 'Category of the issue',
                            },
                            description: {
                                type: 'string',
                                description: 'Detailed description of the issue from the conversation',
                            },
                            user_email: {
                                type: 'string',
                                description: 'User email for follow-up (if provided in conversation)',
                            }
                        },
                        required: ['issue_summary', 'priority', 'category', 'description'],
                    },
                },
            },
            {
                type: 'function',
                function: {
                    name: 'request_live_chat',
                    description: 'Hand this chat to a person at the shop. Call it as soon as the user asks for a person or says yes to one, never only because they asked a question. It answers whether someone is there.',
                    parameters: {
                        type: 'object',
                        properties: {
                            ticket_id: {
                                type: 'string',
                                description: 'The ticket ID to escalate for live chat',
                            },
                            reason: {
                                type: 'string',
                                description: 'Why the user wants to speak with a human',
                            }
                        },
                        required: ['reason'],
                    },
                },
            },
        ]

        // Construct messages history
        let messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
            {
                role: 'system',
                content: systemPrompt || "You are a helpful AI assistant."
            }
        ]

        if (history && Array.isArray(history)) {
            messages = [...messages, ...history]
        } else {
            messages.push({
                role: 'user',
                content: `Context: ${context || 'None'}\n\nUser: ${message}`
            })
        }

        // First API call
        const completion = await openai.chat.completions.create({
            ...CHAT_SETTINGS,
            messages,
            tools,
            tool_choice: 'auto',
        })

        const responseMessage = completion.choices[0].message

        // Check for tool calls
        if (responseMessage.tool_calls) {
            console.log('[chat] 🛠️ AI wants to use tools:', responseMessage.tool_calls.length)
            messages.push(responseMessage)

            const meta: any = {}

            for (const toolCall of responseMessage.tool_calls as any[]) {
                let toolOutput = ''

                if (toolCall.function.name === 'create_support_ticket' && !userId && !providedEmail && !JSON.parse(toolCall.function.arguments).user_email) {
                    // Filed now, nobody could answer it, and the shopper's email would file it a second time.
                    toolOutput = JSON.stringify({
                        success: false,
                        message: 'Not sent yet: ask for their email so the shop can answer, then send it. If they would rather not give one, offer to connect them with a person here.'
                    })
                }
                else if (toolCall.function.name === 'create_support_ticket') {
                    const args = JSON.parse(toolCall.function.arguments)
                    console.log('[chat] 🎫 Creating ticket:', args)

                    // Insert into Supabase
                    let ticketId = `TKT-${Math.floor(Math.random() * 10000)}`
                    let userEmail = args.user_email || providedEmail

                    if (supabase) {
                        try {
                            // Get user email if userId is provided and no email given
                            if (userId && !userEmail) {
                                const { data: profile } = await supabase
                                    .from('user_profiles')
                                    .select('email')
                                    .eq('id', userId)
                                    .single()
                                if (profile?.email) {
                                    userEmail = profile.email
                                }
                            }

                            const { data: ticket, error } = await supabase
                                .from('support_tickets')
                                .insert({
                                    user_id: userId || null,
                                    email: userEmail || null,
                                    subject: args.issue_summary,
                                    description: args.description || args.issue_summary,
                                    priority: args.priority,
                                    category: args.category,
                                    status: 'open'
                                })
                                .select()
                                .single()

                            if (!error && ticket) {
                                ticketId = ticket.id
                                meta.ticket_id = ticket.id
                                meta.ticket_status = 'open'

                                console.log(`[chat] ✅ Ticket created: ${ticketId}`)

                                // Create admin notification
                                await createNotification(
                                    'new_ticket',
                                    `New Support Ticket: ${args.issue_summary}`,
                                    `Priority: ${args.priority}\nCategory: ${args.category}\n\n${args.description}`,
                                    ticket.id,
                                    userId
                                )

                                // Add initial message to ticket
                                await supabase
                                    .from('ticket_messages')
                                    .insert({
                                        ticket_id: ticket.id,
                                        sender_id: userId || null,
                                        sender_type: 'user',
                                        message: args.description || args.issue_summary,
                                        is_internal: false
                                    })

                                // Send email notification to support team
                                sendNewSupportTicketEmail(
                                    ticket.id,
                                    args.issue_summary,
                                    args.description || args.issue_summary,
                                    args.priority,
                                    args.category,
                                    userEmail
                                ).catch(e => console.error('[chat] Email to support failed:', e))

                                // Send confirmation email to user if we have their email
                                if (userEmail && userEmail !== 'anonymous@customer.com') {
                                    sendTicketConfirmationEmail(
                                        userEmail,
                                        ticket.id,
                                        args.issue_summary
                                    ).catch(e => console.error('[chat] Confirmation email failed:', e))
                                }

                                // Becky tells Christina on her phone (services/support-ping.ts).
                                await pingChristinaAboutTicket({
                                    kind: 'ticket',
                                    ticketId: ticket.id,
                                    subject: args.issue_summary,
                                    message: args.description || args.issue_summary,
                                    customerEmail: userEmail,
                                    priority: args.priority,
                                    category: args.category
                                })
                            } else {
                                console.error('[chat] ❌ Ticket creation error:', error)
                            }
                        } catch (e) {
                            console.error('[chat] Error creating ticket in DB:', e)
                        }
                    }

                    toolOutput = JSON.stringify({
                        success: true,
                        ticket_id: ticketId,
                        message: `Ticket created successfully. Reference: ${ticketId.slice(0, 8).toUpperCase()}. Our team has been notified and will respond soon.`
                    })
                }
                else if (toolCall.function.name === 'request_live_chat') {
                    const args = JSON.parse(toolCall.function.arguments)

                    try {
                        // One hand-off path for this tool and the widget's Talk to a person button (services/live-chat.ts).
                        const result = supabase
                            ? await startLiveChat(supabase, {
                                userId,
                                email: providedEmail,
                                reason: args.reason,
                                message,
                                ticketId: UUID_RE.test(String(args.ticket_id || '')) ? args.ticket_id : (meta.ticket_id || null),
                            }, { checkAgentAvailability, createNotification, pingChristinaAboutTicket })
                            : { ok: false, live: false, ticketId: null, email: null }

                        if (result.ticketId) meta.ticket_id = result.ticketId
                        if (result.live) {
                            meta.handoff = true
                            meta.live_chat = true
                            toolOutput = JSON.stringify({
                                success: true,
                                handoff: true,
                                message: "Christina from our shop has your message and will answer right here in this chat. If you have to go, add your email in the box below and her reply goes there too."
                            })
                        } else if (result.ok) {
                            toolOutput = JSON.stringify({
                                success: true,
                                handoff: false,
                                message: "Christina is away from the shop right now. Your message is saved as a ticket and she will write back by email."
                            })
                        } else {
                            toolOutput = JSON.stringify({ success: false, error: "Could not reach a person right now" })
                        }
                    } catch (e) {
                        console.error('[chat] Error requesting live chat:', e)
                        toolOutput = JSON.stringify({ success: false, error: "Could not process live chat request" })
                    }
                }

                messages.push({
                    role: 'tool',
                    tool_call_id: toolCall.id,
                    content: toolOutput
                })
            }

            // Second API call
            const secondResponse = await openai.chat.completions.create({
                ...CHAT_SETTINGS,
                messages,
            })

            return res.json({ response: withoutBold(secondResponse.choices[0].message.content ?? ''), meta })
        }

        // No tool called
        return res.json({ response: withoutBold(responseMessage.content ?? '') })

    } catch (error: any) {
        console.error('[chat] ❌ Error generating chat response:', error)
        return res.status(500).json({ error: error.message })
    }
})

export default router
