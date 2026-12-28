/**
 * mailer.ts — outbound email for reset/invite links (v0.6.0).
 *
 * No provider is connected yet. When RESEND_API_KEY is set on the API
 * service, mail goes out through Resend (MAIL_FROM sets the sender;
 * a verified domain is needed to mail anyone other than the account
 * owner). Until then sendMail reports { sent: false } and the caller
 * surfaces the link in-app for the owner to share directly — the
 * flow works either way, nothing silently pretends to have emailed.
 */

export type MailFailureReason = 'not_configured' | 'refused' | 'unreachable';

export interface MailResult {
  sent: boolean;
  reason?: MailFailureReason;
  detail?: string;
}

export function mailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

export function appUrl(): string {
  return (
    process.env.APP_URL ?? 'https://vsr-inventory-1.onrender.com'
  ).replace(/\/$/, '');
}

export async function sendMail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<MailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return { sent: false, reason: 'not_configured', detail: 'No email provider connected yet' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.MAIL_FROM ?? 'VSR Inventory <onboarding@resend.dev>',
        to: [input.to],
        subject: input.subject,
        text: input.text,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      // eslint-disable-next-line no-console
      console.error('[mail] provider refused', res.status, detail.slice(0, 200));
      return {
        sent: false,
        reason: 'refused',
        detail: `Email provider refused (${res.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      };
    }
    return { sent: true };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[mail] send failed', err);
    return {
      sent: false,
      reason: 'unreachable',
      detail: err instanceof Error ? err.message : 'Email provider unreachable',
    };
  }
}
