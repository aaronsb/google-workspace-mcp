/**
 * Send adapter: workspace — writes scratchpad content to a file in the account's
 * workspace folder. Attachments are copied alongside the content file.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  accountWorkspaceDir, prepareAccountWrite, registeredAccount, resolveAccountPath, verifyAccountReadable,
  verifyPathSafety,
} from '../../../executor/workspace.js';
import type { HandlerResponse } from '../../handler.js';
import type { ScratchpadManager } from '../manager.js';

interface WorkspaceTargetParams {
  /** The account whose workspace folder receives the file. */
  email: string;
  filename: string;
}

export async function sendWorkspace(
  scratchpads: ScratchpadManager,
  scratchpadId: string,
  targetParams: WorkspaceTargetParams,
): Promise<HandlerResponse> {
  const content = scratchpads.getContent(scratchpadId);
  if (content === null) {
    return { text: `Scratchpad ${scratchpadId} not found.`, refs: { error: true } };
  }

  const { email: given, filename } = targetParams;
  if (!given || !filename) {
    return {
      text: `Send failed: email (the account whose workspace folder receives the file) and filename are required for workspace target.\nScratchpad ${scratchpadId} is still active.`,
      refs: { error: true, scratchpadId },
    };
  }

  try {
    // This target reaches no Google API, so nothing has checked the address yet.
    const email = await registeredAccount(given);
    const filePath = await prepareAccountWrite(email, filename);
    await fs.writeFile(filePath, content, 'utf-8');

    const size = Buffer.byteLength(content);

    // Copy attachments alongside the content file. Both ends are held to the account:
    // the source must be in its folder (or a root file from before per-account
    // folders), the destination is its name's last segment in the target's folder.
    const attachments = scratchpads.getAttachments(scratchpadId);
    const accountDir = accountWorkspaceDir(email);
    const targetDir = path.relative(accountDir, path.dirname(filePath));
    let copiedCount = 0;
    const failures: string[] = [];
    for (const att of attachments?.values() ?? []) {
      try {
        await verifyAccountReadable(email, att.location);
        const destPath = resolveAccountPath(email, path.join(targetDir, path.basename(att.filename)));
        await verifyPathSafety(destPath, accountDir);
        if (path.resolve(att.location) !== destPath) {
          await fs.copyFile(att.location, destPath);
        } else {
          // The file already sits where the user asked for it: it is theirs now, and
          // discarding the scratchpad must not delete it.
          scratchpads.releaseAttachmentFile(scratchpadId, att.refId);
        }
        copiedCount++;
      } catch (err) {
        failures.push(`${att.refId} (${att.filename}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const attNote =
      (copiedCount > 0 ? `\n${copiedCount} attachment(s) copied alongside.` : '') +
      (failures.length > 0 ? `\n${failures.length} attachment(s) not copied:\n- ${failures.join('\n- ')}` : '');

    return {
      text: `Written to workspace: **${filename}** (${size} bytes)${attNote}\n\n**Path:** ${filePath}`,
      refs: {
        scratchpadId, filename, path: filePath, size, attachmentsCopied: copiedCount,
        ...(failures.length > 0 ? { attachmentsFailed: failures } : {}),
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      text: `Send failed: ${message}\nScratchpad ${scratchpadId} is still active.`,
      refs: { error: true, scratchpadId },
    };
  }
}
