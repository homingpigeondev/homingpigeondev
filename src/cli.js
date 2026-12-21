'use strict';

const api = require('./api');
const { writeConfig, readConfig, configFile, apiKey } = require('./config');
const { version } = require('../package.json');

const HELP = `Homing Pigeon (homingpigeon.dev) sends text-message alerts from your code or your coding agent to one phone: yours.

Usage:
  homingpigeon verify <phone> [--project name]    Text a six-digit code to your own phone
  homingpigeon verify <phone> <code>              Finish verifying and save the key
  homingpigeon send <message>                     Text yourself (or pipe the message in)
  homingpigeon schedule <message> --at <time>     Text yourself later, e.g. --at 2027-01-08T09:00
  homingpigeon schedule <message> --cron "<cron>" Text yourself on a repeat, e.g. --cron "0 8 * * 1-5"
  homingpigeon watch <url> <message> --contains <text>
                                                  Text yourself when a page or JSON API meets a condition
  homingpigeon scheduled                          List your schedules and watches
  homingpigeon cancel <id>                        Cancel a schedule or watch
  homingpigeon status                             Show messages left and the last send
  homingpigeon upgrade                            Get the link to pay for more texts (or manage your plan)
  homingpigeon key                                Print the saved key
  homingpigeon hook install <agent> [--after N]   Text you when the agent finishes or waits on you
  homingpigeon hook uninstall <agent>             Remove those hooks
  homingpigeon mcp                                Run the MCP server on stdio

Schedules and watches run on Homing Pigeon's server, so this computer can be off. Times without a zone use
this computer's time zone (or --timezone America/New_York). Watch conditions: --contains, --not-contains,
--above N, --below N, --equals X or --changed; --path picks a JSON value (properties.periods[*].shortForecast),
--every N checks every N minutes (15-1440, default 60), --once stops after the first text. {value} in the
message is replaced by the value found.

Agents: claude-code, codex, cursor. --after N sets the minutes a turn must run before it texts you (default 5).
Options: --json prints the raw response, --idempotency-key <key> stops a retried send from double-texting,
--found-via <text> on verify optionally says how you came across Homing Pigeon.`;

function parse(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) positional.push(arg);
    else if (['--json', '--help', '--version', '--no-open', '--changed', '--once'].includes(arg)) flags[arg.slice(2)] = true;
    else {
      flags[arg.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return { positional, flags };
}

function readPipedInput() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

const print = (flags, data, line) => console.log(flags.json ? JSON.stringify(data, null, 2) : line);

async function verify(positional, flags) {
  const [phone, code] = positional;
  if (!phone) throw new api.ApiError('invalid_phone', 'A phone number is required.', 'Run: homingpigeon verify +15551234567');
  const result = await api.verify({ phone, code, project: flags.project, found_via: flags['found-via'] });
  if (!result.api_key) {
    return print(flags, result, `Code sent to ${result.phone}. Then run: homingpigeon verify ${phone} <code>`);
  }
  writeConfig({ apiKey: result.api_key });
  const { api_key: _hidden, ...safe } = result;
  return print(flags, { ...safe, key_saved_to: configFile() }, `Verified ${result.phone}. Key saved to ${configFile()}.\nTry: homingpigeon send "It works."`);
}

async function send(positional, flags) {
  const message = positional.length ? positional.join(' ') : (await readPipedInput()).trim();
  if (!message) throw new api.ApiError('missing_message', 'A message is required.', 'Run: homingpigeon send "Backtest finished."');
  const result = await api.send({ message, idempotency_key: flags['idempotency-key'] });
  print(flags, result, `Sent ${result.id}${result.duplicate ? ' (already sent, not repeated)' : ''}.`);
}

async function status(flags) {
  const s = await api.status();
  const last = s.last_send ? `${s.last_send.status} (${s.last_send.id})` : 'none';
  const freeUntil = s.free_until ? new Date(s.free_until).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : null;
  const freeLine = s.free_period_ended ? `free months ended ${freeUntil}` : freeUntil ? `free until ${freeUntil}` : 'free';
  const plan = s.upgrade_url ? `\nPlan: ${freeLine}. To choose a plan, run: homingpigeon upgrade` : s.manage_url ? '\nPlan: paid' : '';
  print(flags, s, `Phone: ${s.phone}${s.paused ? ' (paused: text START to resume)' : ''}\nMessages left: ${s.messages_remaining}${plan}\nLast send: ${last}`);
}

async function schedule(positional, flags) {
  const message = positional.join(' ').trim();
  if (!message || (!flags.at && !flags.cron)) {
    throw new api.ApiError('invalid_command', 'A message and --at or --cron are required.', 'Run: homingpigeon schedule "Dentist at 10." --at 2027-01-08T09:00');
  }
  const r = await api.schedule({ message, at: flags.at, cron: flags.cron, timezone: flags.timezone });
  print(flags, r, `Scheduled ${r.id}. ${r.cron ? 'Next' : 'It sends'}: ${r.next_run_local}.`);
}

const NUMBER_FLAGS = ['above', 'below'];
async function watch(positional, flags) {
  const [url, ...words] = positional;
  const message = words.join(' ').trim();
  if (!url || !message) {
    throw new api.ApiError('invalid_command', 'A url, a message and a condition are required.', 'Run: homingpigeon watch https://example.com/item "Back in stock" --not-contains "sold out"');
  }
  const input = { url, message };
  for (const [flag, field] of [['contains', 'contains'], ['not-contains', 'not_contains'], ['above', 'above'], ['below', 'below'], ['equals', 'equals'], ['path', 'path']]) {
    if (flags[flag] !== undefined) input[field] = NUMBER_FLAGS.includes(flag) ? Number(flags[flag]) : flags[flag];
  }
  if (flags.changed) input.changed = true;
  if (flags.once) input.once = true;
  if (flags.every !== undefined) input.every_minutes = Number(flags.every);
  const r = await api.watch(input);
  const now = r.condition_met_now ? (r.texted_now ? ' The condition is already true, so it texted you now.' : ' The condition is already true.') : '';
  print(flags, r, `Watching${r.id && !r.done ? ` ${r.id}` : ''} every ${r.every_minutes || input.every_minutes || 60} minutes. Current value: ${r.current_value || '(none)'}.${now}`);
}

async function scheduled(flags) {
  const r = await api.listScheduled();
  const lines = [
    ...r.schedules.map((s) => `${s.id}  ${s.cron ? `cron "${s.cron}"` : 'once'}  next ${s.next_run_local}  "${s.message}"`),
    ...r.watches.map((w) => `${w.id}  ${w.url}  ${JSON.stringify(w.condition)}  every ${w.every_minutes} min  ${w.last_error ? `error: ${w.last_error}` : `last value: ${w.last_value ?? '-'}`}`)
  ];
  print(flags, r, lines.length ? lines.join('\n') : 'No schedules or watches.');
}

async function cancelCommand(positional, flags) {
  const r = await api.cancel(positional[0]);
  print(flags, r, `Cancelled ${r.id}.`);
}

// Best effort, only for a person at a terminal. Agents and scripts get the printed link.
function openBrowser(url) {
  const { spawn } = require('child_process');
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    // No browser here; the link is already printed.
  }
}

async function upgrade(flags) {
  const s = await api.status();
  if (s.manage_url) {
    return print(flags, { plan: 'paid', manage_url: s.manage_url }, `You're on the paid plan. To change your card or cancel, open:\n${s.manage_url}`);
  }
  if (!s.upgrade_url) {
    throw new api.ApiError('upgrade_unavailable', 'Upgrading is not available right now.', 'Try again later.');
  }
  const data = { plan: 'free', messages_remaining: s.messages_remaining, upgrade_url: s.upgrade_url, upgrade_offer: s.upgrade_offer };
  print(flags, data, `${s.upgrade_offer ? `The paid plan is ${s.upgrade_offer}. ` : ''}Open this to upgrade:\n${s.upgrade_url}`);
  if (!flags.json && process.stdout.isTTY && !flags['no-open']) openBrowser(s.upgrade_url);
}

function key() {
  const value = apiKey();
  if (!value) throw new api.ApiError('key_not_verified', 'No key is saved here.', 'Run: homingpigeon verify +15551234567');
  console.log(value);
}

function hook(positional, flags) {
  const { install, uninstall } = require('./hooks/install');
  const [action, agent] = positional;
  if (!['install', 'uninstall'].includes(action) || !agent) {
    throw new api.ApiError('invalid_command', 'Usage: homingpigeon hook install|uninstall <agent>', 'Agents: claude-code, codex, cursor.');
  }
  if (action === 'uninstall') {
    const done = uninstall(agent);
    return console.log(`Removed Homing Pigeon hooks from ${done.file}.`);
  }
  if (!apiKey()) {
    throw new api.ApiError('key_not_verified', 'Verify your phone before installing hooks.', 'Run: homingpigeon verify +15551234567');
  }
  if (flags.after !== undefined) {
    const minutes = Number(flags.after);
    if (!Number.isFinite(minutes) || minutes < 0) throw new api.ApiError('invalid_command', '--after must be a number of minutes.', 'Example: --after 10');
    writeConfig({ hookMinMinutes: minutes });
  }
  const done = install(agent);
  const minutes = readConfig().hookMinMinutes ?? 5;
  return console.log(`${done.label} hooks installed in ${done.file}.\nIt texts you when a turn that ran for ${minutes}+ minutes finishes or waits on you.\n${done.after}`);
}

async function main(argv) {
  const { positional, flags } = parse(argv);
  const [command, ...rest] = positional;
  if (flags.version) return console.log(version);
  if (flags.help || !command || command === 'help') return console.log(HELP);
  switch (command) {
    case 'verify': return verify(rest, flags);
    case 'send': return send(rest, flags);
    case 'status': return status(flags);
    case 'schedule': return schedule(rest, flags);
    case 'watch': return watch(rest, flags);
    case 'scheduled': return scheduled(flags);
    case 'cancel': return cancelCommand(rest, flags);
    case 'upgrade': return upgrade(flags);
    case 'key': return key();
    case 'hook': return hook(rest, flags);
    case 'mcp': return require('./mcp').serve();
    default:
      throw new api.ApiError('invalid_command', `Unknown command "${command}".`, 'Run: homingpigeon --help');
  }
}

function fail(err, argv) {
  const known = err instanceof api.ApiError;
  if (argv.includes('--json') && known) {
    console.error(JSON.stringify({ error: { code: err.code, message: err.message, next_step: err.nextStep } }, null, 2));
  } else {
    console.error(err.message);
    if (known && err.nextStep) console.error(err.nextStep);
  }
  process.exitCode = 1;
}

module.exports = { main, fail };
