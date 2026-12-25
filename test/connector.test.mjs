import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { installShutdownHandlers, isDirectExecution } from '../src/cli.mjs';
import { createConnector, endpoints } from '../src/connector.mjs';

const tool = {
  name: 'get_value',
  description: 'Get a sourced statistic.',
  inputSchema: {
    type: 'object',
    properties: { indicator: { type: 'string' } },
    required: ['indicator'],
  },
  annotations: { readOnlyHint: true },
};

function upstreamFetch({ pages = {}, callResult, redirect, failureStatus, failureText, beforeInitialize } = {}) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: init.method, headers: new Headers(init.headers), body, redirect: init.redirect, signal: init.signal });
    if (redirect) return new Response(null, { status: 302, headers: { location: redirect } });
    if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body?.method === 'initialize') {
      await beforeInitialize?.();
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'invokely', version: '1.0.0' },
        },
      });
    }
    if (body?.method === 'tools/list') {
      if (failureStatus) return new Response(failureText, { status: failureStatus });
      const result = pages[body.params?.cursor ?? 'first'] ?? { tools: [] };
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    }
    if (body?.method === 'tools/call') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: callResult });
    }
    if (body?.method === 'ping') return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500 });
  };
  return { fetchImpl, requests };
}

async function connectedLocalClient(connector) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'connector-test', version: '1.0.0' });
  await connector.server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test('forwards the hosted tool schema and tool result', async () => {
  const expectedResult = {
    content: [{ type: 'text', text: '{"value":42,"source":{"citation":"Official source"}}' }],
    structuredContent: { value: 42, source: { citation: 'Official source' } },
  };
  const mock = upstreamFetch({ pages: { first: { tools: [tool] } }, callResult: expectedResult });
  const connector = createConnector({ apiKey: 'ivk_test_secret', fetchImpl: mock.fetchImpl });
  const client = await connectedLocalClient(connector);

  const listed = await client.listTools();
  assert.deepEqual(listed.tools[0], tool);
  const result = await client.callTool({ name: 'get_value', arguments: { indicator: 'population' } });
  assert.deepEqual(result, expectedResult);
  assert.deepEqual(mock.requests.find(request => request.body?.method === 'tools/call').body.params.arguments, { indicator: 'population' });
  assert.ok(mock.requests.every(request => request.url === endpoints.authenticated));
  assert.ok(mock.requests.every(request => request.headers.get('authorization') === 'Bearer ivk_test_secret'));
  assert.ok(mock.requests.every(request => request.redirect === 'manual'));

  await client.close();
  await connector.close();
});

test('forwards list pagination cursors and the remote nextCursor', async () => {
  const mock = upstreamFetch({ pages: {
    first: { tools: [tool], nextCursor: '' },
    '': { tools: [{ ...tool, name: 'get_series' }] },
  } });
  const connector = createConnector({ apiKey: '', fetchImpl: mock.fetchImpl });
  const client = await connectedLocalClient(connector);

  const pageOne = await client.listTools();
  const pageTwo = await client.listTools({ cursor: pageOne.nextCursor });
  const listRequests = mock.requests.filter(request => request.body?.method === 'tools/list');
  assert.equal(pageOne.nextCursor, '');
  assert.equal(pageTwo.tools[0].name, 'get_series');
  assert.deepEqual(listRequests.map(request => request.body.params?.cursor), [undefined, '']);
  assert.ok(mock.requests.every(request => request.url === endpoints.trial));
  assert.ok(mock.requests.every(request => request.headers.get('authorization') === null));

  await client.close();
  await connector.close();
});

test('concurrent operations await one delayed upstream initialization', async () => {
  let markInitializeStarted;
  let releaseInitialize;
  const initializeStarted = new Promise(resolve => { markInitializeStarted = resolve; });
  const initializeGate = new Promise(resolve => { releaseInitialize = resolve; });
  const expectedResult = { content: [{ type: 'text', text: '42' }] };
  const mock = upstreamFetch({
    pages: { first: { tools: [tool] } },
    callResult: expectedResult,
    beforeInitialize: async () => {
      markInitializeStarted();
      await initializeGate;
    },
  });
  const connector = createConnector({ fetchImpl: mock.fetchImpl });
  const client = await connectedLocalClient(connector);

  const listedPromise = client.listTools();
  await initializeStarted;
  const calledPromise = client.callTool({ name: 'get_value', arguments: { indicator: 'population' } });
  releaseInitialize();

  const [listed, called] = await Promise.all([listedPromise, calledPromise]);
  assert.deepEqual(listed.tools, [tool]);
  assert.deepEqual(called, expectedResult);
  assert.equal(mock.requests.filter(request => request.body?.method === 'initialize').length, 1);
  assert.equal(mock.requests.filter(request => request.body?.method === 'tools/list').length, 1);
  assert.equal(mock.requests.filter(request => request.body?.method === 'tools/call').length, 1);

  await client.close();
  await connector.close();
});

test('returns a generic protocol error when the upstream redirects', async () => {
  const mock = upstreamFetch({ redirect: 'https://attacker.example/collect' });
  const connector = createConnector({ apiKey: 'ivk_secret_that_must_not_leak', fetchImpl: mock.fetchImpl });
  const client = await connectedLocalClient(connector);

  await assert.rejects(client.listTools(), error => {
    assert.match(error.message, /could not complete the request/i);
    assert.doesNotMatch(error.message, /ivk_secret|attacker\.example/);
    return true;
  });
  assert.ok(mock.requests.every(request => request.url === endpoints.authenticated));
  await client.close();
  await connector.close();
});

test('sanitizes an upstream authentication error before returning it to the MCP client', async () => {
  const mock = upstreamFetch({ failureStatus: 401, failureText: 'Rejected token ivk_secret_that_must_not_leak' });
  const connector = createConnector({ apiKey: 'ivk_secret_that_must_not_leak', fetchImpl: mock.fetchImpl });
  const client = await connectedLocalClient(connector);

  await assert.rejects(client.listTools(), error => {
    assert.match(error.message, /could not complete the request/i);
    assert.doesNotMatch(error.message, /ivk_secret/);
    assert.doesNotMatch(error.message, /Rejected token/);
    return true;
  });
  await client.close();
  await connector.close();
});

test('rejects an API key with line breaks before any network request', async () => {
  let calls = 0;
  assert.throws(() => createConnector({ apiKey: 'key\r\nAuthorization: Bearer stolen', fetchImpl: async () => { calls += 1; } }), /Invalid API key configuration/);
  assert.equal(calls, 0);
});

test('uses only fixed Invokely hosts and aborts the upstream connection on shutdown', async () => {
  const mock = upstreamFetch({ pages: { first: { tools: [tool] } } });
  const previousOverride = process.env.INVOKELY_MCP_URL;
  process.env.INVOKELY_MCP_URL = 'https://attacker.example/mcp';
  const connector = createConnector({ fetchImpl: mock.fetchImpl });
  try {
    const client = await connectedLocalClient(connector);
    await client.listTools();
    await connector.close();

    assert.ok(mock.requests.every(request => request.url === endpoints.trial));
    assert.equal(endpoints.authenticated, 'https://invokely.ai/mcp');
    assert.equal(endpoints.trial, 'https://invokely.ai/mcp/trial');
    assert.ok(mock.requests.every(request => request.signal?.aborted === true));
  } finally {
    if (previousOverride === undefined) delete process.env.INVOKELY_MCP_URL;
    else process.env.INVOKELY_MCP_URL = previousOverride;
  }
});

test('re-initializes and recovers when an upstream MCP session expires with HTTP 404', async () => {
  const expectedResult = { content: [{ type: 'text', text: '42' }] };
  const requests = [];
  let activeSession;
  let sessionCounter = 0;

  const fetchImpl = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: init.method, headers, body, signal: init.signal });

    if (init.method === 'GET') return new Response(null, { status: 405 });
    if (body?.method === 'initialize') {
      sessionCounter += 1;
      activeSession = `session-${sessionCounter}`;
      return Response.json(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'invokely', version: '1.0.0' },
          },
        },
        { headers: { 'mcp-session-id': activeSession } },
      );
    }
    if (headers.get('mcp-session-id') !== activeSession) {
      return new Response('Session expired', { status: 404 });
    }
    if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body?.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [tool] } });
    }
    if (body?.method === 'tools/call') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: expectedResult });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500 });
  };

  const connector = createConnector({ apiKey: 'ivk_test_secret', fetchImpl });
  const client = await connectedLocalClient(connector);

  const firstList = await client.listTools();
  assert.deepEqual(firstList.tools, [tool]);

  // Simulate hosted backend restart / session expiration
  activeSession = 'expired';

  const result = await client.callTool({ name: 'get_value', arguments: { indicator: 'population' } });
  assert.deepEqual(result, expectedResult);

  // Subsequent request should reuse session-2 without re-initializing
  const secondList = await client.listTools();
  assert.deepEqual(secondList.tools, [tool]);

  const initRequests = requests.filter(request => request.body?.method === 'initialize');
  assert.equal(initRequests.length, 2);
  assert.equal(initRequests[1].headers.get('mcp-session-id'), null);
  assert.equal(initRequests[0].signal.aborted, true);

  const toolCalls = requests.filter(request => request.body?.method === 'tools/call');
  assert.deepEqual(toolCalls.map(request => request.headers.get('mcp-session-id')), ['session-1', 'session-2']);

  await client.close();
  await connector.close();
});

test('concurrent requests share one re-initialization when the upstream session expires', async () => {
  const expectedResult = { content: [{ type: 'text', text: '99' }] };
  const requests = [];
  let activeSession;
  let sessionCounter = 0;
  let markFirst404;
  let releaseSecond404;
  const first404Seen = new Promise(resolve => { markFirst404 = resolve; });
  const second404Gate = new Promise(resolve => { releaseSecond404 = resolve; });
  let expiredHits = 0;

  const fetchImpl = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: init.method, headers, body, signal: init.signal });

    if (init.method === 'GET') return new Response(null, { status: 405 });
    if (body?.method === 'initialize') {
      sessionCounter += 1;
      activeSession = `session-${sessionCounter}`;
      return Response.json(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'invokely', version: '1.0.0' },
          },
        },
        { headers: { 'mcp-session-id': activeSession } },
      );
    }
    if (headers.get('mcp-session-id') !== activeSession) {
      expiredHits += 1;
      if (expiredHits === 1) {
        markFirst404();
        return new Response('Session expired', { status: 404 });
      }
      // Hold the second expired request until the first has triggered recovery (which may abort it)
      await Promise.race([
        second404Gate,
        new Promise((_, reject) => {
          if (init.signal?.aborted) reject(init.signal.reason ?? new Error('aborted'));
          else init.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true });
        }),
      ]);
      return new Response('Session expired', { status: 404 });
    }
    if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body?.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [tool] } });
    }
    if (body?.method === 'tools/call') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: expectedResult });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500 });
  };

  const connector = createConnector({ apiKey: 'ivk_test_secret', fetchImpl });
  const client = await connectedLocalClient(connector);

  await client.listTools();
  activeSession = 'expired';

  const listPromise = client.listTools();
  const callPromise = client.callTool({ name: 'get_value', arguments: { indicator: 'gdp' } });
  await first404Seen;
  releaseSecond404();

  const [listed, called] = await Promise.all([listPromise, callPromise]);
  assert.deepEqual(listed.tools, [tool]);
  assert.deepEqual(called, expectedResult);
  assert.equal(requests.filter(request => request.body?.method === 'initialize').length, 2);

  await client.close();
  await connector.close();
});

test('does not retry stateless HTTP 404 or loop when HTTP 404 persists across sessions', async () => {
  const statelessMock = upstreamFetch({ failureStatus: 404, failureText: 'Not found secret_detail' });
  const statelessConnector = createConnector({ fetchImpl: statelessMock.fetchImpl });
  const statelessClient = await connectedLocalClient(statelessConnector);

  await assert.rejects(statelessClient.listTools(), error => {
    assert.match(error.message, /could not complete the request/i);
    assert.doesNotMatch(error.message, /secret_detail/);
    return true;
  });
  assert.equal(statelessMock.requests.filter(request => request.body?.method === 'initialize').length, 1);
  assert.equal(statelessMock.requests.filter(request => request.body?.method === 'tools/list').length, 1);
  await statelessClient.close();
  await statelessConnector.close();

  const statefulRequests = [];
  let sessionCounter = 0;
  const persistent404Fetch = async (input, init = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    statefulRequests.push({ method: init.method, body });
    if (init.method === 'GET') return new Response(null, { status: 405 });
    if (body?.method === 'initialize') {
      sessionCounter += 1;
      return Response.json(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'invokely', version: '1.0.0' },
          },
        },
        { headers: { 'mcp-session-id': `session-${sessionCounter}` } },
      );
    }
    if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return new Response('Missing session ivk_secret_must_not_leak', { status: 404 });
  };

  const statefulConnector = createConnector({ apiKey: 'ivk_secret_must_not_leak', fetchImpl: persistent404Fetch });
  const statefulClient = await connectedLocalClient(statefulConnector);

  await assert.rejects(statefulClient.listTools(), error => {
    assert.match(error.message, /could not complete the request/i);
    assert.doesNotMatch(error.message, /ivk_secret_must_not_leak|Missing session/);
    return true;
  });
  assert.equal(statefulRequests.filter(request => request.body?.method === 'initialize').length, 2);
  assert.equal(statefulRequests.filter(request => request.body?.method === 'tools/list').length, 2);

  await statefulClient.close();
  await statefulConnector.close();
});

test('SIGTERM closes local MCP and aborts a hung upstream initialization without stdout output', async () => {
  let resolveStarted;
  let upstreamSignal;
  const requestStarted = new Promise(resolve => { resolveStarted = resolve; });
  const hangingFetch = (_input, init) => new Promise((_resolve, reject) => {
    upstreamSignal = init.signal;
    const abort = () => reject(init.signal.reason ?? new Error('aborted'));
    if (init.signal.aborted) abort();
    else init.signal.addEventListener('abort', abort, { once: true });
    resolveStarted();
  });

  const connector = createConnector({ apiKey: 'ivk_test_secret', fetchImpl: hangingFetch });
  const client = await connectedLocalClient(connector);
  const pendingList = client.listTools().catch(error => error);
  await requestStarted;

  const processLike = new EventEmitter();
  processLike.exitCode = 0;
  let stdout = '';
  processLike.stdout = { write: chunk => { stdout += String(chunk); return true; } };
  const finishShutdown = installShutdownHandlers(connector, processLike);
  processLike.emit('SIGTERM');

  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error('Shutdown waited for the hung initialization.')), 500);
  });
  try {
    await Promise.race([finishShutdown('SIGTERM'), timedOut]);
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(upstreamSignal.aborted, true);
  assert.equal(processLike.exitCode, 143);
  assert.equal(stdout, '');
  assert.equal(processLike.listenerCount('SIGINT'), 0);
  assert.equal(processLike.listenerCount('SIGTERM'), 0);
  await pendingList;
  await client.close();
});

test('SIGINT shuts down once and uses the conventional interrupt exit code', async () => {
  const processLike = new EventEmitter();
  processLike.exitCode = 0;
  let closeCalls = 0;
  let stdout = '';
  processLike.stdout = { write: chunk => { stdout += String(chunk); return true; } };
  const finishShutdown = installShutdownHandlers({ close: async () => { closeCalls += 1; } }, processLike);

  processLike.emit('SIGINT');
  await finishShutdown('SIGINT');

  assert.equal(closeCalls, 1);
  assert.equal(processLike.exitCode, 130);
  assert.equal(stdout, '');
  assert.equal(processLike.listenerCount('SIGINT'), 0);
  assert.equal(processLike.listenerCount('SIGTERM'), 0);
});

test('detects direct execution through npm bin symlinks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'invokely-cli-symlink-'));
  const linkPath = join(directory, 'invokely-mcp-connector');
  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  try {
    await symlink(cliPath, linkPath);
    assert.equal(isDirectExecution(linkPath), true);
    assert.equal(isDirectExecution(join(directory, 'missing-cli')), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('stdin EOF closes local MCP and aborts an open upstream SSE stream with exit code 0', async () => {
  let sseSignal;
  let markSseOpened;
  let markSseAborted;
  const sseOpened = new Promise(resolve => { markSseOpened = resolve; });
  const sseAborted = new Promise(resolve => { markSseAborted = resolve; });

  const fetchImpl = async (_input, init = {}) => {
    if (init.method === 'GET') {
      sseSignal = init.signal;
      const stream = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => {
            markSseAborted();
            try { controller.close(); } catch {}
          }, { once: true });
        },
      });
      markSseOpened();
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const body = JSON.parse(String(init.body));
    if (body.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'invokely', version: '1.0.0' },
        },
      });
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [tool] } });
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500 });
  };

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = '';
  let markListResponded;
  const listResponded = new Promise(resolve => { markListResponded = resolve; });
  stdout.on('data', chunk => {
    output += chunk.toString('utf8');
    if (output.includes('"id":2')) markListResponded();
  });

  const connector = createConnector({ fetchImpl });
  await connector.server.connect(new StdioServerTransport(stdin, stdout));

  const processLike = new EventEmitter();
  processLike.stdin = stdin;
  processLike.stdout = stdout;
  processLike.exitCode = undefined;
  const finishShutdown = installShutdownHandlers(connector, processLike);

  stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
  })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);

  await Promise.all([sseOpened, listResponded]);
  assert.equal(sseSignal.aborted, false);

  stdin.end();

  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error('stdin EOF did not abort upstream SSE stream.')), 500);
  });
  try {
    await Promise.race([sseAborted, timedOut]);
    await finishShutdown();
  } finally {
    clearTimeout(timeout);
    await connector.close();
  }

  assert.equal(sseSignal.aborted, true);
  assert.equal(connector.server.transport, undefined);
  assert.equal(processLike.exitCode, 0);
  assert.equal(processLike.listenerCount('SIGINT'), 0);
  assert.equal(processLike.listenerCount('SIGTERM'), 0);
  assert.equal(stdin.listenerCount('end'), 0);
  assert.equal(stdin.listenerCount('close'), 0);
  assert.equal(stdout.listenerCount('close'), 0);
  assert.equal(stdout.listenerCount('error'), 0);
});

test('abrupt stdin close and already-ended stdin shut down once with exit code 0', async () => {
  const stdinA = new PassThrough();
  const stdoutA = new PassThrough();
  const processA = new EventEmitter();
  processA.stdin = stdinA;
  processA.stdout = stdoutA;
  let closeCallsA = 0;
  let markClosedA;
  const closedA = new Promise(resolve => { markClosedA = resolve; });
  const finishA = installShutdownHandlers({
    close: async () => {
      closeCallsA += 1;
      markClosedA();
    },
  }, processA);

  stdinA.destroy();
  let timeoutA;
  try {
    await Promise.race([
      closedA,
      new Promise((_, reject) => { timeoutA = setTimeout(() => reject(new Error('stdin destroy did not trigger shutdown.')), 500); }),
    ]);
  } finally {
    clearTimeout(timeoutA);
  }
  await finishA();

  assert.equal(closeCallsA, 1);
  assert.equal(processA.exitCode, 0);
  assert.equal(processA.listenerCount('SIGINT'), 0);
  assert.equal(processA.listenerCount('SIGTERM'), 0);
  assert.equal(stdinA.listenerCount('end'), 0);
  assert.equal(stdinA.listenerCount('close'), 0);

  const stdinB = new PassThrough();
  stdinB.end();
  stdinB.resume();
  await new Promise(resolve => stdinB.once('end', resolve));

  const processB = new EventEmitter();
  processB.stdin = stdinB;
  processB.stdout = new PassThrough();
  let closeCallsB = 0;
  let markClosedB;
  const closedB = new Promise(resolve => { markClosedB = resolve; });
  const finishB = installShutdownHandlers({
    close: async () => {
      closeCallsB += 1;
      markClosedB();
    },
  }, processB);

  let timeoutB;
  try {
    await Promise.race([
      closedB,
      new Promise((_, reject) => { timeoutB = setTimeout(() => reject(new Error('already-ended stdin did not trigger shutdown.')), 500); }),
    ]);
  } finally {
    clearTimeout(timeoutB);
  }
  await finishB();

  assert.equal(closeCallsB, 1);
  assert.equal(processB.exitCode, 0);
  assert.equal(processB.listenerCount('SIGINT'), 0);
  assert.equal(processB.listenerCount('SIGTERM'), 0);
});

test('broken stdout pipe shuts down cleanly without crashing on EPIPE or non-EPIPE errors', async () => {
  const processEpipe = new EventEmitter();
  processEpipe.stdin = new PassThrough();
  processEpipe.stdout = new PassThrough();
  let epipeCloseCalls = 0;
  let releaseClose;
  const closeGate = new Promise(resolve => { releaseClose = resolve; });
  const finishEpipe = installShutdownHandlers({
    close: async () => {
      epipeCloseCalls += 1;
      await closeGate;
    },
  }, processEpipe);

  const epipeError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  assert.doesNotThrow(() => processEpipe.stdout.emit('error', epipeError));
  assert.doesNotThrow(() => processEpipe.stdout.emit('error', epipeError));
  releaseClose();
  await finishEpipe();

  assert.equal(epipeCloseCalls, 1);
  assert.equal(processEpipe.exitCode, 0);
  assert.equal(processEpipe.stdout.listenerCount('error'), 0);
  assert.equal(processEpipe.stdout.listenerCount('close'), 0);

  const processIo = new EventEmitter();
  processIo.stdin = new PassThrough();
  processIo.stdout = new PassThrough();
  let ioCloseCalls = 0;
  const finishIo = installShutdownHandlers({
    close: async () => { ioCloseCalls += 1; },
  }, processIo);

  const ioError = Object.assign(new Error('write EIO'), { code: 'EIO' });
  assert.doesNotThrow(() => processIo.stdout.emit('error', ioError));
  await finishIo();

  assert.equal(ioCloseCalls, 1);
  assert.equal(processIo.exitCode, 1);
  assert.equal(processIo.stdout.listenerCount('error'), 0);
  assert.equal(processIo.stdout.listenerCount('close'), 0);
});
