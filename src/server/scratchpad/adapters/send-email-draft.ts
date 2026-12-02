/**
 * Send adapter: email_draft — creates a Gmail draft from scratchpad content.
 * sendMail(..., { draft: true }) builds the MIME message and uploads it.
 */

import { sendMail } from '../../../services/gmail/mail.js';
import type { HandlerResponse } from '../../handler.js';
import type { ScratchpadManager } from '../manager.js';

interface EmailDraftTargetParams {
  email: string;
  to?: string;
  subject?: string;
}

export async function sendEmailDraft(
  scratchpads: ScratchpadManager,
  scratchpadId: string,
  targetParams: EmailDraftTargetParams,
): Promise<HandlerResponse> {
  const content = scratchpads.getContent(scratchpadId);
  if (content === null) {
    return { text: `Scratchpad ${scratchpadId} not found.`, refs: { error: true } };
  }

  const { email, to, subject } = targetParams;
  if (!email) {
    return {
      text: `Send failed: email (account) is required.\nScratchpad ${scratchpadId} is still active.`,
      refs: { error: true, scratchpadId },
    };
  }

  // The side-table holds resolved paths. sendMail() checks each is in the sending
  // account's workspace folder (or a root file from before per-account folders).
  const attachments = scratchpads.getAttachments(scratchpadId);
  const attachmentFiles = attachments
    ? [...attachments.values()].filter(a => a.location).map(a => a.location)
    : [];

  try {
    // A draft still needs To and Subject headers; fall back to the account itself.
    const data = await sendMail(email, {
      to: to || email,
      subject: subject || '(draft)',
      body: content,
      draft: true,
      ...(attachmentFiles.length > 0 ? { attachmentFiles } : {}),
    });

    const draftId = data.id ?? 'unknown';
    const attNote = attachmentFiles.length > 0
      ? `\n**Attachments:** ${attachmentFiles.length}`
      : '';
    return {
      text: `Draft created.\n\n**Draft ID:** ${draftId}${to ? `\n**To:** ${to}` : ''}${subject ? `\n**Subject:** ${subject}` : ''}${attNote}`,
      refs: { scratchpadId, draftId },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      text: `Send failed: ${message}\nScratchpad ${scratchpadId} is still active.`,
      refs: { error: true, scratchpadId },
    };
  }
}
