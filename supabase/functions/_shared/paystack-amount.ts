/**
 * Return the amount originally requested when Paystack initialized a
 * transaction. Paystack's `amount` can include a processing fee passed to
 * the customer, while `requested_amount` remains the merchant's checkout
 * amount. The database independently recalculates and checks the ticket total.
 */
export function getPaystackRequestedAmount(transaction: {
  amount?: unknown;
  requested_amount?: unknown;
}): number {
  const grossAmount = transaction?.amount;
  const requestedAmount = transaction?.requested_amount;

  if (!Number.isSafeInteger(grossAmount) || (grossAmount as number) <= 0) {
    throw new Error("Paystack returned an invalid gross transaction amount");
  }

  if (!Number.isSafeInteger(requestedAmount) || (requestedAmount as number) <= 0) {
    throw new Error("Paystack did not return a valid requested transaction amount");
  }

  if ((requestedAmount as number) > (grossAmount as number)) {
    throw new Error("Paystack requested amount cannot exceed the amount paid");
  }

  return requestedAmount as number;
}
