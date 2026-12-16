import { clientCapabilitiesOf, createModernSampling, rpcError } from './protocol.mjs';

async function loadSdk() {
  try {
    const [server, stdio] = await Promise.all([
      import('@modelcontextprotocol/server'),
      import('@modelcontextprotocol/server/stdio'),
    ]);
    return { ...server, ...stdio };
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('Modern stdio requires @modelcontextprotocol/server@2.5.0. Install the optional dependency or start the default legacy entry.', { cause: error });
    }
    throw error;
  }
}

export async function startModernStdio(app, {
  input = process.stdin, output = process.stdout, load = loadSdk,
  reportError = error => process.stderr.write(`MCP stdio: ${error.message}\n`),
} = {}) {
  const { Server, ProtocolError, StdioServerTransport, serveStdio, inputRequired } = await load();
  const wire = new StdioServerTransport(input, output, { maxBufferSize: 16 * 1024 * 1024 });
  const inFlight = new Map();
  const sampling = createModernSampling({ inputRequired, verifyRequestState: app.verifyRequestState });
  // Reject a duplicate before the SDK can assign a second AbortController to
  // the same typed ID. Framing, negotiation and subscriptions stay in the SDK.
  const transport = {
    start() {
      wire.onmessage = message => {
        if ('method' in message && 'id' in message) {
          if (inFlight.has(message.id) || sampling.reserves(message.id, message.params?.requestState)) {
            void wire.send(rpcError(message.id, -32600, 'Duplicate in-flight request id')).catch(reportError);
            return;
          }
          inFlight.set(message.id, message.method);
        }
        if (message.method === 'notifications/cancelled' && inFlight.get(message.params?.requestId) === 'subscriptions/listen') {
          inFlight.delete(message.params.requestId);
        }
        if (message.method === 'notifications/cancelled') {
          sampling.cancel(message.params?.requestId);
        }
        transport.onmessage?.(message);
      };
      wire.onerror = error => transport.onerror?.(error);
      wire.onclose = () => { sampling.close(); inFlight.clear(); transport.onclose?.(); };
      return wire.start();
    },
    send(message) {
      if (!('method' in message)) inFlight.delete(message.id);
      return wire.send(message);
    },
    close() { sampling.close(); return wire.close(); },
  };

  return serveStdio(() => {
    const server = new Server(app.serverInfo, {
      capabilities: { tools: { listChanged: true }, resources: {}, ...(app.executor.listPrompts ? { prompts: {} } : {}) }, instructions: app.getInstructions(),
      requestState: { verify: sampling.verify },
    });
    const toolListChanged = () => void server.sendToolListChanged().catch(reportError);
    server.onclose = app.onCatalogChanged(toolListChanged);
    const handle = execute => async (request, { mcpReq }) => {
      try {
        return await sampling.run(request, mcpReq, (parent, sample) => {
          let context;
          context = app.createContext({
            requestId: parent.id, signal: parent.signal, meta: parent._meta,
            notify: notification => parent.notify(notification).catch(reportError),
            clientCapabilities: clientCapabilitiesOf(parent), onToolListChanged: toolListChanged,
            sampleMessage: sample && (input => sample(input, context)),
            approvalInput: {
              kind: 'multi-round', responses: parent.inputResponses, state: parent.requestState, require: inputRequired,
            },
          });
          return execute(context, request.params);
        });
      }
      catch (error) {
        if (error.rpcCode !== undefined) throw new ProtocolError(error.rpcCode, error.message);
        throw error;
      } finally {
        // SDK cancellation ends execution without sending a terminal frame.
        if (mcpReq.signal.aborted) inFlight.delete(mcpReq.id);
      }
    };
    server.setRequestHandler('tools/list', handle(context => ({ tools: app.executor.listTools(context) })));
    server.setRequestHandler('tools/call', handle((context, params) => app.executor.callTool(context, params.name, params.arguments ?? {})));
    server.setRequestHandler('resources/list', handle(context => app.executor.listResources(context)));
    server.setRequestHandler('resources/read', handle((context, params) => app.executor.readResource(context, params.uri)));
    if (app.executor.listPrompts) {
      server.setRequestHandler('prompts/list', handle(context => app.executor.listPrompts(context)));
      server.setRequestHandler('prompts/get', handle((context, params) => app.executor.getPrompt(context, params.name, params.arguments)));
    }
    return server;
  }, { legacy: 'reject', transport, onerror: reportError });
}
