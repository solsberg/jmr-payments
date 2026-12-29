const moment = require('moment'),
      get = require('lodash/get');

// Builds the changes that record a checkout session against a registration, as a
// single multi-path firebase update so that they are all applied or none are.
//
// Stripe can deliver the same event more than once, including concurrently:
// - records are keyed on the session ID, so concurrent deliveries write the same records
// - updates is null once the session is recorded as paid, so that a late delivery
//   can't apply a cart the user has started since
function buildCheckoutPayment(checkoutSession, registration, promotions, serverTimestamp) {
  const isPaid = checkoutSession.payment_status === "paid";
  const payments = get(registration, "account.payments") || {};
  const existingKey = Object.keys(payments)
    .find(k => payments[k].checkout_session_id === checkoutSession.id);
  const existingPayment = payments[existingKey];

  if (get(existingPayment, "status") === "paid") {
    return { payment: existingPayment, updates: null };
  }

  const payment = Object.assign({
    checkout_session_id: checkoutSession.id,
    created_at: serverTimestamp
  }, existingPayment, {
    status: isPaid ? "paid" : "pending",
    payment_id: checkoutSession.payment_intent,
    amount: checkoutSession.amount_total
  });

  const order = Object.assign({}, registration.order, registration.cart);
  const donation = isPaid ? order.donation : null;

  if (!order.created_at) {
    order.created_at = serverTimestamp;
  }
  if (get(promotions, 'roomUpgrade.available') || (get(registration, 'roomUpgrade.available') &&
      moment(registration.roomUpgrade.timestamp).add(30, 'minutes').isAfter(moment()))) {
    order.roomUpgrade = true;
  }

  //discountCode
  const discountCode = get(promotions, 'discountCode.name');
  if (!!discountCode && !order.discountCode) {
    order.discountCode = discountCode;
  }
  order.applyDiscountCode = null;
  if (!!donation) {
    delete order.donation;
  }

  const updates = {
    [`account/payments/${existingKey || checkoutSession.id}`]: payment,
    order,
    cart: null
  };
  if (!registration.created_at) {
    updates.created_at = serverTimestamp;
  }
  if (!!donation) {
    updates[`account/donations/${checkoutSession.id}`] = {
      amount: donation,
      created_at: serverTimestamp
    };
  }
  return { payment, updates };
}

module.exports = { buildCheckoutPayment };
