export function sample(id = 'evt_order_1048') {
  return { id, type: 'order.created', data: { order_id: 'ORD-1048', customer: 'Northstar Studio', amount_cents: 24800, currency: 'EUR' } };
}
export function fixtures() {
  return [
    sample('evt_northstar_1048'),
    { ...sample('evt_atelier_1049'), data: { order_id: 'ORD-1049', customer: 'Atelier Supply', amount_cents: 129900, currency: 'EUR' } },
    sample('evt_northstar_1048'),
    { ...sample('evt_cedar_1050'), data: { order_id: 'ORD-1050', customer: 'Cedar & Co.', amount_cents: '840.00', currency: 'EUR' } },
    { ...sample('evt_meridian_1051'), data: { order_id: 'REJECT-1051', customer: 'Meridian Works', amount_cents: 67500, currency: 'EUR' } },
    { ...sample('evt_fieldwork_1052'), data: { order_id: 'ORD-1052', customer: 'Fieldwork Design', amount_cents: 15600, currency: 'EUR' } }
  ];
}
