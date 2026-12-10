/**
 * Tool registry — combines factory-generated schemas with hand-coded tools.
 *
 * Factory tools come from the manifest (ADR-300). Hand-coded tools are
 * manage_accounts (account lifecycle) and queue_operations (meta-tool).
 */

import { generatedTools } from '../factory/registry.js';

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// Hand-coded tools that don't go through the factory
const handCodedSchemas: ToolSchema[] = [
  {
    name: 'manage_accounts',
    description: 'Manage Google Workspace account lifecycle: list, authenticate, check status, refresh credentials, update scopes, or remove accounts.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['list', 'authenticate', 'remove', 'status', 'refresh', 'scopes', 'capabilities'],
          description: 'list: show all accounts | authenticate: add an account, or reconnect one (opens browser) | remove: revoke access at Google and delete everything this server holds for the account | status: check token validity and scopes | refresh: renew credentials | scopes: add services to the grant this install holds for the account (opens browser); services it already holds are kept unless replace is true | capabilities: show available services, safety policies, and workspace status. authenticate and scopes open Google\'s consent page in the browser window that was in front last, with the account named by email preselected, and wait up to 5 minutes for the person to approve it. Before calling, tell the person which account to approve; someone who keeps one Google account per browser profile should bring that profile\'s window to the front first.',
        },
        email: { type: 'string', description: 'Required for remove, status, refresh, scopes. For authenticate, optional: the account being reconnected. One this install holds, or held until Google refused its token, keeps every service at the access it has unless access is given; otherwise the account is added' },
        category: { type: 'string', enum: ['personal', 'work', 'other'], description: 'For authenticate (default: personal)' },
        description: { type: 'string', description: 'For authenticate — optional label' },
        services: { type: 'string', description: 'For scopes (required) and authenticate (optional) — comma-separated service names (e.g. gmail,drive,calendar,sheets). On authenticate, omit it to ask for every service when adding an account, or for exactly what the install holds when reconnecting one' },
        replace: { type: 'boolean', description: "For scopes: set this install's grant to exactly the services listed, dropping the others it holds. Default false: listed services are added and the rest are kept at their level." },
        access: {
          type: 'string',
          enum: ['read', 'readwrite'],
          description: "How much this account may do. 'readwrite' is full access, and the default for an account the server has no record of; for a known account (email given) the default is the level it already has or had. 'read' asks Google for read-only permissions instead, so the account can look things up but cannot send, edit or delete. Some services have no read-only option — you will be told which before the browser opens, and nothing is authorized until you confirm.",
        },
        confirmWriteAccess: {
          type: 'boolean',
          description: "Set true to go ahead when 'read' was asked for but some services can only be granted full access. Only needed after a first call has told you which ones.",
        },
      },
      required: ['operation'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_workspace',
    description: 'Manage files and directories in the workspace sandbox. Each account has its own folder: attachments, downloads and exports land in the folder of the account that fetched them, and removing an account deletes its folder. Supports nested paths (e.g. "reports/q1/summary.csv").',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['list', 'read', 'write', 'delete', 'move', 'mkdir', 'compress', 'decompress'],
          description: 'list: with email, the account\'s files (recursive; past 100 entries each directory is one line); without email, each account folder\'s file count and the older files, each directory one line; path lists one directory | read: get file content | write: save content to file | delete: remove file or directory | move: move or rename a file/directory | mkdir: create a directory | compress: gzip a file | decompress: gunzip a file',
        },
        email: { type: 'string', description: "The account whose workspace folder to work in: a registered account, as manage_accounts list shows it (case does not matter). Required for write, move, mkdir, compress, decompress. For read, a name missing from the account's folder falls back to a file from before per-account folders. Omit it for list (every account folder, plus older files; path then lists a directory of older files), and for read or delete of a file from before per-account folders." },
        filename: { type: 'string', description: 'File path, may include directories (for read, write, delete, compress, decompress). E.g. "reports/q1/summary.csv"' },
        content: { type: 'string', description: 'File content to write (for write)' },
        path: { type: 'string', description: 'Directory path (for list: scope to subdirectory, for mkdir: directory to create)' },
        source: { type: 'string', description: 'Source path (for move)' },
        destination: { type: 'string', description: 'Destination path (for move, compress, decompress). Defaults to filename.gz for compress, strips .gz for decompress.' },
      },
      required: ['operation'],
      additionalProperties: false,
    },
  },
  {
    name: 'manage_scratchpad',
    description: 'Compose, edit, and deliver text content. Use for any multi-line content: emails, documents, descriptions. Compose in the scratchpad, edit by line or JSON path, attach files, then send to any target. For short one-liners, use the service tool directly instead.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'create', 'view', 'discard', 'list',
            'insert_lines', 'append_lines', 'replace_lines', 'remove_lines', 'copy_lines',
            'json_get', 'json_set', 'json_delete', 'json_insert',
            'attach', 'detach',
            'import', 'send',
          ],
          description: 'create: new buffer | view: show content | discard: free buffer | list: show all | insert_lines/append_lines/replace_lines/remove_lines: line editing | copy_lines: copy from another scratchpad | json_get/json_set/json_delete/json_insert: path-addressed JSON editing | attach/detach: file references | import: load from Google Workspace resource | send: deliver to target',
        },
        scratchpadId: { type: 'string', description: 'Scratchpad ID (sp-XXXX). Required for all operations except create and list.' },
        // create
        label: { type: 'string', description: 'For create: optional human-readable label' },
        format: { type: 'string', enum: ['text', 'markdown', 'json', 'csv'], description: 'For create: content format (default: text). Controls validation and addressing mode.' },
        // line ops
        content: { type: 'string', description: 'Text content. For create (pre-fill), insert_lines, append_lines, replace_lines.' },
        afterLine: { type: 'number', description: 'Insert after this line number (0 = prepend). For insert_lines, copy_lines, attach.' },
        startLine: { type: 'number', description: 'Start of line range (1-based). For replace_lines, remove_lines, copy_lines, view.' },
        endLine: { type: 'number', description: 'End of line range (inclusive). For replace_lines, remove_lines, copy_lines, view.' },
        // copy_lines
        fromScratchpadId: { type: 'string', description: 'For copy_lines: source scratchpad ID' },
        // json path ops
        path: { type: 'string', description: 'For json_* ops: JSON path (e.g., $.config.name, $.items[0].value)' },
        value: { description: 'For json_set, json_insert: value to set or insert (any JSON type)' },
        // attach
        source: { type: 'string', description: 'For attach: file source (workspace or drive). For import: resource type (doc, email, sheet, drive_file).' },
        filename: { type: 'string', description: "For attach (workspace source): filename in the account's workspace folder" },
        fileId: { type: 'string', description: 'For attach (drive source): Drive file ID. The file is downloaded into the workspace at attach time.' },
        email: { type: 'string', description: 'For attach: the account whose workspace folder holds the file (workspace source), or that can read the Drive file (drive source)' },
        refId: { type: 'string', description: 'For detach: attachment reference ID (att-1, att-2, etc.)' },
        // import
        sourceParams: { type: 'object', description: 'For import: source-specific parameters (e.g., { documentId, mode } for doc, { messageId } for email)' },
        // send
        target: { type: 'string', enum: ['email', 'email_draft', 'doc_create', 'doc_write', 'workspace', 'sheet_write', 'calendar_event', 'task_create'], description: 'For send: delivery target' },
        targetParams: { type: 'object', description: 'For send: target-specific parameters (e.g., { email, to, subject } for email, { email, filename } for workspace)' },
        keep: { type: 'boolean', description: 'For send: keep scratchpad after successful send (default: true)' },
      },
      required: ['operation'],
      additionalProperties: false,
    },
  },
  {
    name: 'bulk_operations',
    description: "Do many things in one call, two ways. mode:'queue' (default) runs different operations in sequence, chaining results with $N.field — works for every tool. mode:'batch' does ONE operation across many resources in a single Google request — far fewer round trips, but only where Google publishes a batch method.",
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['queue', 'batch'],
          description: "queue (default): N operations, N API calls, in order, with $N.field references between them. batch: ONE operation across many resources in a single API call — no $N references, because there is no 'between'.",
        },
        tool: {
          type: 'string',
          description: "batch only — the tool to call, e.g. 'manage_contacts'.",
        },
        operation: {
          type: 'string',
          description: "batch only — the operation to apply to every item, e.g. 'delete'. Ask for one that cannot batch and the error names the ones that can.",
        },
        email: {
          type: 'string',
          description: 'batch only — the account to act as.',
        },
        items: {
          type: 'array',
          items: { type: ['string', 'object'] },
          description: "batch only — one entry per resource. A bare id string is enough when that is all that differs, e.g. ['people/c1', 'people/c2']; use objects when items carry more, e.g. [{name: 'Ada Lovelace', contactEmail: 'ada@example.com'}]. Anything shared by the WHOLE batch — labels to add, a field mask — goes at the top level of this call, not in here.",
        },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              tool: {
                type: 'string',
                // Filled in below from the tools this server actually advertises. Written
                // out by hand, this list silently omitted every tool added after it: a new
                // tool worked on its own and was unreachable from a queue, with nothing to
                // say why. manage_contacts was the one that surfaced it.
                enum: [] as string[],
                description: 'Tool to call',
              },
              args: {
                type: 'object',
                description: 'Arguments for the tool. Use $N.field to reference results from earlier operations.',
              },
              onError: {
                type: 'string',
                enum: ['bail', 'continue'],
                description: 'bail: stop on error (default) | continue: skip and proceed',
              },
            },
            required: ['tool', 'args'],
          },
          maxItems: 10,
          description: 'Operations to execute sequentially',
        },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: 'summary: one-line status per operation (default) | full: include complete output from each operation',
        },
      },
      // `operations` is required for queue and absent for batch, so neither can be
      // required here. The handler validates per mode and names what is missing.
      additionalProperties: false,
    },
  },
];

/**
 * The former name, still advertised and still working. ADR-308.
 *
 * Removing it outright would answer an established call with "Unknown tool" and no
 * indication of what replaced it — MCP client configurations and agent habits both name
 * it. The schema is shared by reference with `bulk_operations`, so the two cannot drift
 * and the derived tool enum below fills both at once.
 *
 * Remove after one minor release.
 */
const DEPRECATED_ALIASES: Record<string, string> = {
  queue_operations: 'bulk_operations',
};

for (const [oldName, newName] of Object.entries(DEPRECATED_ALIASES)) {
  const target = handCodedSchemas.find((t) => t.name === newName);
  if (!target) continue;
  handCodedSchemas.push({
    name: oldName,
    description: `RENAMED to \`${newName}\`, which does the same thing. This name still works and will be removed in a future release. ${target.description}`,
    inputSchema: target.inputSchema,
  });
}

// Factory-generated schemas from the shared registry
const factorySchemas: ToolSchema[] = generatedTools.map(t => t.schema);

export const toolSchemas: ToolSchema[] = [
  ...handCodedSchemas,
  ...factorySchemas,
];

/**
 * Point queue_operations at every tool this server advertises — itself included.
 *
 * Done here rather than in the literal above because the factory schemas are not built
 * until `generatedTools` has run, and queue_operations is declared alongside the
 * hand-coded tools that come first.
 *
 * There is no carve-out. A queue is a tool call, so the tools a queue may name are the
 * tools; nesting is bounded by depth in handleQueue, which answers with a sentence saying
 * what the limit is, rather than by omission here, which would answer a plainly
 * advertised tool with "Unknown tool".
 */
const bulkTool = handCodedSchemas.find(t => t.name === 'bulk_operations');
if (bulkTool) {
  const operations = (bulkTool.inputSchema.properties as Record<string, { items: { properties: { tool: { enum: string[] } } } }>).operations;
  // The alias shares this inputSchema object by reference, so it is filled by the same
  // assignment and cannot disagree about which tools exist.
  operations.items.properties.tool.enum = toolSchemas.map(t => t.name);
}

export function getToolSchema(name: string): ToolSchema | undefined {
  return toolSchemas.find(t => t.name === name);
}
