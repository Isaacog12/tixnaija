import { describe, expect, it } from "vitest";
import { getPaystackRequestedAmount } from "../../supabase/functions/_shared/paystack-amount";

describe("getPaystackRequestedAmount", () => {
  it("uses the original requested amount when Paystack passes its fee to the customer", () => {
    expect(
      getPaystackRequestedAmount({ amount: 203046, requested_amount: 200000 }),
    ).toBe(200000);
  });

  it("accepts a transaction with no additional customer fee", () => {
    expect(
      getPaystackRequestedAmount({ amount: 200000, requested_amount: 200000 }),
    ).toBe(200000);
  });

  it("rejects a missing requested amount instead of guessing", () => {
    expect(() => getPaystackRequestedAmount({ amount: 203046 })).toThrow(
      "Paystack did not return a valid requested transaction amount",
    );
  });

  it("rejects a requested amount greater than the actual charge", () => {
    expect(() =>
      getPaystackRequestedAmount({ amount: 199999, requested_amount: 200000 }),
    ).toThrow("Paystack requested amount cannot exceed the amount paid");
  });

  it("rejects non-integer or unsafe amounts", () => {
    expect(() =>
      getPaystackRequestedAmount({ amount: 203046.5, requested_amount: 200000 }),
    ).toThrow("Paystack returned an invalid gross transaction amount");
  });
});
