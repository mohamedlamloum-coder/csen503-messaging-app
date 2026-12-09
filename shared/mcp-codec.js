/**
 * MCP/1.0 — "Mini Chat Protocol"
 * ---------------------------------
 * Our CUSTOM application-layer protocol (Protocol #1). It is carried inside
 * WebSocket messages (one WebSocket message = exactly one MCP frame).
 *
 * This file is shared: the server imports it from Node.js and the browser
 * client loads the very same file from /shared/mcp-codec.js, so both sides
 * always agree on the format.
 *
 * Frame layout (text, UTF-8) — inspired by HTTP/1.1 and STOMP:
 *
 *   MCP/1.0 <VERB>\n          <- start line: version + verb
 *   <Header>: <value>\n       <- zero or more headers
 *   Length: <n>\n             <- ALWAYS present: body size in UTF-8 bytes
 *   \n                        <- blank line ends the header section
 *   <body>                    <- exactly <n> bytes (may contain newlines)
 *
 * Example:
 *   MCP/1.0 SEND
 *   Id: 3f2c...            (client-generated UUID, used for de-duplication)
 *   Conv: 4
 *   Ts: 1764000000000
 *   Length: 5
 *
 *   hello
 */

export const MCP_VERSION = 'MCP/1.0';

/** Every verb the protocol knows, with the headers each one MUST carry. */
export const VERBS = Object.freeze({
  // client -> server
  AUTH: ['Token'],                       // authenticate the socket with a session token
  SEND: ['Id', 'Conv'],                  // send a chat message (body = text)
  SYNC: ['Since'],                       // "give me every message with seq > Since"
  PING: ['Ts'],                          // keep-alive + round-trip-time measurement
  TYPING: ['Conv', 'State'],             // State: 1 = started typing, 0 = stopped (not stored)
  RECEIPT: ['Conv', 'Kind', 'Seq'],      // Kind: delivered | read — "I have everything in Conv up to Seq"
  // server -> client
  'AUTH-OK': ['User'],                   // authentication succeeded
  ACK: ['Id', 'Seq'],                    // message Id was stored with global sequence number Seq
  MSG: ['Seq', 'Id', 'Conv', 'From', 'Ts'], // a chat message delivered to this client
  'SYNC-END': ['Last', 'More'],          // end of a sync page (More: 1 => ask again)
  PONG: ['Ts'],                          // answer to PING, echoes the client's Ts
  EVENT: ['Type'],                       // side-channel events: presence | conversation | typing | receipt; body = JSON
  ERR: ['Code'],                         // error; body = human-readable reason
});

export class McpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const encoder = new TextEncoder();
const byteLength = (s) => encoder.encode(s).length;

/**
 * Build a frame string.
 * @param {string} verb   one of VERBS
 * @param {Record<string, string|number>} headers
 * @param {string} body
 */
export function encodeFrame(verb, headers = {}, body = '') {
  if (!(verb in VERBS)) throw new McpError('BAD_VERB', `Unknown verb ${verb}`);
  let head = `${MCP_VERSION} ${verb}\n`;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const v = String(value);
    // Headers are line-based, so a newline inside them would break framing.
    if (/[\r\n:]/.test(key) || /[\r\n]/.test(v)) {
      throw new McpError('BAD_HEADER', `Illegal characters in header ${key}`);
    }
    head += `${key}: ${v}\n`;
  }
  head += `Length: ${byteLength(body)}\n\n`;
  return head + body;
}

/**
 * Parse and VALIDATE a frame string. Throws McpError on any violation, so a
 * malformed frame can never reach the application logic.
 * @returns {{verb: string, headers: Record<string,string>, body: string}}
 */
export function decodeFrame(text) {
  if (typeof text !== 'string') throw new McpError('BAD_FRAME', 'Frame must be text');
  const end = text.indexOf('\n\n');
  if (end === -1) throw new McpError('BAD_FRAME', 'Missing blank line after headers');

  const lines = text.slice(0, end).split('\n');
  const start = lines[0].split(' ');
  if (start.length !== 2 || start[0] !== MCP_VERSION) {
    throw new McpError('BAD_VERSION', `Expected "${MCP_VERSION} <VERB>"`);
  }
  const verb = start[1];
  if (!(verb in VERBS)) throw new McpError('BAD_VERB', `Unknown verb ${verb}`);

  const headers = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(': ');
    if (i <= 0) throw new McpError('BAD_HEADER', `Malformed header line "${line}"`);
    headers[line.slice(0, i)] = line.slice(i + 2);
  }

  const body = text.slice(end + 2);
  const declared = Number(headers.Length);
  if (!Number.isInteger(declared) || declared !== byteLength(body)) {
    throw new McpError('BAD_LENGTH', `Length header ${headers.Length} does not match body`);
  }
  for (const required of VERBS[verb]) {
    if (!(required in headers)) {
      throw new McpError('MISSING_HEADER', `${verb} requires header ${required}`);
    }
  }
  return { verb, headers, body };
}
