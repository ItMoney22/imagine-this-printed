import { describe, expect, it } from 'vitest'
import { readOrderAddress } from './order-address'
import screenSource from './order-address.ts?raw'
import labelSource from '../../backend/routes/orders.ts?raw'

/** The `addr.x || addr.y` names behind one field, in the order they are tried. */
const names = (source: string, field: string) => {
  const line = source.match(new RegExp(`^\\s*${field}: (addr\\..*)$`, 'm'))?.[1] ?? ''
  return [...line.matchAll(/addr\.(\w+)/g)].map(m => m[1])
}

describe('readOrderAddress', () => {
  it('reads the store checkout spelling', () => {
    expect(readOrderAddress({ address: '1 Test Street', city: 'Decatur', state: 'GA', zipCode: '30030' }))
      .toEqual({ address1: '1 Test Street', address2: '', city: 'Decatur', state: 'GA', zip: '30030' })
  })

  it('reads the I AM and ZenTress spelling', () => {
    expect(readOrderAddress({ line1: '1 Test Street', line2: 'Apt 4B', city: 'Decatur', state: 'GA', zip: '30030' }))
      .toEqual({ address1: '1 Test Street', address2: 'Apt 4B', city: 'Decatur', state: 'GA', zip: '30030' })
  })

  it('is all blanks for an order with no address', () => {
    expect(readOrderAddress(null)).toEqual({ address1: '', address2: '', city: '', state: '', zip: '' })
  })

  it.each([['address1', 'street1'], ['address2', 'street2'], ['city', 'city'], ['state', 'state'], ['zip', 'zip']])(
    'the screen\'s %s tries the same names as the label\'s %s',
    (screenField, labelField) => {
      const label = names(labelSource, labelField)
      expect(label.length).toBeGreaterThan(0)
      expect(names(screenSource, screenField)).toEqual(label)
    }
  )
})
