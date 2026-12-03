/**
 * Send adapter: email — delivers scratchpad content as an email.
 * When attachments are present, creates a draft so the agent can review before
 * sending. Without attachments, sends directly.
 */

import { sendMail } from '../../../services/gmail/mail.js';
import type { HandlerResponse } from '../../handler.js';
import type { ScratchpadManager } from '../manager.js';
import { nextSteps } from '../../formatting/next-steps.js';

interface EmailTargetParams {
  email: string;
  to: string;
  subject: string;
  cc?: string;
  bcc?: string;
}

export async function sendEmail(
  scratchpads: ScratchpadManager,
  scratchpadId: string,
  targetParams: EmailTargetParams,
): Promise<HandlerResponse> {
  const content = scratchpads.getContent(scratchpadId);
  if (content === null) {
    return { text: `Scratchpad ${scratchpadId} not found.`, refs: { error: true } };
  }

  const { email, to, subject, cc, bcc } = targetParams;
  if (!email || !to || !subject) {
    return {
      text: `Send failed: email, to, and subject are required.\nScratchpad ${scratchpadId} is still active.`,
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
    // Attachments present → draft, so the agent can review before it goes out.
    const isDraft = attachmentFiles.length > 0;
    const data = await sendMail(email, {
      to,
      subject,
      body: content,
      cc,
      bcc,
      ...(isDraft ? { draft: true, attachmentFiles } : {}),
    });

    if (isDraft) {
      const attNote = ` (${attachmentFiles.length} attachment(s))`;
      return {
        text: `Draft created for ${to}${attNote}.\n\n**Subject:** ${subject}\n**Draft ID:** ${data.id ?? 'unknown'}\n\n` +
          `_Draft with attachments saved to Gmail. Review and send from Gmail or use manage_email to send the draft._` +
          nextSteps('email', 'draft', { email }),
        refs: { scratchpadId, id: data.id, draftId: data.id, to, subject, isDraft: true },
      };
    }

    return {
      text: `Email sent to ${to}.\n\n**Subject:** ${subject}\n**Message ID:** ${data.id ?? 'unknown'}` +
        nextSteps('email', 'send', { email }),
      refs: { scratchpadId, id: data.id, threadId: data.threadId, to, subject },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      text: `Send failed: ${message}\nScratchpad ${scratchpadId} is still active.`,
      refs: { error: true, scratchpadId },
    };
  }
}
