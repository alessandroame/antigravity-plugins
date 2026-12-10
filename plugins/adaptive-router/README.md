# Adaptive Model, Mode & Multi-Provider LUT Router (`adaptive-router` v1.4.0)

Plugin autonomo per **Google Antigravity** che mappa ogni prompt su una **tabella LUT dinamica multi-provider a 6 archetipi (`R1..R6`)** abbinata alle famiglie **Gemini 4 / Orchestrator / Claude Opus 5.5 & Sonnet 5.5**, gestisce il **fallback automatico cross-provider su esaurimento quota** (`Gemini <-> Claude`), notifica istantaneamente i cambi modello in chat a `0` token e calibra **una tantum** i nuovi modelli sulla documentazione ufficiale.

---

## 1. Come Funziona

1. **Tabella LUT Dinamica Multi-Provider a 6 Archetipi (`< 0.5 ms`, Gemini + Orchestrator + Claude)**:
   - **`R1_MECHANICAL_OPS` (`LOW`)**: comandi Git, `npm test`, `/memory-sync`, conferme brevi -> **`Gemini 4 Hydrogen (Low)`** *(Fallback Claude: **`Claude Sonnet 5.5 (Low)`**)*.
   - **`R2_QUICK_LOOKUP_MICROEDIT` (`LOW`)**: lookup rapidi, refusi, rinomine singole -> **`Gemini 4 Hydrogen (Low)`** *(Fallback Claude: **`Claude Sonnet 5.5 (Low)`**)*.
   - **`R3_CODE_INSPECTION` (`MEDIUM`)**: `/how-its-made` e spiegazioni strutturate in sola lettura -> **`Gemini 4 Neon (Medium)`** *(alt. `Orchestrator (Argon)` · Fallback Claude: **`Claude Sonnet 5.5 (Medium)`**)*.
   - **`R4_SINGLE_MODULE_DEV` (`MEDIUM`)**: sviluppo feature, bugfix e test su `1–2` file -> **`Gemini 4 Neon (Medium)`** *(alt. `Orchestrator (Neon)` · Fallback Claude: **`Claude Sonnet 5.5 (Medium)`**)*.
   - **`R5_MULTI_FILE_REFACTOR` (`HIGH`)**: refactoring coordinato su `>= 3` file -> **`Orchestrator (Carbon)`** *(alt. `Orchestrator (Neon)` · Fallback Claude: **`Claude Opus 5.5 (High)`**)*.
   - **`R6_DEEP_ARCH_TRADEOFF` (`HIGH`)**: audit architetturali, piani e trade-off multi-dominio -> **`Gemini 4 Carbon (High)`** *(alt. `Gemini 4 Neon (High)` · Fallback Claude: **`Claude Opus 5.5 (High)`**)*.
2. **Politiche di Fallback su Esaurimento Quota (`Gemini <-> Claude`)**:
   - **Preavviso (`<= 10%`)**: banner `0-token` (`metadata.user_markdown`) debounced per bucket con il modello Claude/Gemini equivalente pronto nel selettore.
   - **Failover automatico (`0%` o errori `HTTP 429` / `RESOURCE_EXHAUSTED` / `MAX_TOKEN_BUDGET_EXCEEDED`)**: `router-stop-hook.mjs` registra il blocco fino a `quota_resets` (con auto-guarigione temporale allo scadere della finestra), promuove il modello del provider opposto, commuta a caldo gli agenti `/swarm` tramite `swarm{action:"model"}` e attiva il circuit-breaker `Model: 'inherit'` su `invoke_subagent`.
3. **Notifica Immediata in Chat, Conferma 1-Click & Calibrazione `Una Tantum`**:
   - Banner `0-token` ad ogni cambio di modello/modalità (`Low`, `Medium`, `High`, `XHigh`), conferma `1-click` (`ASK_1CLICK_UPGRADE`) con silenziamento sessione (`--snooze-session`) e sincronizzazione `swarm{action:"models"}` (`providerFilter: 'all'`) con pruning automatico degli slug ritirati.

---

## 2. Struttura del Plugin

```text
plugins/adaptive-router/
├── plugin.json                        # Manifest SemVer 1.4.0
├── hooks.json                         # Hook PreInvocation, PreToolUse e Stop (< 5ms)
├── README.md                          # Documentazione architetturale e LUT multi-provider
├── core/
│   └── router-engine.mjs              # LUT 6 archetipi, pool quote Gemini/Claude, fallback e routing subagent
├── scripts/
│   ├── model-router.mjs               # CLI (--lut, --status, --scan, --sync-swarm-models, --mark-quota-exhausted)
│   ├── router-pre-hook.mjs            # Banner 0-token, preavviso/failover quota e guardia 1-click LUT
│   ├── router-pre-tool-hook.mjs       # Intercettazione PreToolUse per dispatch subagent/swarm Orchestrator & Claude
│   └── router-stop-hook.mjs           # Scoperta modelli, rilevamento errori 429/quota e watchdog .checksum
├── rules/
│   └── AGENTS.md                      # Protocollo LUT multi-provider, fallback quota ed ereditarietà subagent
├── skills/
│   └── model-router/
│       └── SKILL.md                   # Runbook portabile /model-router
└── tests/
    └── router-engine.test.mjs         # Suite completa di test unitari ed E2E (classificazione, LUT, hook, fallback quota)
```

---

## 3. Comandi CLI

```bash
# Mostra la matrice LUT multi-provider e lo stato dei pool di quota Gemini e Claude
node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --lut

# Mostra il registro empirico dei modelli, le quote e lo stato del watchdog PreInvocation
node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --status

# Sincronizza il catalogo runtime da swarm{action:"models"} e applica la calibrazione ufficiale
node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --sync-swarm-models swarm.json --apply-calibration cal.json

# Simula esaurimento quota e verifica il fallback cross-provider per un prompt
node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --mark-quota-exhausted gemini
node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --prompt "Fai un audit sul lavoro svolto" --ui-model "Orchestrator (Carbon)"
node ~/.gemini/config/plugins/adaptive-router/scripts/model-router.mjs --clear-quota-exhausted gemini
```
