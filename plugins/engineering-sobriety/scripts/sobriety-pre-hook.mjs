#!/usr/bin/env node

// Stateless PreInvocation Hook for First-Principles Pre-Edit Salience (engineering-sobriety)
// Emits 0 bytes on ordinary turns, follow-up tool steps, read-only questions, and subagents.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { shouldInjectPreEditFirstPrinciplesGate } from '../core/anti-ricettoni-engine.mjs';

const isDirectEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  const watchdog = setTimeout(() => {
    process.stdout.write('{}\n');
    process.exit(0);
  }, 4000);
  watchdog.unref();
}

function getBrainDir() {
  if (process.env.ANTIGRAVITY_BRAIN_DIR) {
    return resolve(process.env.ANTIGRAVITY_BRAIN_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

function isSubagentOrNonStartTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return false;
  try {
    const raw = readFileSync(transcriptPath, 'utf-8');
    const head = raw.slice(0, 8192);
    if (/\[Message\]\s+timestamp=[^\]]+sender=[0-9a-f-]{36}/i.test(head) && !head.includes('"USER_INPUT"')) {
      return true;
    }
    // Check whether the latest step in transcript is already an assistant tool step (mid-turn invocation)
    const lines = raw.trim().split(/\r?\n/);
    if (lines.length > 0) {
      const lastStep = JSON.parse(lines[lines.length - 1]);
      if (
        lastStep &&
        lastStep.type !== 'USER_INPUT' &&
        lastStep.source !== 'USER_EXPLICIT' &&
        lastStep.type !== 'CORTEX_STEP_TYPE_USER_INPUT'
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function runPreHook() {
  let rawInput = '';
  for await (const chunk of process.stdin) {
    rawInput += chunk;
  }

  let payload = {};
  try {
    if (rawInput.trim()) payload = JSON.parse(rawInput);
  } catch {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const invocationNum = typeof payload.invocationNum === 'number' ? payload.invocationNum : 0;
  if (invocationNum > 1) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const promptText = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  if (!shouldInjectPreEditFirstPrinciplesGate(promptText)) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const transcriptPath =
    payload.transcriptPath ||
    (payload.conversationId
      ? join(getBrainDir(), payload.conversationId, '.system_generated', 'logs', 'transcript.jsonl')
      : '');

  if (isSubagentOrNonStartTranscript(transcriptPath)) {
    process.stdout.write('{}\n');
    process.exit(0);
  }

  const directive =
    '[ANTI-RICETTONI PRE-EDIT] Task fisico/algoritmico rilevato: appena individuati i file e prima di modificare formule in moduli di calcolo, invoca in sola lettura il subagent `anti-ricettoni` (`ANTI_RICETTONI_MODE: PRE-EDIT`) indicando in max 12 righe causa radice, termine errato rimosso (Principio di Sottrazione) e unità di misura. Se dall\'ispezione emerge che serve solo config/UI/typo, procedi direttamente senza subagent.';

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: directive
          }
        }
      ]
    }) + '\n'
  );
  process.exit(0);
}

if (isDirectEntry) {
  runPreHook().catch(() => {
    process.stdout.write('{}\n');
    process.exit(0);
  });
}
