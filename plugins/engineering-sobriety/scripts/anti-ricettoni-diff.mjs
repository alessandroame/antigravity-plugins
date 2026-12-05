#!/usr/bin/env node

// Standalone CLI Auditor for Anti-Ricettoni First-Principles Diff Inspection

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  analyzeGitDiffForAntiRicettoni,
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
    stagedOnly: false,
    allowTestEdits: false,
    json: false,
    codeOnly: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) {
      opts.repo = resolve(argv[++i]);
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

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const config = loadWorkspaceAntiRicettoniConfig(opts.repo);
  const diffText = collectWorkspaceGitDiff(opts.repo, { stagedOnly: opts.stagedOnly });
  const report = analyzeGitDiffForAntiRicettoni(diffText, {
    repoRoot: opts.repo,
    config,
    allowTestEdits: opts.allowTestEdits
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== ANTI-RICETTONI STRUCTURAL DIFF AUDIT (${report.status}) ===`);
    console.log(`Repository              : ${opts.repo}`);
    console.log(`Algebraic Mutation Lines: ${report.algebraicMutationLines}`);
    console.log(`Heuristic Smells        : ${report.smellCount}`);
    console.log(`Subagent Audit Required : ${report.requiresSubagentAudit}`);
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
