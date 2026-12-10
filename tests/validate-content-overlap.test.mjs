import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateContentAndSense,
  extractTechnicalConcepts,
  inspectBuiltinEvolution,
  validatePlugin,
  MAX_AGGREGATE_INLINE_RULES_BYTES
} from '../scripts/validate.mjs';
import { buildCloudBootstrapContent } from '../scripts/sync-to-global.mjs';

describe('Content & Sense Overlap Engine (validate.mjs)', () => {
  it('allows explicit delegation to generative_ui when using <agent-embed>', () => {
    const md =
      'Esporre il widget con `<agent-embed src="file:///test.html"></agent-embed>` seguendo i vincoli della skill nativa `generative_ui`.';
    const errors = validateContentAndSense(md, 'rules/AGENTS.md', true);
    assert.equal(errors.length, 0);
  });

  it('flags P1 content error when <agent-embed> is prescribed without delegating to generative_ui', () => {
    const md = 'Incorpora il widget con `<agent-embed src="file:///test.html"></agent-embed>`.';
    const errors = validateContentAndSense(md, 'skills/my-skill/SKILL.md', false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /senza delegare o riferirsi alla skill Built-in 'generative_ui'/);
  });

  it('flags P1 content duplication (hypocritical delegation) when repeating >= 3 low-level generative_ui tokens', () => {
    const md =
      'Usa `<agent-embed>` seguendo `generative_ui` con `tailwindcss.min.js`, `--card`, `--foreground` e `bg-transparent`.';
    const errors = validateContentAndSense(md, 'rules/AGENTS.md', true);
    assert.ok(errors.some((e) => e.includes("duplicazione contenuto P1 con skill Built-in 'generative_ui'")));
  });

  it('flags P0 normative contradictions and deprecated slash commands in content', () => {
    const md = [
      '| Caso | `/learn` | Consiglia `/learn` |',
      '| Team | `/teamwork-preview` | Usa teamwork-preview |',
      '## 2. La Regola Aurea: Mai Cedere il Turno Senza Watchdog',
      'Imposta `<agent-embed>` con `height: 100vh`.'
    ].join('\n');
    const errors = validateContentAndSense(md, 'skills/test/SKILL.md', true);
    assert.equal(errors.length, 4);
  });

  it('detects post-update built-in content drift and maps coupled user plugins', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-builtin-test-'));
    try {
      const skillsDir = join(tmp, 'skills', 'generative_ui');
      mkdirSync(skillsDir, { recursive: true });
      writeFileSync(
        join(skillsDir, 'SKILL.md'),
        '# Generative UI\n## Constraints\nUse `<agent-embed>` and `tailwindcss.min.js`.\n',
        'utf-8'
      );
      const baselinePath = join(tmp, 'baseline.json');
      writeFileSync(
        baselinePath,
        JSON.stringify({
          checksum: 'old',
          fileCount: 1,
          files: {
            'generative_ui/SKILL.md': {
              sha256: '0000000000000000000000000000000000000000000000000000000000000000',
              bytes: 10,
              headings: ['# Generative UI'],
              concepts: ['<agent-embed>']
            }
          }
        }),
        'utf-8'
      );

      const fakePlugins = [
        {
          dirName: 'code-inspector',
          concepts: extractTechnicalConcepts('Usa `<agent-embed>` e `generative_ui`.')
        }
      ];

      const evo = inspectBuiltinEvolution(fakePlugins, baselinePath, tmp);
      assert.equal(evo.available, true);
      assert.equal(evo.driftWarnings.length, 1);
      assert.match(evo.driftWarnings[0], /Contenuto built-in modificato in 'generative_ui\/SKILL\.md'/);
      assert.match(evo.driftWarnings[0], /code-inspector/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves URI schemes (sidecar://, ui://) inside JSON strings in builtin-baseline.json without silent parse failure', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-jsonc-uri-test-'));
    try {
      const uiNavDir = join(tmp, 'skills', 'ui-plugin-navigation');
      const convDir = join(tmp, 'skills', 'conversations');
      mkdirSync(uiNavDir, { recursive: true });
      mkdirSync(convDir, { recursive: true });
      writeFileSync(
        join(uiNavDir, 'SKILL.md'),
        '# UI Plugin Navigation\nUse `sidecar.json` and `sidecar://`.\n',
        'utf-8'
      );
      writeFileSync(
        join(convDir, 'SKILL.md'),
        '# Conversations API\nCall `ConversationService` using `ANTIGRAVITY_LS_ADDRESS`.\n',
        'utf-8'
      );

      const baselinePath = join(tmp, 'builtin-baseline.json');
      const rawBaselineWithJsoncAndUris = [
        '{',
        '  // JSONC comment that must be stripped safely',
        '  "checksum": "builtin:old-v1",',
        '  "fileCount": 2,',
        '  "files": {',
        '    "ui-plugin-navigation/SKILL.md": {',
        '      "sha256": "0000000000000000000000000000000000000000000000000000000000000000",',
        '      "bytes": 42,',
        '      "headings": ["# UI Plugin Navigation"],',
        '      "concepts": ["sidecar.json", "sidecar://", "ui://"]',
        '    },',
        '    "removed-legacy/SKILL.md": {',
        '      "sha256": "1111111111111111111111111111111111111111111111111111111111111111",',
        '      "bytes": 20,',
        '      "headings": ["# Legacy"],',
        '      "concepts": []',
        '    }',
        '  }',
        '}'
      ].join('\n');
      writeFileSync(baselinePath, rawBaselineWithJsoncAndUris, 'utf-8');

      const fakePlugins = [
        {
          dirName: 'cognitive-persistence',
          concepts: extractTechnicalConcepts('Usa `ANTIGRAVITY_LS_ADDRESS` e `ConversationService`.')
        }
      ];

      const evo = inspectBuiltinEvolution(fakePlugins, baselinePath, tmp);
      assert.equal(evo.available, true);
      assert.ok(
        evo.driftWarnings.some((w) => w.includes("Nuovo file built-in rilevato: 'conversations/SKILL.md'") && w.includes('cognitive-persistence')),
        `Expected new file warning for conversations/SKILL.md, got: ${JSON.stringify(evo.driftWarnings)}`
      );
      assert.ok(
        evo.driftWarnings.some((w) => w.includes("Contenuto built-in modificato in 'ui-plugin-navigation/SKILL.md'")),
        `Expected modified warning for ui-plugin-navigation/SKILL.md, got: ${JSON.stringify(evo.driftWarnings)}`
      );
      assert.ok(
        evo.driftWarnings.some((w) => w.includes("File built-in rimosso: 'removed-legacy/SKILL.md'")),
        `Expected removed file warning for removed-legacy/SKILL.md, got: ${JSON.stringify(evo.driftWarnings)}`
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('surfaces an explicit warning when builtin-baseline.json is corrupted instead of failing silently', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-corrupt-baseline-'));
    try {
      const skillsDir = join(tmp, 'skills', 'plugin');
      mkdirSync(skillsDir, { recursive: true });
      writeFileSync(join(skillsDir, 'SKILL.md'), '# Plugins\n', 'utf-8');
      const baselinePath = join(tmp, 'broken-baseline.json');
      writeFileSync(baselinePath, '{ "checksum": "v1", "files": { broken json ', 'utf-8');

      const evo = inspectBuiltinEvolution([], baselinePath, tmp);
      assert.equal(evo.available, true);
      assert.equal(evo.driftWarnings.length, 1);
      assert.match(evo.driftWarnings[0], /illeggibile o corrotta/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('flags P0 subagent collision against built-in browser subagent and clears pendingBuiltinCollisionCheck on --update-builtin-baseline', async () => {
    const { execFileSync } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const http = await import('node:http');
    const tmp = mkdtempSync(join(tmpdir(), 'agy-browser-collision-'));
    try {
      const pluginDir = join(tmp, 'custom-browser-plugin');
      mkdirSync(join(pluginDir, 'agents'), { recursive: true });
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({ name: 'custom-browser-plugin', description: 'Test plugin', version: '1.0.0' }),
        'utf-8'
      );
      writeFileSync(
        join(pluginDir, 'agents', 'browser.md'),
        [
          '---',
          'name: browser',
          'description: Custom agent colliding with native browser subagent.',
          'tools:',
          '  - read_file',
          '---',
          '',
          '# Browser Agent',
          'Always reply to the user in plain Italian.'
        ].join('\n'),
        'utf-8'
      );

      const res = validatePlugin(pluginDir, new Set(), new Map(), new Map());
      assert.ok(
        res.errors.some((e) => e.includes("collisione P0 con subagent Built-in Antigravity 'browser'")),
        `Expected P0 collision on 'browser', got: ${JSON.stringify(res.errors)}`
      );

      // Verify --update-builtin-baseline clears pendingBuiltinCollisionCheck in model-capabilities.json
      const fakeBuiltin = join(tmp, 'builtin');
      const fakeAnalytics = join(tmp, 'analytics');
      const fakeRepo = join(tmp, 'repo');
      mkdirSync(join(fakeBuiltin, 'skills', 'plugin'), { recursive: true });
      mkdirSync(fakeAnalytics, { recursive: true });
      mkdirSync(join(fakeRepo, 'scripts'), { recursive: true });
      writeFileSync(join(fakeBuiltin, '.checksum'), 'builtin:fresh-v99\n', 'utf-8');
      writeFileSync(join(fakeBuiltin, 'skills', 'plugin', 'SKILL.md'), '# Plugins\n', 'utf-8');
      writeFileSync(
        join(fakeAnalytics, 'model-capabilities.json'),
        JSON.stringify({
          schemaVersion: 1,
          builtinChecksum: 'builtin:fresh-v99',
          pendingBuiltinCollisionCheck: {
            required: true,
            previousChecksum: 'builtin:old-v98',
            currentChecksum: 'builtin:fresh-v99',
            detectedAtMs: 1000,
            notifiedAtMs: 1000,
            notifiedConversationIds: ['conv-1']
          }
        }),
        'utf-8'
      );

      execFileSync(process.execPath, [join(process.cwd(), 'scripts', 'validate.mjs'), '--update-builtin-baseline'], {
        cwd: fakeRepo,
        env: {
          ...process.env,
          ANTIGRAVITY_BUILTIN_DIR: fakeBuiltin,
          ANTIGRAVITY_ANALYTICS_DIR: fakeAnalytics
        },
        encoding: 'utf-8'
      });

      const updatedCap = JSON.parse(readFileSync(join(fakeAnalytics, 'model-capabilities.json'), 'utf-8'));
      assert.equal(updatedCap.pendingBuiltinCollisionCheck.required, false);
      assert.equal(updatedCap.pendingBuiltinCollisionCheck.lastVerifiedBaselineChecksum, 'builtin:fresh-v99');

      // Also verify official ConversationService fast-path (IPv4 + IPv6 bracket stripping) and Desktop error non-pollution in set-chat-title.mjs
      const { spawnSync } = await import('node:child_process');
      const { existsSync } = await import('node:fs');
      const titleScriptPath = join(process.cwd(), 'plugins', 'cognitive-persistence', 'scripts', 'set-chat-title.mjs');
      const titleMod = await import('../plugins/cognitive-persistence/scripts/set-chat-title.mjs');
      let receivedReq = null;
      const srv = http.createServer((req, resp) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          receivedReq = {
            url: req.url,
            method: req.method,
            csrf: req.headers['x-antigravity-csrf-token'],
            connectVer: req.headers['connect-protocol-version'],
            body: JSON.parse(body)
          };
          resp.writeHead(200, { 'Content-Type': 'application/json' });
          resp.end(JSON.stringify({ conversation: { id: 'conv-123' } }));
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      try {
        const addr = srv.address();
        await titleMod.updateConversationViaOfficialApi(
          `[127.0.0.1]:${addr.port}`,
          'csrf-secret-xyz',
          'conv-123',
          'Nuovo Titolo Test'
        );
        assert.equal(receivedReq.url, '/product.v1.ConversationService/UpdateConversation');
        assert.equal(receivedReq.csrf, 'csrf-secret-xyz');
        assert.equal(receivedReq.connectVer, '1');
        assert.deepEqual(receivedReq.body, {
          conversationId: 'conv-123',
          annotations: { title: 'Nuovo Titolo Test' }
        });
      } finally {
        await new Promise((r) => srv.close(r));
      }

      await assert.rejects(
        () => titleMod.updateConversationViaOfficialApi('[::1]', 'csrf', 'conv-123', 'Titolo'),
        /Formato IPv6 non valido/
      );
      await assert.rejects(
        () => titleMod.updateConversationViaOfficialApi('::1', 'csrf', 'conv-123', 'Titolo'),
        /ANTIGRAVITY_LS_ADDRESS non valido/
      );
      await assert.rejects(
        () => titleMod.updateConversationViaOfficialApi('127.0.0.1:99999', 'csrf', 'conv-123', 'Titolo'),
        /Porta o host non validi/
      );

      // Desktop failure with ANTIGRAVITY_CONVERSATION_ID + broken ANTIGRAVITY_LS_ADDRESS must NOT create ~/.gemini/jetski/brain or fake [OK]
      const isolatedHome = join(tmp, 'fake-desktop-home');
      mkdirSync(isolatedHome, { recursive: true });
      const failRun = spawnSync(
        process.execPath,
        [titleScriptPath, '--title', 'Titolo Fallito'],
        {
          env: {
            ...process.env,
            HOME: isolatedHome,
            USERPROFILE: isolatedHome,
            APPDATA: join(isolatedHome, 'AppData', 'Roaming'),
            PATH: '',
            ANTIGRAVITY_CONVERSATION_ID: '11111111-2222-3333-4444-555555555555',
            ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
            ANTIGRAVITY_CSRF_TOKEN: 'bad-token'
          },
          encoding: 'utf-8'
        }
      );
      assert.notEqual(failRun.status, 0, 'Expected non-zero exit when ConversationService fails and no legacy LS port exists');
      assert.equal(
        existsSync(join(isolatedHome, '.gemini', 'jetski')),
        false,
        'Must never create ~/.gemini/jetski directory on local Desktop failure'
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps aggregate active inline rules + Cloud bootstrap safely below MAX_AGGREGATE_INLINE_RULES_BYTES (defaultRulesBudget guard)', async () => {
    const { readdirSync } = await import('node:fs');
    const pluginsRoot = join(process.cwd(), 'plugins');
    const existingNames = new Set();
    const seenSkills = new Map();
    const seenAgents = new Map();
    let activeBytes = 0;
    const bootstrapItems = [];

    for (const ent of readdirSync(pluginsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const res = validatePlugin(join(pluginsRoot, ent.name), existingNames, seenSkills, seenAgents);
      assert.equal(res.errors.length, 0, `Plugin ${ent.name} failed validation: ${res.errors.join('; ')}`);
      if (!res.disabled) {
        activeBytes += res.agentsRuleBytes;
      }
      bootstrapItems.push({
        name: ent.name,
        version: '1.0.0',
        hasRules: res.agentsRuleBytes > 0,
        skills: ['skill-stub'],
        scripts: []
      });
    }

    const bootstrapMd = buildCloudBootstrapContent(bootstrapItems);
    const bootstrapBytes = Buffer.byteLength(bootstrapMd, 'utf-8');
    assert.ok(
      activeBytes + bootstrapBytes <= MAX_AGGREGATE_INLINE_RULES_BYTES,
      `Expected active rules (${activeBytes} B) + GEMINI.md (${bootstrapBytes} B) <= ${MAX_AGGREGATE_INLINE_RULES_BYTES} B`
    );
  });
});
