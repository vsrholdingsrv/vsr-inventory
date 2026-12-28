import { it, expect, vi } from "vitest";
import { sendMail } from "../src/mailer";
import { stripeMode } from "../src/routes/hostedBilling";

it("keeps live billing off without explicit activation", () => {
  try {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_fixture");
    vi.stubEnv("STRIPE_CORE_PRICE_ID", "price_A");
    vi.stubEnv("STRIPE_PRO_PRICE_ID", "price_B");
    vi.stubEnv("STRIPE_ENABLE_LIVE", "false");
    expect(stripeMode()).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
it("checks Resend delivery acceptance without sending an email", async () => {
  const mail = {
    to: "sample@example.test",
    subject: "Sample invite",
    text: "Sample only",
  };
  try {
    vi.stubEnv("RESEND_API_KEY", "sample");
    vi.stubEnv("MAIL_FROM", "sender@example.test");
    const mock = vi.fn().mockResolvedValue(Response.json({ id: "example" }));
    vi.stubGlobal("fetch", mock);
    expect((await sendMail(mail)).sent).toBe(true);
    expect(JSON.parse(mock.mock.calls[0][1].body)).toMatchObject({
      to: [mail.to],
      from: "sender@example.test",
    });
    vi.stubEnv("RESEND_API_KEY", "");
    expect((await sendMail(mail)).sent).toBe(false);
    expect(mock).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
