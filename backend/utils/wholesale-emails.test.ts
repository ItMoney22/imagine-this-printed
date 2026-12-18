import { describe, expect, it } from 'vitest'
import { termsLabel, wholesaleApprovedEmail, wholesaleDeclinedEmail } from './wholesale-emails.js'

const approved = { companyName: 'Corner Store', firstName: 'Rosa', tier: 'silver', discountRate: 0.25, creditLimit: 250, paymentTerms: 15 }

describe('wholesaleApprovedEmail', () => {
  it('says what they were given, in the html and in the plain text', () => {
    const { subject, html, text } = wholesaleApprovedEmail(approved)
    expect(subject).toBe("You're approved for wholesale: Corner Store")
    for (const body of [html, text]) {
      for (const words of ['Hi Rosa', 'Corner Store', 'Silver', '25% off', '$250.00', '15 days', 'still takes full payment', '/wholesale']) expect(body).toContain(words)
    }
    expect(text).not.toMatch(/[<>]|&\w+;/)
  })

  it('leaves credit out when none was given', () => {
    const { html, text } = wholesaleApprovedEmail({ ...approved, creditLimit: 0, paymentTerms: 30 })
    for (const body of [html, text]) expect(body).not.toMatch(/credit|\$0|30 days|full payment/i)
  })

  it('says which products keep their regular price', () => {
    for (const body of [wholesaleApprovedEmail(approved).html, wholesaleApprovedEmail(approved).text]) expect(body).toMatch(/Blank tees, creators(&#39;|') own shirts and the 2 for \$25 deal keep their regular price\./)
  })

  it('reads well with no first name', () => {
    expect(wholesaleApprovedEmail({ ...approved, firstName: null }).text).toMatch(/^Hi,\n/)
  })

  it('names zero days as due at checkout', () => {
    expect(termsLabel(0)).toBe('Due at checkout')
    expect(termsLabel(30)).toBe('30 days')
  })
})

describe('wholesaleDeclinedEmail', () => {
  it('gives the reason and the way back in', () => {
    const { subject, html, text } = wholesaleDeclinedEmail({ companyName: 'Corner Store', firstName: 'Rosa', reason: 'We need a business address.' })
    expect(subject).toBe('About your wholesale application: Corner Store')
    for (const body of [html, text]) {
      for (const words of ['Hi Rosa', 'We need a business address.', 'Apply again', '/wholesale']) expect(body).toContain(words)
    }
  })

  it('escapes what people typed', () => {
    const { html } = wholesaleDeclinedEmail({ companyName: '<b>Shop</b>', firstName: 'Al', reason: '<img src=x onerror=alert(1)>' })
    expect(html).not.toMatch(/<b>Shop|<img src=x/)
    expect(html).toContain('&lt;b&gt;Shop&lt;/b&gt;')
  })
})
