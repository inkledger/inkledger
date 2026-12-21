// Gitea's (and Forgejo's) webhook deliveries: the signature, the delivery id
// and the event, read from the raw request. The provider contract has no
// webhook operation yet (webhooks are the last provider work, D5): these are
// the pieces the receiving route will bind to it. Payloads are signals only.
import { headerOf, hmacHex, sameSecret, type DeliveryHeaders } from "../core/webhooks";
import type { Instant } from "@contracts/values";
import { instantFrom } from "@contracts/values";

/** The signature a delivery carries: Gitea writes it in X-Gitea-Signature (Forgejo also X-Forgejo-Signature), a hex HMAC-SHA256 of the body, with no prefix. */
const signatureOf = (h: DeliveryHeaders) => headerOf(h, "x-gitea-signature") ?? headerOf(h, "x-forgejo-signature");

/** Whether the body (as received, byte for byte) was signed with the hook's secret. */
function verifyWebhook(secret: string, rawBody: string | Uint8Array, headers: DeliveryHeaders): boolean {
  const given = signatureOf(headers)?.trim().toLowerCase();
  return !!given && !!secret && sameSecret(given, hmacHex(secret, rawBody));
}

/** The delivery's id (a UUID, the same on a redelivery): what makes handling it idempotent. */
const webhookDeliveryId = (headers: DeliveryHeaders): string | null => headerOf(headers, "x-gitea-delivery") ?? headerOf(headers, "x-forgejo-delivery") ?? null;

/** The event name ("issues", "issue_comment"…). */
export const webhookEvent = (headers: DeliveryHeaders): string | null => headerOf(headers, "x-gitea-event") ?? headerOf(headers, "x-forgejo-event") ?? null;

/** The canonical event an event name stands for (a signal: the issue is read again), or null for what the layer doesn't follow. */
function canonicalWebhookEvent(event: string | null): "issueChanged" | "commentAdded" | null {
  if (event === "issues" || event === "issue_label" || event === "issue_assign" || event === "issue_milestone") return "issueChanged";
  if (event === "issue_comment") return "commentAdded";
  return null;
}

/** When the delivery says it was sent: deliveries carry no timestamp, so the change it reports is the best answer (null when unreadable). */
function webhookSentAt(rawBody: string): Instant | null {
  try {
    const p = JSON.parse(rawBody) as { comment?: { updated_at?: string }; issue?: { updated_at?: string } };
    return instantFrom(p.comment?.updated_at ?? p.issue?.updated_at ?? null);
  } catch {
    return null;
  }
}

/** The webhook operations of this provider, as one object for the receiving route. */
export const giteaWebhook = {
  verify: verifyWebhook,
  deliveryId: webhookDeliveryId,
  event: webhookEvent,
  canonicalEvent: canonicalWebhookEvent,
  sentAt: webhookSentAt,
};
