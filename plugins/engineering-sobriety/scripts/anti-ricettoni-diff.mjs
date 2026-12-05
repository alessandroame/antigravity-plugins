#!/usr/bin/env node

// Standalone CLI Auditor for Anti-Ricettoni First-Principles Diff Inspection

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  analyzeGitDiffForAntiRicettoni,
  analyzeTranscriptRetryLoops,
  loadWorkspaceAntiRicettoniConfig
} from '../core/anti-ricettoni-engine.mjs';
import { collectWorkspaceGitDiff } from '../../engineering-workflow/scripts/diff-triage.mjs';

const safetyTimer = setTimeout(() => {
  console.error('[FATAL TIMEOUT] anti-ricettoni-diff.mjs exceeded 45s safety ceiling.');
  process.exit(1);
}, 45000);
safetyTimer.unref();

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(),
    transcript: '',
    stagedOnly: false,
    allowTestEdits: false,
    json: false,
    codeOnly: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) {
      opts.repo = resolve(argv[++i]);
    } else if (arg === '--transcript' && argv[i + 1]) {
      opts.transcript = resolve(argv[++i]);
    } else if (arg === '--staged') {
      opts.stagedOnly = true;
    } else if (arg === '--allow-test-edits') {
      opts.allowTestEdits = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--code-only') {
      opts.codeOnly = true;
    }
  }
  return opts;
}

function parseTranscriptJsonl(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  const raw = readFileSync(transcriptPath, 'utf-8');
  const steps = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') steps.push(parsed);
    } catch {
      // Skip malformed line
    }
  }
  return steps;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const config = loadWorkspaceAntiRicettoniConfig(opts.repo);
  const diffText = collectWorkspaceGitDiff(opts.repo, { stagedOnly: opts.stagedOnly });
  const report = analyzeGitDiffForAntiRicettoni(diffText, {
    repoRoot: opts.repo,
    config,
    allowTestEdits: opts.allowTestEdits
  });

  let behavioral = null;
  if (opts.transcript) {
    const steps = parseTranscriptJsonl(opts.transcript);
    behavioral = analyzeTranscriptRetryLoops(steps, {
      repoRoot: opts.repo,
      config,
      allowTestEdits: opts.allowTestEdits
    });
    if (behavioral.requiresBehavioralAudit) {
      report.requiresSubagentAudit = true;
      if (report.status === 'PASS') {
        report.status = 'AUDIT_REQUIRED';
      }
    }
  }

  const fullReport = behavioral ? { ...report, behavioral } : report;

  if (opts.json) {
    console.log(JSON.stringify(fullReport, null, 2));
  } else {
    console.log(`=== ANTI-RICETTONI STRUCTURAL DIFF AUDIT (${report.status}) ===`);
    console.log(`Repository              : ${opts.repo}`);
    console.log(`Algebraic Mutation Lines: ${report.algebraicMutationLines}`);
    console.log(`Heuristic Smells        : ${report.smellCount}`);
    console.log(`Subagent Audit Required : ${report.requiresSubagentAudit}`);
    if (behavioral) {
      console.log(`Behavioral Retry Cycles : ${behavioral.maxWindowCycles} (audit=${behavioral.requiresBehavioralAudit})`);
    }
    if (report.configErrors.length > 0) {
      console.log('\n[MANIFEST ERRORS]');
      for (const err of report.configErrors) console.log(` - ${err}`);
    }
    if (report.smells.length > 0) {
      console.log('\n[DETECTED HEURISTIC / CAUSAL SIGNALS]');
      for (const s of report.smells) {
        console.log(` - [${s.severity}] ${s.family} @ ${s.file}:${s.line} -> ${s.snippet}`);
      }
    }
    if (behavioral && behavioral.requiresBehavioralAudit) {
      console.log('\n=== CONVERGENCE TELEMETRY (COMMENT-STRIPPED) ===');
      console.log(behavioral.retryDigestJson);
    }
    if (opts.codeOnly && report.codeOnlyDiff) {
      console.log('\n=== CODE-ONLY DIFF (AUTHOR COMMENTS STRIPPED) ===');
      console.log(report.codeOnlyDiff);
    }
  }

  process.exit(report.status === 'BLOCK' ? 2 : 0);
}

const isDirectEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  main();
}
