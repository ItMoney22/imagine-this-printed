// An order's shipping_address, read under every spelling it has been written with.
//
// The store's checkout writes address / zipCode. Orders from I AM and ZenTress keep whatever
// that site sent: line1, line2, zip. The label is bought from toShippoAddress in
// backend/routes/orders.ts, so the order screen reads the same names in the same order, or a
// label typed by hand from the screen loses what the bought one has (task f3b9756a).
// order-address.test.ts fails when the two lists differ.

export interface OrderAddressLines {
  address1: string
  address2: string
  city: string
  state: string
  zip: string
}

export function readOrderAddress(raw: any): OrderAddressLines {
  const addr = raw || {}
  return {
    address1: addr.street1 || addr.address1 || addr.address || addr.line1 || '',
    address2: addr.street2 || addr.address2 || addr.line2 || '',
    city: addr.city || '',
    state: addr.state || addr.province || '',
    zip: addr.zip || addr.zipCode || addr.postal_code || addr.postalCode || ''
  }
}
