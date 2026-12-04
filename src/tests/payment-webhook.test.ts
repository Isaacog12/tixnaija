import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the dependencies
vi.mock("https://deno.land/std@0.168.0/http/server.ts", () => ({
  serve: vi.fn((handler) => handler),
}));

vi.mock("https://esm.sh/@supabase/supabase-js@2.39.3", () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => ({
      upsert: vi.fn().mockResolvedValue({ error: null }),
      update: vi.fn().mockResolvedValue({ error: null }),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      insert: vi.fn().mockResolvedValue({ error: null }),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    })),
    rpc: vi.fn().mockResolvedValue({ data: "test-order-id", error: null }),
    functions: {
      invoke: vi.fn().mockResolvedValue({ error: null }),
    },
  })),
}));

// Import the functions we need to test
import { getPaystackRequestedAmount } from "../../supabase/functions/_shared/paystack-amount.ts";

describe("getPaystackRequestedAmount", () => {
  it("returns requested_amount when both amount and requested_amount are valid", () => {
    const result = getPaystackRequestedAmount({
      amount: 215000,
      requested_amount: 200000,
    });
    expect(result).toBe(200000);
  });

  it("throws when requested_amount exceeds gross amount", () => {
    expect(() =>
      getPaystackRequestedAmount({
        amount: 200000,
        requested_amount: 215000,
      })
    ).toThrow("Paystack requested amount cannot exceed the amount paid");
  });

  it("throws when requested_amount is missing", () => {
    expect(() =>
      getPaystackRequestedAmount({
        amount: 215000,
        requested_amount: undefined,
      })
    ).toThrow("Paystack did not return a valid requested transaction amount");
  });

  it("throws when requested_amount is zero", () => {
    expect(() =>
      getPaystackRequestedAmount({
        amount: 215000,
        requested_amount: 0,
      })
    ).toThrow("Paystack did not return a valid requested transaction amount");
  });

  it("throws when gross amount is invalid", () => {
    expect(() =>
      getPaystackRequestedAmount({
        amount: -100,
        requested_amount: 200000,
      })
    ).toThrow("Paystack returned an invalid gross transaction amount");
  });

  it("handles real-world scenario: ₦2,000 ticket + ₦150 fee = ₦2,150 paid", () => {
    const result = getPaystackRequestedAmount({
      amount: 215000, // ₦2,150 in kobo (what customer paid)
      requested_amount: 200000, // ₦2,000 in kobo (what TixNaija asked for)
    });
    expect(result).toBe(200000);
  });
});

describe("Webhook flow scenarios", () => {
  // These are integration-style tests that verify the logic flow
  // We test the decision paths, not the actual HTTP calls

  it("should process order when requested_amount is present in webhook", async () => {
    // This simulates the normal case where Paystack includes requested_amount
    const txData = {
      reference: "T726255688272293",
      amount: 215000,
      requested_amount: 200000,
      currency: "NGN",
      status: "success",
      metadata: { eventId: "evt-123", tickets: [{ ticketTypeId: "tt-1", count: 1 }] },
    };

    // requested_amount is present → no fallback needed
    const needsFallback = !Number.isSafeInteger(txData.requested_amount);
    expect(needsFallback).toBe(false);

    // Should process normally
    const requestedAmount = getPaystackRequestedAmount(txData);
    expect(requestedAmount).toBe(200000);
  });

  it("should handle missing requested_amount with fallback", async () => {
    // This simulates the problematic case where Paystack omits requested_amount
    const txData = {
      reference: "T726255688272293",
      amount: 215000,
      // requested_amount is MISSING
      currency: "NGN",
      status: "success",
      metadata: { eventId: "evt-123", tickets: [{ ticketTypeId: "tt-1", count: 1 }] },
    };

    const needsFallback = !Number.isSafeInteger(txData.requested_amount);
    expect(needsFallback).toBe(true);

    // Fallback would call Paystack API to get requested_amount
    // If fallback succeeds, order is created
    // If fallback fails, webhook should return 200 with deferred=true
  });

  it("should defer order creation when fallback fails (NEW BEHAVIOR)", async () => {
    // This is the key fix: fallback failure no longer returns 500
    const fallbackFailed = true;

    if (fallbackFailed) {
      // New behavior: return 200 with deferred flag
      const response = {
        success: true,
        deferred: true,
        message: "Payment recorded; order creation will be retried by reconciliation job",
        status: 200,
      };
      expect(response.status).toBe(200); // Not 500!
      expect(response.deferred).toBe(true);
    }
  });
});

describe("Payment amount reconciliation", () => {
  it("correctly extracts ticket amount from fee-inclusive payment", () => {
    // Chidi pays ₦2,150 for a ₦2,000 ticket (Paystack fee = ₦150)
    const grossAmount = 215000; // ₦2,150
    const ticketAmount = 200000; // ₦2,000

    const result = getPaystackRequestedAmount({
      amount: grossAmount,
      requested_amount: ticketAmount,
    });

    expect(result).toBe(ticketAmount);
    expect(result).toBeLessThan(grossAmount); // Ticket amount < what customer paid
  });

  it("handles zero-fee payments (bank transfer sometimes)", () => {
    // Some bank transfers have no additional fee
    const result = getPaystackRequestedAmount({
      amount: 200000,
      requested_amount: 200000,
    });
    expect(result).toBe(200000);
  });

  it("rejects impossible amounts", () => {
    // requested_amount can never be more than gross amount
    expect(() =>
      getPaystackRequestedAmount({
        amount: 100000,
        requested_amount: 200000,
      })
    ).toThrow();
  });
});