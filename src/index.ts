#!/usr/bin/env node
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { CliDrive } from './cli-backend.js';
import { createServer } from './server.js';
import { Service } from './service.js';

function positiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

const stateDir = await mkdtemp(join(tmpdir(), 'pdmcp-state-'));
process.on('exit', () => rmSync(stateDir, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));

const drive = new CliDrive({
  binary: process.env.PROTON_DRIVE_BIN ?? 'proton-drive',
  stateDir,
  timeoutMs: positiveNumber('PROTONDRIVE_MCP_TIMEOUT_MS', 300_000),
});
const service = new Service(drive, positiveNumber('PROTONDRIVE_MCP_MAX_BYTES', 1024 * 1024));
await createServer(service).connect(new StdioServerTransport());
process.stdin.on('end', () => process.exit(0));
