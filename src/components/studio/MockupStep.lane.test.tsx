// @vitest-environment jsdom
// A customer's mockup cards never say what drew them or how an engine failed.
// The team's cards do: David needs to see what is running what.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import MockupStep from './MockupStep'
import { adminLane, customerLane, StudioLaneProvider, type StudioLane } from './lane'
import { initialStepFlowState, type StepFlowState } from './stepFlowReducer'

vi.mock('../../lib/api', () => ({
  aiProducts: {},
  customerStepFlow: {},
  etsy: {},
  stepFlow: {},
}))

afterEach(cleanup)

const engineError = 'replicate google/nano-banana-2-lite failed: request timed out'

const state = {
  ...initialStepFlowState,
  step: 'mockups',
  productId: 'p-1',
  productKind: 'garment',
  product: { id: 'p-1', category: 'shirts', metadata: {} },
  stepFlow: {
    version: 1,
    idea: 'ghost',
    approvals: {},
    shots: {
      product: { status: 'done', approved: false, url: 'https://cdn.test/a.png', assetId: 'a-1', engine: 'print-true/openai/gpt-image-2.6-flare+composite' },
      model: { status: 'failed', approved: false, error: engineError },
    },
  },
} as unknown as StepFlowState

const show = (lane: StudioLane, shown: StepFlowState = state) =>
  render(
    <StudioLaneProvider lane={{ ...lane, api: new Proxy({}, { get: () => async () => ({ subjects: [] }) }) as StudioLane['api'] }}>
      <MockupStep state={shown} dispatch={vi.fn()} refresh={vi.fn(async () => {})} />
    </StudioLaneProvider>
  )

describe('MockupStep — who sees the engine', () => {
  it('names no engine to a customer, on a finished card or a failed one', () => {
    const { container } = show(customerLane)

    expect(container.innerHTML).not.toMatch(/gpt|openai|flare|replicate|banana/i)
    expect(screen.getByText('This one did not finish. Press Redo to try again.')).toBeTruthy()
  })

  it('shows the team the engine and the raw failure', () => {
    show(adminLane)

    expect(screen.getByText('gpt-image-2.6-flare + real print')).toBeTruthy()
    expect(screen.getByText(engineError)).toBeTruthy()
  })
})

describe('MockupStep — a failed picture the customer paid for', () => {
  const withJob = (input: Record<string, unknown>) =>
    ({
      ...state,
      stepFlow: { ...state.stepFlow, shots: { model: { status: 'failed', approved: false, error: engineError, jobId: 'job-1' } } },
      jobs: [{ id: 'job-1', product_id: 'p-1', type: 'step_flow_model_shot', status: 'failed', error: engineError, input }],
    }) as unknown as StepFlowState

  it('says the ITC is back once it is', () => {
    show(customerLane, withJob({ itc_charge_id: 'charge-1', itc_charge_settled: { outcome: 'refunded' } }))

    expect(screen.getByText('This one did not finish. Press Redo to try again.')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('Your ITC for it is back in your wallet.')
  })

  it('says it is on its way until then', () => {
    show(customerLane, withJob({ itc_charge_id: 'charge-1' }))
    expect(screen.getByRole('status').textContent).toBe('Your ITC for it is on its way back to your wallet.')
  })

  it.each([
    ['nothing was paid for it', {}],
    ['the server could not tell', { itc_charge_id: 'charge-1', itc_charge_settled: { outcome: 'uncertain' } }],
  ])('promises nothing when %s', (_name, input) => {
    show(customerLane, withJob(input))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
