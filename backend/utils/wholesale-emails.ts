// ============================================================================
// The two emails a wholesale applicant can get: approved, or not this time
// (task 5f977c5a). Pure, so the words are tested (wholesale-emails.test.ts);
// utils/email.ts sends them. Same look as ITP's welcome email: Mr. Imagine on
// the purple header, a white card, one button.
// ============================================================================
import { typedName } from './email-blocks.js'

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://imaginethisprinted.com'

const esc = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const money = (dollars: number): string =>
  dollars.toLocaleString('en-US', { style: 'currency', currency: 'USD' })

/** Payment terms are whole days; 0 means the order is paid when it is placed. */
export const termsLabel = (days: number): string =>
  days > 0 ? `${days} days` : 'Due at checkout'

export interface WholesaleEmail { subject: string; html: string; text: string }

export interface WholesaleApprovedInput {
  companyName: string
  firstName?: string | null
  tier: string
  /** 0.25 = 25% off. The rate checkout really takes off (WHOLESALE_TIER_DISCOUNT_RATES). */
  discountRate: number
  creditLimit: number
  paymentTerms: number
}

export interface WholesaleDeclinedInput {
  companyName: string
  firstName?: string | null
  reason: string
}

const paragraph = (inner: string): string =>
  `<p style="color: #374151; font-size: 16px; line-height: 1.6; margin: 0 0 16px;">${inner}</p>`

function layout(headline: string, bodyHtml: string, button: { label: string; url: string }, companyName: string): string {
  return `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: separate; border: 1px solid #ede9fe; border-radius: 16px; overflow: hidden;">
          <tr>
            <td align="center" style="background-color: #7c3aed; background-image: linear-gradient(135deg, #7c3aed 0%, #ec4899 100%); padding: 26px 24px;">
              <img src="${FRONTEND_URL}/mr-imagine/mr-imagine-waist-up-happy.png" alt="Mr. Imagine" width="96" style="width: 96px; height: auto; display: block; margin: 0 auto 12px;" />
              <h1 style="color: #ffffff; margin: 0; font-size: 24px; line-height: 1.3;">${headline}</h1>
            </td>
          </tr>
          <tr>
            <td style="background-color: #ffffff; padding: 28px 24px;">
              ${bodyHtml}
              <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin: 26px auto 6px;">
                <tr>
                  <td align="center" style="background-color: #7c3aed; border-radius: 12px;">
                    <a href="${button.url}" style="display: inline-block; color: #ffffff; padding: 15px 30px; text-decoration: none; font-weight: bold; font-size: 16px;">${button.label}</a>
                  </td>
                </tr>
              </table>
              <p style="color: #6b7280; font-size: 14px; text-align: center; margin: 14px 0 0;">Questions? Just hit reply. It comes straight to our shop inbox.</p>
            </td>
          </tr>
        </table>
        <p style="color: #6b7280; font-size: 12px; line-height: 1.6; text-align: center; margin: 18px 0 0;">
          Imagine This Printed &middot; 640 Goodyear Ave, Rockmart, GA 30153<br>
          You got this because ${esc(companyName)} applied for a wholesale account with us.
        </p>
      </div>
    `
}

const footerText = (companyName: string): string =>
  `Questions? Just hit reply. It comes straight to our shop inbox.\n\nImagine This Printed, 640 Goodyear Ave, Rockmart, GA 30153\nYou got this because ${companyName} applied for a wholesale account with us.`

export function wholesaleApprovedEmail(input: WholesaleApprovedInput): WholesaleEmail {
  const name = typedName(input.firstName)
  const tier = input.tier.charAt(0).toUpperCase() + input.tier.slice(1)
  const percent = `${Math.round(input.discountRate * 100)}%`
  const url = `${FRONTEND_URL}/wholesale`
  const rows: Array<[string, string]> = [['Your tier', tier], ['Your price', `${percent} off`]]
  // No credit given means nothing to say about it. "$0" reads like a refusal.
  if (input.creditLimit > 0) {
    rows.push(['Credit limit', money(input.creditLimit)], ['Payment terms', termsLabel(input.paymentTerms)])
  }
  const hello = name ? `Hi ${name},` : 'Hi,'
  const welcome = `is approved for wholesale at Imagine This Printed.`
  const how =
    `Sign in with this email address and your ${percent} comes off your cart at checkout.` +
    // Same exception the checkout makes (backend/shared/wholesale.ts takesWholesaleTier).
    ` Blank tees, creators' own shirts and the 2 for $25 deal keep their regular price.` +
    // Nothing at checkout reads the credit limit yet, so don't let them find that out with a full cart.
    (input.creditLimit > 0 ? ' Online checkout still takes full payment when you order.' : '')

  const html = layout(
    'You&rsquo;re approved for wholesale',
    `${paragraph(esc(hello))}
              ${paragraph(`<strong>${esc(input.companyName)}</strong> ${welcome}`)}
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: separate; background-color: #f5f3ff; border-radius: 12px; margin: 0 0 16px;">
                ${rows.map(([label, value]) => `<tr>
                  <td style="padding: 12px 18px; color: #6b7280; font-size: 15px;">${esc(label)}</td>
                  <td align="right" style="padding: 12px 18px; color: #1c1917; font-size: 16px; font-weight: bold;">${esc(value)}</td>
                </tr>`).join('')}
              </table>
              ${paragraph(esc(how))}`,
    { label: 'Open your wholesale account', url },
    input.companyName
  )
  const text = [
    hello,
    `${input.companyName} ${welcome}`,
    rows.map(([label, value]) => `${label}: ${value}`).join('\n'),
    how,
    `Open your wholesale account: ${url}`,
    footerText(input.companyName),
  ].join('\n\n')
  return { subject: `You're approved for wholesale: ${input.companyName}`, html, text }
}

export function wholesaleDeclinedEmail(input: WholesaleDeclinedInput): WholesaleEmail {
  const name = typedName(input.firstName)
  const url = `${FRONTEND_URL}/wholesale`
  const hello = name ? `Hi ${name},` : 'Hi,'
  const thanks = `Thank you for applying for wholesale with`
  const sorry = `We can't approve it right now. Here is why:`
  const next = `If that changes, or we got something wrong, you can apply again any time. Your regular account works the same as before.`

  const html = layout(
    'About your wholesale application',
    `${paragraph(esc(hello))}
              ${paragraph(`${thanks} <strong>${esc(input.companyName)}</strong>. ${esc(sorry)}`)}
              <div style="background-color: #f5f3ff; border-left: 4px solid #7c3aed; border-radius: 8px; padding: 14px 18px; margin: 0 0 16px;">
                <p style="color: #1c1917; font-size: 16px; line-height: 1.6; margin: 0; white-space: pre-wrap;">${esc(input.reason)}</p>
              </div>
              ${paragraph(esc(next))}`,
    { label: 'Apply again', url },
    input.companyName
  )
  const text = [
    hello,
    `${thanks} ${input.companyName}. ${sorry}`,
    input.reason,
    next,
    `Apply again: ${url}`,
    footerText(input.companyName),
  ].join('\n\n')
  return { subject: `About your wholesale application: ${input.companyName}`, html, text }
}
