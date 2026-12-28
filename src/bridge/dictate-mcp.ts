// Dictate's MCP server for coding agents: MCP over stdio on one side, the running app's local channel on the other.
// Copied out of the app bundle into the data folder and run with Dictate's own executable as Node, so agent configs
// keep working across updates. Without the app it still lists its tools; calls then say Dictate isn't running.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { NOT_RUNNING, SERVER_INSTRUCTIONS } from '../core/agenttools';
import { type AppToBridge, CHANNEL_FILE, type ChannelInfo, type ClientInfo, frame, type LongLine, lineReader, MAX_LINE, MAX_LINE_SIZE, megabytes, paneIdsFrom } from '../core/agentwire';
import { isListed, listedTools } from '../core/tools';

declare const DICTATE_VERSION: string;

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type Id = string | number;
interface Rpc {
  jsonrpc: '2.0';
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
}

const send = (m: unknown): void => {
  process.stdout.write(frame(m));
};
const reply = (id: Id, result: unknown) => send({ jsonrpc: '2.0', id, result });
const fail = (id: Id, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });
const toolText = (id: Id, value: unknown, isError = false) =>
  reply(id, {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    ...(value && typeof value === 'object' && !isError ? { structuredContent: value } : {}),
    ...(isError ? { isError: true } : {}),
  });

let client: ClientInfo = { name: 'unknown' };

// ---------- the app's channel ----------

interface Link {
  socket: net.Socket;
  ready: Promise<void>;
  calls: Map<number, (m: AppToBridge) => void>;
}
let link: Link | null = null;
let nextCall = 1;
const inFlight = new Map<Id, () => void>();

function channelInfo(): ChannelInfo | null {
  const file = process.env.DICTATE_AGENT_CHANNEL || path.join(__dirname, CHANNEL_FILE);
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8')) as ChannelInfo;
    return c?.version === 1 && typeof c.path === 'string' && typeof c.token === 'string' ? c : null;
  } catch {
    return null;
  }
}

function connect(): Link | null {
  if (link && !link.socket.destroyed) return link;
  const info = channelInfo();
  if (!info) return null;
  const socket = net.connect(info.path);
  const calls = new Map<number, (m: AppToBridge) => void>();
  let hello!: { resolve: () => void; reject: (e: Error) => void };
  const ready = new Promise<void>((resolve, reject) => {
    hello = { resolve, reject };
  });
  ready.catch(() => undefined);
  socket.on(
    'data',
    lineReader((m) => {
      const msg = m as AppToBridge;
      if (msg.t === 'hello') {
        if (msg.ok) hello.resolve();
        else hello.reject(new Error(msg.error));
      } else if (msg.t === 'result') calls.get(msg.id)?.(msg);
    }),
  );
  const gone = () => {
    hello.reject(new Error(NOT_RUNNING));
    for (const cb of calls.values()) cb({ t: 'result', id: 0, error: 'Dictate quit before answering.' });
    calls.clear();
    if (link?.socket === socket) link = null;
  };
  socket.on('error', gone);
  socket.on('close', gone);
  socket.write(frame({ t: 'hello', token: info.token, client, pane: paneIdsFrom(process.env), cwd: process.cwd(), pid: process.pid }));
  link = { socket, ready, calls };
  return link;
}

async function callApp(rpcId: Id, tool: string, args: unknown): Promise<AppToBridge> {
  const l = connect();
  if (!l) return { t: 'result', id: 0, error: NOT_RUNNING };
  const id = nextCall++;
  const call = frame({ t: 'call', id, tool, args: args ?? {} });
  if (call.length - 1 > MAX_LINE) return { t: 'result', id, error: tooBig('This call', call.length) };
  return new Promise((resolve) => {
    const finish = (m: AppToBridge) => {
      l.calls.delete(id);
      inFlight.delete(rpcId);
      resolve(m);
    };
    const cancel = () => finish({ t: 'result', id, result: { answered: false, reason: 'cancelled' } });
    inFlight.set(rpcId, cancel);
    l.ready.then(() => {
      if (inFlight.get(rpcId) !== cancel) return;
      if (l.socket.destroyed) return finish({ t: 'result', id, error: NOT_RUNNING });
      inFlight.set(rpcId, () => l.socket.write(frame({ t: 'cancel', id })));
      l.calls.set(id, finish);
      l.socket.write(call);
    }, (err: Error) => {
      if (inFlight.get(rpcId) === cancel) finish({ t: 'result', id, error: err.message });
    });
  });
}

// ---------- MCP ----------

const tooBig = (what: string, chars: number) => `${what} is ${megabytes(chars)}; Dictate takes at most ${MAX_LINE_SIZE} per call. Send less, or split it into several calls.`;

// A request's id, from the ends of a line too long to read: in its start when it comes before the params, as most
// clients write it, or last, as the MCP SDK writes it.
const ID = String.raw`"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")`;
const TAIL_ID = new RegExp(String.raw`[,{]\s*${ID}\s*\}$`);
const VALUE_ID = /^\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")/;

/** The top-level "id" in the start of a JSON object, skipping strings and anything nested (an "id" in the params). */
function headId(head: string): RegExpExecArray | null {
  let depth = 0;
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (c === '"') {
      const end = /^"(?:[^"\\]|\\.)*"/.exec(head.slice(i));
      if (!end) return null;
      i += end[0].length - 1;
      if (depth === 1 && end[0] === '"id"') {
        const v = VALUE_ID.exec(head.slice(i + 1));
        if (v) return v;
      }
    } else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return null;
}

/** Answers a request too long to read, so the agent hears why instead of waiting out its timeout. */
function refuseLong(line: LongLine): void {
  const found = headId(line.head) ?? TAIL_ID.exec(line.tail);
  if (!found) {
    process.stderr.write(`dictate: dropped a ${megabytes(line.length)} message with no id to answer\n`);
    return;
  }
  fail(JSON.parse(found[1]) as Id, -32600, tooBig('This request', line.length));
}

async function handle(m: Rpc): Promise<void> {
  const { id, method } = m;
  if (method === 'notifications/cancelled') {
    inFlight.get(m.params?.requestId as Id)?.();
    return;
  }
  if (id === undefined || id === null) return;
  switch (method) {
    case 'initialize': {
      const p = m.params ?? {};
      const info = (p.clientInfo ?? {}) as Partial<ClientInfo>;
      client = {
        name: typeof info.name === 'string' ? info.name.slice(0, 80) : 'unknown',
        ...(typeof info.title === 'string' ? { title: info.title.slice(0, 80) } : {}),
        ...(typeof info.version === 'string' ? { version: info.version.slice(0, 40) } : {}),
      };
      const asked = String(p.protocolVersion ?? '');
      return reply(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dictate', title: 'Dictate', version: typeof DICTATE_VERSION === 'string' ? DICTATE_VERSION : '0.0.0' },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: listedTools() });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      if (!isListed(name)) return fail(id, -32602, `Unknown tool: ${name}`);
      const r = await callApp(id, name, m.params?.arguments);
      if ('error' in r) return toolText(id, r.error, true);
      return toolText(id, 'result' in r ? r.result : null);
    }
    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

process.stdin.on(
  'data',
  lineReader((m) => {
    const msg = m as Rpc;
    if (msg && msg.jsonrpc === '2.0') void handle(msg).catch((e) => msg.id !== undefined && fail(msg.id, -32603, (e as Error).message));
  }, MAX_LINE, refuseLong),
);
process.stdin.on('end', () => process.exit(0));
