import { getPaystackRequestedAmount } from "./paystack-amount.ts";

Deno.test("uses requested amount when Paystack passes fees to the customer", () => {
  const amount = getPaystackRequestedAmount({
    amount: 203046,
    requested_amount: 200000,
  });
  if (amount !== 200000) throw new Error(`Expected 200000, received ${amount}`);
});

Deno.test("accepts transactions where the customer is not charged an extra fee", () => {
  const amount = getPaystackRequestedAmount({
    amount: 200000,
    requested_amount: 200000,
  });
  if (amount !== 200000) throw new Error(`Expected 200000, received ${amount}`);
});

Deno.test("rejects a missing requested amount instead of guessing", () => {
  let rejected = false;
  try {
    getPaystackRequestedAmount({ amount: 203046 });
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error("Expected missing requested_amount to be rejected");
});

Deno.test("rejects a requested amount greater than the actual charge", () => {
  let rejected = false;
  try {
    getPaystackRequestedAmount({ amount: 199999, requested_amount: 200000 });
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error("Expected inconsistent Paystack amounts to be rejected");
});

Deno.test("rejects unsafe or non-integer amounts", () => {
  let rejected = false;
  try {
    getPaystackRequestedAmount({ amount: 203046.5, requested_amount: 200000 });
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error("Expected a non-integer gross amount to be rejected");
});
