// @vitest-environment jsdom
// Submitting a design keeps its mockup, which moves the picture (task 98da8f88). The product has to
// carry the address it moved to: the one the screen was showing is in temp and stops opening.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const TEMP = 'https://storage.googleapis.com/photos/temp/designs/mockup_g1.jpg'
const KEPT = 'https://storage.googleapis.com/photos/mockups/designs/mockup_g1.jpg'

const api = vi.hoisted(() => ({
  generateMockup: vi.fn(),
  getMockupStatus: vi.fn(),
  selectMockup: vi.fn(),
  submitDesign: vi.fn(),
  discardMockup: vi.fn(),
}))
vi.mock('../../lib/api', () => ({ imaginationApi: api }))

import MakeProductModal from './MakeProductModal'

const onBalanceUpdate = vi.fn()
const open = () =>
  render(
    <MemoryRouter>
      <MakeProductModal isOpen onClose={vi.fn()} designUrl="https://cdn.test/design.png" itcBalance={100} onBalanceUpdate={onBalanceUpdate} />
    </MemoryRouter>,
  )
/** Presses through to a finished render, the way a customer gets there. */
const renderMockup = async () => {
  open()
  fireEvent.click(screen.getByText('Put it on apparel'))
  fireEvent.click(screen.getByText(/Generate mockup/))
  await waitFor(() => expect(api.getMockupStatus).toHaveBeenCalled(), { timeout: 5000 })
}
const submit = async () => fireEvent.click(await screen.findByText('Submit for approval'))

beforeEach(() => {
  vi.resetAllMocks()
  api.generateMockup.mockResolvedValue({ data: { ok: true, generationId: 'g1', newBalance: 75 } })
  api.getMockupStatus.mockResolvedValue({ data: { ok: true, status: 'completed', mockupUrl: TEMP } })
  api.selectMockup.mockResolvedValue({ data: { ok: true, mediaId: 'g1', downloadUrl: KEPT } })
  api.submitDesign.mockResolvedValue({ data: { ok: true } })
})
afterEach(cleanup)

describe('submitting a design with a mockup', () => {
  it('sends the address the picture was kept at, and shows that one', async () => {
    await renderMockup()
    await submit()

    await screen.findByText(/Submitted for review/)
    expect(api.selectMockup).toHaveBeenCalledWith('g1')
    expect(api.submitDesign).toHaveBeenCalledWith(expect.objectContaining({ mockup_url: KEPT }))
    expect(screen.getByAltText('Mockup').getAttribute('src')).toBe(KEPT)
  }, 10_000)

  it('still submits with the picture it has when keeping it fails', async () => {
    api.selectMockup.mockRejectedValue(new Error('Failed to move mockup to permanent storage'))
    await renderMockup()
    await submit()

    await screen.findByText(/Submitted for review/)
    expect(api.submitDesign).toHaveBeenCalledWith(expect.objectContaining({ mockup_url: TEMP }))
  }, 10_000)
})

// Task 107955e1: a failed mockup whose refund failed too had nothing to press.
describe('a mockup that failed', () => {
  const failed = (refunded?: boolean) =>
    api.getMockupStatus.mockResolvedValue({ data: { ok: true, status: 'failed', errorMessage: null, refunded } })
  const button = () => screen.findByRole('button', { name: 'Get my 25 ITC back' })

  it('and was not refunded offers the ITC back, and paying it updates the balance', async () => {
    failed(false)
    api.discardMockup.mockResolvedValue({ data: { ok: true, refundAmount: 25, newBalance: 100 } })
    await renderMockup()

    expect(screen.queryByText(/you were refunded/)).toBeNull()
    fireEvent.click(await button())

    await screen.findByText(/25 ITC is back in your wallet/)
    expect(api.discardMockup).toHaveBeenCalledWith('g1')
    expect(onBalanceUpdate).toHaveBeenLastCalledWith(100)
    expect(screen.queryByRole('button', { name: 'Get my 25 ITC back' })).toBeNull()
  }, 10_000)

  it('keeps the button when the refund fails again', async () => {
    failed(false)
    api.discardMockup.mockRejectedValue(new Error('Could not refund this mockup, please try again'))
    await renderMockup()
    fireEvent.click(await button())

    await screen.findByText(/please try again/)
    expect(await button()).toBeTruthy()
  }, 10_000)

  // undefined: the site can go live before the API does.
  it.each([true, undefined])('and was refunded (%s) says so, with nothing to press', async (refunded) => {
    failed(refunded)
    await renderMockup()

    await screen.findByText(/you were refunded/)
    expect(screen.queryByRole('button', { name: 'Get my 25 ITC back' })).toBeNull()
  }, 10_000)
})
