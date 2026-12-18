// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import api from '../lib/api'
import AdminWholesaleApplications from './AdminWholesaleApplications'

vi.mock('../lib/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))

const application = {
  id: 'a1', company_name: 'Corner Store', business_type: 'retailer', tax_id: null, contact_first_name: 'Rosa', contact_last_name: 'Diaz',
  contact_email: 'rosa@example.com', contact_phone: null, message: null, status: 'pending', reviewed_at: null, rejection_reason: null,
  created_at: '2026-12-15T12:00:00Z', account: { role: 'customer', tier: null, creditLimit: 0, paymentTerms: 30 }, canApprove: true,
}
const open = async (...applications: object[]) => {
  vi.mocked(api.get).mockResolvedValue({ data: { applications } })
  render(<AdminWholesaleApplications />)
  await screen.findByText(/Corner Store|Nobody is waiting/)
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

beforeEach(() => {
  vi.mocked(api.get).mockReset()
  vi.mocked(api.post).mockReset().mockResolvedValue({ data: { ok: true, emailed: true } })
})
afterEach(cleanup)

describe('AdminWholesaleApplications', () => {
  it('starts at no tier, $0 credit and due at checkout, and will not approve without a tier', async () => {
    await open(application)
    press('Approve')
    expect((screen.getByLabelText('Tier') as HTMLSelectElement).value).toBe('')
    expect((screen.getByLabelText('Credit limit ($)') as HTMLInputElement).value).toBe('0')
    expect((screen.getByLabelText('Payment terms') as HTMLSelectElement).value).toBe('0')
    press('Approve and email them')
    expect(screen.getByRole('alert').textContent).toBe('Pick a tier.')
    expect(api.post).not.toHaveBeenCalled()
    type('Tier', 'silver')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('picking a tier never fills in the credit', async () => {
    await open(application)
    press('Approve')
    type('Tier', 'platinum')
    expect((screen.getByLabelText('Credit limit ($)') as HTMLInputElement).value).toBe('0')
  })

  it.each(['', '-5', '1e6', 'lots', '1,000'])('does not read %j as a credit limit', async value => {
    await open(application)
    press('Approve')
    type('Tier', 'silver')
    type('Credit limit ($)', value)
    press('Approve and email them')
    expect(screen.getByRole('alert').textContent).toMatch(/credit limit/)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('sends exactly what was typed and takes the shop off the list', async () => {
    await open(application)
    press('Approve')
    type('Tier', 'silver')
    type('Credit limit ($)', '250')
    type('Payment terms', '15')
    press('Approve and email them')
    expect((await screen.findByRole('status')).textContent).toBe('Corner Store is a wholesale buyer now. We emailed rosa@example.com.')
    expect(api.post).toHaveBeenCalledWith('/api/wholesale/admin/applications/a1/approve', { tier: 'silver', creditLimit: 250, paymentTerms: 15 })
    expect(screen.getByText(/Nobody is waiting/)).toBeTruthy()
  })

  it('says so when the email did not go out', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { ok: true, emailed: false } })
    await open(application)
    press('Decline')
    type(/Why not/, 'No address yet.')
    press('Decline and email them')
    expect((await screen.findByRole('status')).textContent).toMatch(/was declined\. The email did not go out/)
    expect(api.post).toHaveBeenCalledWith('/api/wholesale/admin/applications/a1/decline', { reason: 'No address yet.' })
  })

  it('will not decline without a reason', async () => {
    await open(application)
    press('Decline')
    press('Decline and email them')
    expect(screen.getByRole('alert').textContent).toMatch(/Type a reason/)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('keeps the form and shows the reason when the server refuses', async () => {
    vi.mocked(api.post).mockRejectedValue(new Error('This application was already answered.'))
    await open(application)
    press('Approve')
    type('Tier', 'gold')
    press('Approve and email them')
    expect((await screen.findByRole('alert')).textContent).toBe('This application was already answered.')
    expect((screen.getByLabelText('Tier') as HTMLSelectElement).value).toBe('gold')
  })

  it('will not approve an admin or a vendor, and says why', async () => {
    await open({ ...application, canApprove: false, account: { ...application.account, role: 'admin' } })
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/This account is an admin/)).toBeTruthy()
  })

  it('a failed load is not an empty list', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('HTTP 500')).mockResolvedValueOnce({ data: { applications: [application] } })
    render(<AdminWholesaleApplications />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/did not load/)
    expect(screen.queryByText(/Nobody is waiting/)).toBeNull()
    press('Try again')
    expect(await screen.findByText('Corner Store')).toBeTruthy()
  })
})
