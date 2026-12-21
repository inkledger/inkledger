import { reasonOf, type InvalidSlot } from "@contracts/desk";
import type { MessageKey } from "@/i18n";

/** The words (as a message key) for why a pane kept as not valid is not: the reason in plain language. */
export const invalidReasonKey = (slot: InvalidSlot): MessageKey => `pages.desk.invalid.reason.${reasonOf(slot)}`;
