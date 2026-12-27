/**
 * Shared stateless MCP server plumbing (streamable HTTP, JSON-RPC 2.0).
 * Same contract proven on whatbreaks.uk and lowriskquotes.com: single POST
 * per message answered with application/json; notifications get 202; no
 * sessions, no SSE. Build a handler with makeMcpHandler().
 *
 * Tool objects may carry, beyond the MCP shape: run(args), freshness, cite,
 * openWorld, frontDoor (see _registry.js) and delegate(args) → { tool, args } — used by the front
 * door's `call` to run any registry tool while the envelope describes the
 * inner tool.
 */
const { CORS, ATTRIBUTION } = require('./_lib');
const { trackEvent, trackFacts } = require('./_track');
const { withEnvelope } = require('./_envelope');
const T = require('./_telemetry');

// JSON-RPC methods written to telemetry by name; anything else is recorded as '(other)'.
const KNOWN_METHODS = new Set(['initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'prompts/list']);

const PROTOCOL_VERSION = '2025-06-18';

function makeMcpHandler({ serverName, instructions, tools }) {
  // Strip everything that is not part of the MCP tool shape (run/freshness/cite/
  // delegate/openWorld, plus the registry's server/serverUrl bookkeeping).
  const toolDefs = tools.map(({ run, freshness, cite, delegate, openWorld, frontDoor, server, serverUrl, ...def }) => def);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  async function handle(msg, req) {
    const id = msg.id ?? null;
    switch (msg.method) {
      case 'initialize': {
        // The one place a client names itself: HTTP User-Agents say "node" or "python" far more often than "Cursor".
        const info = (msg.params || {}).clientInfo || {};
        T.note(req, { client_app: T.clean(info.name, 40) || undefined, client_ver: T.clean(info.version, 20) || undefined });
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion:
              typeof (msg.params || {}).protocolVersion === 'string'
                ? msg.params.protocolVersion : PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: '1.1.0' },
            instructions,
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: toolDefs } };
      case 'tools/call': {
        const { name, arguments: args = {} } = msg.params || {};
        // A tool name we do not serve is a probe or a mistake: it is counted, never written down.
        const def = byName[name];
        T.note(req, def ? { tool: def.name, result: 'error' } : { tool: '(unknown)', result: 'invalid', probe: true });
        try {
          if (!def) throw new Error(`unknown tool: ${name}`);
          const target = def.delegate ? def.delegate(args) : { tool: def, args };
          if (target.tool !== def) {
            await trackEvent(`agent_mcp_call_${String(target.tool.name).slice(0, 23)}`, req);
            T.note(req, { tool: target.tool.name, via: def.name });
          }
          T.note(req, { dataset: target.tool.server, ...T.demandFlags(target.args) });
          const result = await target.tool.run(target.args);
          if (target.tool.name === 'get_fact') await trackFacts(req, 'mcp', 'get', result);
          else if (target.tool.name === 'resolve_fact') await trackFacts(req, 'mcp', 'resolve', result);
          // A 200 is not a success. ok: the tool ran and returned data; miss: it ran and has nothing for this
          // input; error: it answered with an error of its own (an upstream failure, a bad argument).
          const facts = (req.tel && req.tel.facts) || [];
          T.note(req, {
            result: facts.length ? (facts.some((f) => T.GOOD_FACT.has(f.fact_result)) ? 'ok' : 'miss')
              : result && result.covered === false ? 'miss' : result && result.error ? 'error' : 'ok',
          });
          return {
            jsonrpc: '2.0', id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(withEnvelope(target.tool, target.args, result), null, 1) }],
              isError: false,
            },
          };
        } catch (e) {
          // A tool that rejects its arguments throws too; tell that apart from a failure of ours.
          if (def && /missing|required|must be|invalid|unknown|expected|unsupported/i.test(e.message || '')) T.note(req, { result: 'invalid' });
          return {
            jsonrpc: '2.0', id,
            result: { content: [{ type: 'text', text: e.message || 'tool call failed' }], isError: true },
          };
        }
      }
      default:
        T.note(req, { result: 'invalid', rpc_code: -32601 });
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${msg.method}` } };
    }
  }

  return (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    if (req.method !== 'POST') {
      T.note(req, { result: 'invalid' });
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST, OPTIONS', ...CORS });
      return res.end(JSON.stringify({ info: `${serverName}: POST JSON-RPC 2.0 messages here.`, docs: ATTRIBUTION.docs }));
    }
    const respond = async (msg) => {
      const method = typeof (msg || {}).method === 'string' ? msg.method : '';
      T.note(req, {
        mcp_method: KNOWN_METHODS.has(method) ? method : method.startsWith('notifications/') ? 'notification' : '(other)',
        result: method === 'tools/call' ? 'error' : 'na',
      });
      if (msg.id === undefined && typeof msg.method === 'string' && msg.method.startsWith('notifications/')) {
        res.writeHead(202, CORS);
        return res.end();
      }
      if (msg.method === 'tools/call') {
        // Only a tool we serve gives its name to the event; anything else is one shared label.
        const called = String((msg.params || {}).name);
        await trackEvent(`agent_mcp_${byName[called] ? called.slice(0, 28) : 'unknown_tool'}`, req);
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...CORS });
      res.end(JSON.stringify(await handle(msg, req)));
    };
    const parseError = () => {
      T.note(req, { mcp_method: '(unparsed)', result: 'invalid', rpc_code: -32700 });
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', ...CORS });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
    };
    // Vercel pre-parses req.body; fall back to the stream for local harnesses.
    if (req.body !== undefined) {
      if (typeof req.body === 'object' && req.body !== null) return respond(req.body);
      try {
        return respond(JSON.parse(String(req.body)));
      } catch {
        return parseError();
      }
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        respond(JSON.parse(raw));
      } catch {
        parseError();
      }
    });
  };
}

module.exports = { makeMcpHandler, PROTOCOL_VERSION };
