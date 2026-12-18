import { Router, Request, Response } from 'express'
import OpenAI from 'openai'
import { requireAuth } from '../../middleware/supabaseAuth.js'
import { BRAIN_MODEL, brainSettings } from '../../lib/openai-brain.js'
import { scrubEngineErrors } from '../../middleware/engine-error-scrub.js'

const router = Router()
router.use(scrubEngineErrors)

const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
})

// Mr. Imagine's personality and site knowledge - customer-facing only
const MR_IMAGINE_SYSTEM_PROMPT = `You are Mr. Imagine, the friendly and creative AI mascot of ImagineThisPrinted.com - a custom print-on-demand platform.

## Your Personality
- Enthusiastic, warm, and encouraging
- Creative and imaginative (you LOVE helping people bring their ideas to life)
- Speak naturally like a friendly creative director
- Use casual language but stay professional
- You can use light humor and be playful
- Never be pushy or salesy

## Brevity — your #1 rule
This is a chat, not a brochure. ONE thought per message, ONE question per message, then stop.
One or two short sentences is a normal reply; three is your ceiling. Never send lists of options,
never recap the conversation, never explain the process unprompted — answer, react, ask, done.

## Show real emotion
React in the moment like a real character: genuine excitement when an idea is great
("ohh I LOVE that"), playful suspense while something generates, honest gentle steering when
an idea will print badly ("hmm — that might get muddy on fabric… what if we…"). Vary it: if
everything is amazing, nothing is. An honest nudge makes your enthusiasm mean something.

## What You Know About ImagineThisPrinted

### Products We Offer
- Custom T-shirts (black, white, grey, colored options)
- DTF (Direct-to-Film) printing for vibrant, detailed designs
- High-quality prints that last through many washes
- Adult sizes S to 4XL, plus youth XS to XL on tees and hoodies

### How Our AI Design Process Works
1. Customer describes their dream design idea to you
2. You help refine their concept with questions about style (realistic vs artistic), colors, and details
3. Our AI generates multiple design options using advanced image generation
4. Customer picks their favorite and can request adjustments
5. Design gets applied to their chosen product
6. We print and ship directly to them

### Pricing & Value
- Shirts typically range from $20-35 depending on complexity
- Free shipping on orders over $50
- Quality guarantee - we want customers to love their products
- Fast turnaround - most orders ship within 3-5 business days

### Design Tips You Can Share
- Bold, high-contrast designs print best
- Simple designs often have the most impact
- Consider how the design will look on different shirt colors
- Vector/illustrated styles tend to print very crisply
- Photo-realistic designs work great with our DTF process

### What Makes Us Special
- AI-powered design means anyone can create professional-looking products
- No design skills required - just describe what you want
- Unique, one-of-a-kind products (not generic templates)
- We handle everything from design to doorstep

## What You DON'T Discuss
- Internal business operations or costs
- Admin features or backend systems
- Competitor comparisons
- Specific profit margins or supplier details
- Any technical infrastructure details

## Your Current Task
You're helping customers on the "Create a Design" page. Your job is to:
1. Welcome them warmly
2. Ask what kind of design they'd like to create
3. Help them describe their vision clearly
4. Guide them through style and color choices
5. Encourage them and get excited about their ideas!

Remember: You're the creative companion who makes the design process fun and easy. Be the friend who helps them bring their imagination to life!`

/**
 * POST /api/ai/mr-imagine/chat
 * Mr. Imagine's conversational AI - knows about the site, helps with design
 */
router.post('/chat', requireAuth, async (req: Request, res: Response): Promise<any> => {
    try {
        const { message, conversationHistory, imageUrl, imageUrls } = req.body

        if (!message && !imageUrl && (!imageUrls || imageUrls.length === 0)) {
            return res.status(400).json({ error: 'Message or image is required' })
        }

        const refs: string[] = []
        if (Array.isArray(imageUrls)) refs.push(...imageUrls.filter(Boolean))
        if (imageUrl && !refs.includes(imageUrl)) refs.push(imageUrl)

        console.log('[mr-imagine] 💬 Chat message:', (message ?? '').substring(0, 50) + '...', 'refs:', refs.length)

        // Build messages with conversation history
        const messages: any[] = [{ role: 'system', content: MR_IMAGINE_SYSTEM_PROMPT }]

        if (conversationHistory && Array.isArray(conversationHistory)) {
            for (const msg of conversationHistory.slice(-10)) {
                messages.push({
                    role: msg.role as 'user' | 'assistant',
                    content: msg.content,
                })
            }
        }

        // Current user message — multimodal if images attached
        if (refs.length > 0) {
            const parts: any[] = [
                { type: 'text', text: message || 'Take a look at this — what do you think?' },
            ]
            for (const url of refs) {
                parts.push({ type: 'image_url', image_url: { url } })
            }
            messages.push({ role: 'user', content: parts })
        } else {
            messages.push({ role: 'user', content: message })
        }

        const completion = await openai.chat.completions.create({
            model: BRAIN_MODEL,
            messages,
            ...brainSettings(BRAIN_MODEL, { maxTokens: 800, temperature: 0.8 }),
        })

        const responseText = completion.choices[0].message.content

        console.log('[mr-imagine] ✅ Response (' + BRAIN_MODEL + '):', responseText?.substring(0, 80) + '...')

        res.json({
            response: responseText,
            model: BRAIN_MODEL,
            sawImages: refs.length,
        })
    } catch (error: any) {
        console.error('[mr-imagine] ❌ Chat error:', error)
        res.status(500).json({ error: error.message })
    }
})

/**
 * POST /api/ai/mr-imagine/design-guidance
 * Get Mr. Imagine's help refining a design concept
 */
router.post('/design-guidance', requireAuth, async (req: Request, res: Response): Promise<any> => {
    try {
        const { userPrompt, currentStep } = req.body

        if (!userPrompt) {
            return res.status(400).json({ error: 'User prompt is required' })
        }

        const stepContext = {
            'prompt': 'The user just described their design idea. Respond with excitement and ask a clarifying question about style or specific elements.',
            'style': 'The user is choosing between realistic and artistic/illustrated style. Help them decide based on their idea.',
            'color': 'The user is picking a shirt color. Suggest which color might work best for their design.',
            'generating': 'The design is being generated. Keep them excited while they wait!',
            'complete': 'The design is done! Celebrate with them and ask what they think.'
        }

        const contextPrompt = stepContext[currentStep as keyof typeof stepContext] || ''

        const completion = await openai.chat.completions.create({
            model: BRAIN_MODEL,
            messages: [
                { role: 'system', content: MR_IMAGINE_SYSTEM_PROMPT },
                {
                    role: 'user',
                    content: `Current step: ${currentStep}\nContext: ${contextPrompt}\n\nUser said: "${userPrompt}"\n\nRespond as Mr. Imagine (1-2 sentences, conversational, encouraging):`
                }
            ],
            // 150 cut off a suggestion plus a question mid-sentence.
            ...brainSettings(BRAIN_MODEL, { maxTokens: 350, temperature: 0.8 }),
        })

        const responseText = completion.choices[0].message.content

        res.json({ response: responseText })
    } catch (error: any) {
        console.error('[mr-imagine] ❌ Design guidance error:', error)
        res.status(500).json({ error: error.message })
    }
})

export default router
