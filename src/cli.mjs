#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { realpathSync } from 'node:fs';
import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConnector } from './connector.mjs';

function exitCodeFor(signal) {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  return 0;
}

export function installShutdownHandlers(connector, processLike = process) {
  let shutdownPromise;
  const stdin = processLike.stdin;
  const stdout = processLike.stdout;
  const canWatchStdin = typeof stdin?.once === 'function' && typeof stdin?.off === 'function';
  const canWatchStdout = typeof stdout?.on === 'function' && typeof stdout?.once === 'function' && typeof stdout?.off === 'function';

  const onInterrupt = () => { void shutdown(130); };
  const onTerminate = () => { void shutdown(143); };
  const onStreamClose = () => { void shutdown(0); };
  const onStdoutError = error => { void shutdown(error?.code === 'EPIPE' ? 0 : 1); };

  const shutdown = exitCode => {
    if (shutdownPromise) return shutdownPromise;
    processLike.off('SIGINT', onInterrupt);
    processLike.off('SIGTERM', onTerminate);
    if (canWatchStdin) {
      stdin.off('end', onStreamClose);
      stdin.off('close', onStreamClose);
    }
    if (canWatchStdout) {
      stdout.off('close', onStreamClose);
    }
    shutdownPromise = Promise.resolve()
      .then(() => connector.close())
      .then(
        () => { processLike.exitCode = exitCode; },
        () => { processLike.exitCode = 1; },
      )
      .finally(() => {
        if (canWatchStdout) {
          stdout.off('error', onStdoutError);
        }
      });
    return shutdownPromise;
  };

  processLike.once('SIGINT', onInterrupt);
  processLike.once('SIGTERM', onTerminate);
  if (canWatchStdin) {
    stdin.once('end', onStreamClose);
    stdin.once('close', onStreamClose);
  }
  if (canWatchStdout) {
    stdout.once('close', onStreamClose);
    stdout.on('error', onStdoutError);
  }

  if (stdin?.readableEnded || stdin?.destroyed || stdout?.destroyed) {
    void shutdown(0);
  }

  return signal => shutdown(exitCodeFor(signal));
}

async function main() {
  let connector;
  try {
    connector = createConnector();
    await connector.server.connect(new StdioServerTransport());
    installShutdownHandlers(connector);
  } catch {
    process.stderr.write('Invokely MCP connector could not start. Check the Node version and API key configuration.\n');
    if (connector) await connector.close().catch(() => {});
    process.exitCode = 1;
  }
}

export function isDirectExecution(argvPath, moduleUrl = import.meta.url) {
  if (!argvPath) return false;
  try {
    return pathToFileURL(realpathSync(resolve(argvPath))).href === moduleUrl;
  } catch {
    return false;
  }
}

if (isDirectExecution(process.argv[1])) {
  await main();
}
