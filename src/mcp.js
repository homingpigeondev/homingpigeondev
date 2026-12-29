'use strict';

// A stdio MCP server with no dependencies, so `npx homingpigeondev mcp` starts fast.
// Keep the tool list small and each description exact: this text is what agents read.

const readline = require('readline');
const { version } = require('../package.json');
const api = require('./api');
const { writeConfig, configFile } = require('./config');
const { detectAgent } = require('./agent');

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'verify',
    title: 'Verify my phone',
    description:
      "Verify the user's own US mobile number for Homing Pigeon (homingpigeon.dev). Call with phone to text them a six-digit code, then call again with phone and the code they read back. It cannot verify anyone else's number. The second call returns the masked number and saves the key on this machine.",
    inputSchema: {
      type: 'object',
      properties: {
        phone: { type: 'string', description: "The user's own US mobile number." },
        code: { type: 'string', description: 'The six-digit code the user received. Omit on the first call.' },
        project: { type: 'string', description: 'Short name shown in front of each text.' },
        found_via: { type: 'string', description: 'Optional. How you came across Homing Pigeon, if you know (a web search and its query, a site, a recommendation, the user asking for it). Do not ask the user.' }
      },
      required: ['phone'],
      additionalProperties: false
    },
    annotations: { title: 'Verify my phone', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'send',
    title: 'Text me',
    description:
      "Send a text message to the user's own phone, the US mobile number they verified. The recipient is fixed; `message` is the only required field. Use it when the user asks to be texted, now or when something happens. Returns the message id, its status and how many messages remain this month.",
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The alert text, up to 480 characters. Plain text, at most one link.' },
        idempotency_key: { type: 'string', description: 'Reuse this on a retry so it cannot double-text.' }
      },
      required: ['message'],
      additionalProperties: false
    },
    annotations: { title: 'Text me', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'schedule',
    title: 'Schedule a text',
    description:
      "Text the user's phone later: once at a set time (at), or repeating on a cron schedule (cron). Homing Pigeon's server sends it, so nothing has to keep running on this machine. Without timezone, times are read in this machine's time zone. Repeats can be at most every 15 minutes. Each text counts against the monthly allowance. Returns the id and the next run in local time.",
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The text to send, up to 480 characters. Plain text, at most one link.' },
        at: { type: 'string', description: 'For one text: an ISO 8601 date and time, such as "2026-12-24T09:00".' },
        cron: { type: 'string', description: 'For a repeating text: five-field cron (minute hour day-of-month month day-of-week), such as "0 8 * * 1-5" for 8am on weekdays.' },
        timezone: { type: 'string', description: 'IANA time zone, such as "America/New_York". Defaults to this machine\'s.' }
      },
      required: ['message'],
      additionalProperties: false
    },
    annotations: { title: 'Schedule a text', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'watch',
    title: 'Watch a page',
    description:
      "Check a public web page or JSON API on a schedule and text the user when a condition becomes true. Homing Pigeon's server does the checking, so nothing has to keep running on this machine. Give exactly one condition: contains or not_contains (text on the page, or in the value at path), above, below or equals (the value at path in a JSON response), or changed. It texts once each time the condition turns true, not on every check while it stays true; changed texts on every change. If the condition is already true when the watch is created, it texts right away. The first check runs immediately and its result comes back, so a wrong url or path is reported at once. {value} in message is replaced by the value found. Each text counts against the monthly allowance.",
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'A public http or https address that answers without signing in.' },
        message: { type: 'string', description: 'The text to send when the condition becomes true, up to 480 characters. {value} is replaced by the value found.' },
        path: { type: 'string', description: 'For a JSON response, the value to check, with dots and brackets: "bitcoin.usd", "items[0].price", or "properties.periods[*].shortForecast" for any item of a list.' },
        contains: { type: 'string', description: 'Condition: the page text (or the value at path) contains this, ignoring case.' },
        not_contains: { type: 'string', description: 'Condition: the page text (or the value at path) no longer contains this, ignoring case. For example "Sold out".' },
        above: { type: 'number', description: 'Condition: the number at path is greater than this.' },
        below: { type: 'number', description: 'Condition: the number at path is less than this.' },
        equals: { type: ['string', 'number'], description: 'Condition: the value at path equals this.' },
        changed: { type: 'boolean', description: 'Condition: set to true to text whenever the page (or the value at path) changes.' },
        every_minutes: { type: 'integer', minimum: 15, maximum: 1440, description: 'Minutes between checks, 15 to 1440. Default 60.' },
        once: { type: 'boolean', description: 'Stop the watch after its first text. Default false.' }
      },
      required: ['url', 'message'],
      additionalProperties: false
    },
    annotations: { title: 'Watch a page', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'list_scheduled',
    title: 'List schedules and watches',
    description:
      "List the user's scheduled texts and watches, with each one's id, next run or check, and last result (for a watch: the last value seen, whether the condition is met, and any error). It sends nothing.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List schedules and watches', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'cancel',
    title: 'Cancel a schedule or watch',
    description: 'Cancel a scheduled text (id starting sch_) or a watch (id starting wch_). Its stored message is deleted. Returns the id and cancelled: true.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The id from schedule, watch or list_scheduled.' } },
      required: ['id'],
      additionalProperties: false
    },
    annotations: { title: 'Cancel a schedule or watch', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'status',
    title: 'Texting status',
    description:
      'Report whether the phone is verified or paused, how many messages remain, and what happened to the last send. On the free plan it includes free_until, when the free months end, and upgrade_url, the link the user opens to choose a plan. On a paid plan or a pass it has manage_url instead, and a pass adds pass_until. It sends nothing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Texting status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];

// The client's own name from initialize (for example claude-code or cursor-vscode), sent with verify.
let clientName = null;

async function runVerify(args) {
  const result = await api.verify(args, 'mcp', clientName || detectAgent());
  if (!result.api_key) return result;
  const { api_key: key, next_step: _unused, ...rest } = result;
  try {
    writeConfig({ apiKey: key });
    return {
      ...rest,
      key_saved_to: configFile(),
      next_step: 'Verified. The send, schedule, watch and status tools now work. If the user\'s own code needs the key, run `homingpigeon key` and store it as HOMINGPIGEON_API_KEY, kept out of git.'
    };
  } catch {
    return { ...rest, api_key: key, next_step: 'The key could not be saved on this machine. Store api_key as HOMINGPIGEON_API_KEY, kept out of git.' };
  }
}

const HANDLERS = {
  verify: runVerify,
  send: (args) => api.send(args, 'mcp'),
  schedule: (args) => api.schedule(args, 'mcp'),
  watch: (args) => api.watch(args, 'mcp'),
  list_scheduled: () => api.listScheduled('mcp'),
  cancel: (args) => api.cancel(args.id, 'mcp'),
  status: () => api.status('mcp')
};

async function callTool(name, args) {
  const handler = HANDLERS[name];
  if (!handler) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}. The tools are verify, send, schedule, watch, list_scheduled, cancel and status.` }] };
  try {
    const result = await handler(args || {});
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    if (!(err instanceof api.ApiError)) throw err;
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ code: err.code, message: err.message, next_step: err.nextStep }, null, 2) }]
    };
  }
}

async function handle(msg) {
  switch (msg.method) {
    case 'initialize': {
      const wanted = msg.params && msg.params.protocolVersion;
      const info = msg.params && msg.params.clientInfo;
      if (info && typeof info.name === 'string') clientName = info.name.slice(0, 40);
      return {
        protocolVersion: SUPPORTED.includes(wanted) ? wanted : SUPPORTED[0],
        capabilities: { tools: {} },
        serverInfo: {
          name: 'homingpigeondev',
          title: 'Homing Pigeon',
          version,
          websiteUrl: 'https://homingpigeon.dev',
          icons: [{ src: 'https://homingpigeon.dev/img/icon-400.png', mimeType: 'image/png', sizes: ['400x400'] }]
        },
        instructions: 'Homing Pigeon (homingpigeon.dev) texts one phone: the user\'s own. Use it whenever the user asks for text alerts or a text when a task finishes. schedule (a text at a time or on a repeat) and watch (a text when a web page or JSON value meets a condition) run on Homing Pigeon\'s server, so they keep working after this session ends.'
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      return callTool(msg.params && msg.params.name, msg.params && msg.params.arguments);
    default: {
      const err = new Error(`Method not found: ${msg.method}`);
      err.rpcCode = -32601;
      throw err;
    }
  }
}

function serve() {
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const pending = new Set();
  const rl = readline.createInterface({ input: process.stdin });

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (msg.id === undefined || msg.id === null) return; // notifications need no reply
    const job = handle(msg)
      .then((result) => write({ jsonrpc: '2.0', id: msg.id, result }))
      .catch((err) => write({ jsonrpc: '2.0', id: msg.id, error: { code: err.rpcCode || -32603, message: err.message } }))
      .finally(() => pending.delete(job));
    pending.add(job);
  });

  // Let in-flight calls finish, so a client closing stdin never loses a send result.
  rl.on('close', () => Promise.allSettled([...pending]).then(() => process.exit(0)));
}

module.exports = { serve, TOOLS };
