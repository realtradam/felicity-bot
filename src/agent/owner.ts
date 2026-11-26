/**
 * Restricted mode (proposal D7): the single Discord account allowed to drive Dispatch chats.
 *
 * This is a documented exception to Felicity's "no caller permission gates" principle: chat
 * threads relay into a full-power Dispatch agent on the owner's machine, so they are gated.
 * Nothing else in Felicity checks this ID, except the Minah board bridge (`!minah board`,
 * docs/agent-api.md §8), which reuses this gate for the same reason.
 */
export const OWNER_ID = '121809694691033089';

export function isOwner(userId: string): boolean {
  return userId === OWNER_ID;
}

export const RESTRICTED_REPLY =
  "Restricted mode is currently enabled, so I'll only listen to messages from my owner.";

export const OFFLINE_REPLY = 'Dispatch is offline — your message was not sent.';
