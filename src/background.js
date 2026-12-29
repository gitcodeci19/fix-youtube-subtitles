(function () {
    'use strict';

    if (typeof importScripts === 'function' && !globalThis.FixYtSubOpenCodeGo) {
        importScripts('opencode-go.js');
    }
    const OpenCodeGo = globalThis.FixYtSubOpenCodeGo || (typeof require === 'function' ? require('./opencode-go.js') : null);
    if (!OpenCodeGo) throw new Error('FixYtSubOpenCodeGo must load before background.js');

    const DEFAULT_AI_MODEL = OpenCodeGo.DEFAULT_MODEL;
    const AUDIO_ALIGN_AI_MODEL = OpenCodeGo.AUDIO_ALIGN_MODEL;
    const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
    const AUDIO_ALIGN_GEMINI_MODEL = 'gemini-3.8-flash';
    const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
    const GEMINI_CURATED_MODELS = [
        { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', retentionDays: null, audioInput: true, featured: true },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', retentionDays: null, audioInput: true, featured: false },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', retentionDays: null, audioInput: true, featured: false },
        { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', retentionDays: null, audioInput: true, featured: false }
    ];
    let geminiModelCache = null;

    function normalizeGeminiModelId(raw) {
        const val = String(raw || '').trim();
        if (!val || /^(?:glm-|gpt-|claude-|deepseek-|kimi-|qwen|minimax|grok-)/i.test(val)) return DEFAULT_GEMINI_MODEL;
        return val;
    }

    function normalizeAiModelId(raw, providerId = 'opencode-go') {
        const s = String(raw || '').trim();
        if (providerId === 'gemini') return normalizeGeminiModelId(s);
        if (typeof OpenCodeGo.normalizeModelId === 'function') return OpenCodeGo.normalizeModelId(s);
        if (!s || /^(?:gemini-|hydrogen$)/i.test(s)) return DEFAULT_AI_MODEL;
        return s;
    }

    function normalizeAudioAlignModelId() {
        return AUDIO_ALIGN_AI_MODEL;
    }

    function formatApiKeyTail(apiKey, providerId = 'opencode-go') {
        if (providerId === 'gemini') {
            const s = String(apiKey || '').trim();
            if (!s) return '(none)';
            return `...${s.length <= 8 ? s.slice(-4) : s.slice(-8)}`;
        }
        return OpenCodeGo.formatApiKeyTail(apiKey);
    }

    function geminiRequest(url, options = {}) {
        const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0);
        const controller = timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
        let timer = null;
        const started = Date.now();
        return (async () => {
            try {
                const init = { method: options.method || 'GET', headers: options.headers || {}, body: options.body };
                const signal = options.signal || (controller ? controller.signal : undefined);
                if (signal) init.signal = signal;
                const run = async () => {
                    const resp = await fetch(url, init);
                    const text = await resp.text();
                    return { resp, text };
                };
                const fetched = timeoutMs > 0
                    ? await Promise.race([
                        run(),
                        new Promise((_, reject) => {
                            timer = setTimeout(() => {
                                if (controller) { try { controller.abort(); } catch (_e) { } }
                                const err = new Error(`Request timed out after ${timeoutMs}ms`);
                                err.isRequestTimeout = true;
                                reject(err);
                            }, timeoutMs);
                        })
                    ])
                    : await run();
                let data = null;
                if (fetched.resp.ok) {
                    try { data = JSON.parse(fetched.text); } catch (_e) { }
                }
                return {
                    ok: Boolean(fetched.resp.ok),
                    status: fetched.resp.status,
                    text: fetched.text,
                    data,
                    elapsedMs: Date.now() - started,
                    retryAfter: fetched.resp.headers && typeof fetched.resp.headers.get === 'function' ? fetched.resp.headers.get('retry-after') : null
                };
            } catch (err) {
                const elapsedMs = Date.now() - started;
                const isTimeout = Boolean((err && (err.isRequestTimeout || err.name === 'AbortError')) || (controller && controller.signal && controller.signal.aborted));
                return { ok: false, networkError: true, code: isTimeout ? 'timeout' : 'network', status: 0, elapsedMs, message: isTimeout ? `Request timed out after ${timeoutMs || elapsedMs}ms` : ((err && err.message) || 'Network error') };
            } finally {
                if (timer) clearTimeout(timer);
            }
        })();
    }

    function extractGeminiError(bodyText) {
        try {
            const parsed = JSON.parse(bodyText || '{}');
            const err = parsed && parsed.error;
            if (err && typeof err === 'object' && err.message) return String(err.message).slice(0, 240);
            if (typeof err === 'string') return err.slice(0, 240);
        } catch (_e) { }
        return String(bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    }

    function formatGeminiError(status, body, retryAfterHeader) {
        const rawBody = typeof body === 'string' ? body : JSON.stringify(body || {});
        const message = extractGeminiError(rawBody) || `HTTP ${status}`;
        const lower = message.toLowerCase();
        if (status === 400 && /api key not valid|invalid api key|api_key/i.test(lower)) return { ok: false, code: 'invalid_key', status, message };
        if (status === 401 || status === 403) return { ok: false, code: 'invalid_key', status, message: message || 'Invalid API key' };
        if (status === 429) {
            const waitMs = OpenCodeGo.parseRetryAfterMs(retryAfterHeader, rawBody) || 15000;
            return { ok: false, code: 'rate_limit', status, retryAfterMs: waitMs, message };
        }
        if (status === 404 || status === 410) return { ok: false, code: 'model_error', status, message };
        if (status >= 500) return { ok: false, code: 'server_error', status, message: message || `Server error (${status})` };
        return { ok: false, code: 'api_error', status, message };
    }

    function extractGeminiText(data) {
        const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
        if (!Array.isArray(parts)) return '';
        const nonThought = parts.filter((p) => p && !p.thought && typeof p.text === 'string');
        const chosen = nonThought.length > 0 ? nonThought : parts;
        return chosen.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
    }

    function extractGeminiUsage(data) {
        const meta = data && data.usageMetadata ? data.usageMetadata : null;
        if (!meta) return { promptTokens: 0, completionTokens: 0, totalTokens: 0, allowance: null, listCost: null, billingSource: '', cost: null };
        return { promptTokens: Number(meta.promptTokenCount) || 0, completionTokens: Number(meta.candidatesTokenCount) || 0, totalTokens: Number(meta.totalTokenCount) || 0, allowance: null, listCost: null, billingSource: '', cost: null };
    }

    function geminiMessagesToPayload(messages, options) {
        const systemParts = [];
        const contents = [];
        for (const msg of Array.isArray(messages) ? messages : []) {
            if (!msg) continue;
            const text = typeof msg.content === 'string'
                ? msg.content
                : (Array.isArray(msg.content) ? msg.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n') : '');
            if (!text) continue;
            if (msg.role === 'system') systemParts.push({ text });
            else contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts: [{ text }] });
        }
        const generationConfig = {};
        if (Number.isFinite(Number(options.temperature))) generationConfig.temperature = Number(options.temperature);
        if (Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0) generationConfig.maxOutputTokens = Math.round(Number(options.maxTokens));
        if (options.json) generationConfig.responseMimeType = 'application/json';
        const payload = { contents, generationConfig };
        if (systemParts.length > 0) payload.systemInstruction = { parts: systemParts };
        return payload;
    }

    async function geminiChat(options = {}) {
        const apiKey = String(options.apiKey || '').trim();
        if (!apiKey) return { ok: false, code: 'invalid_key', status: 0, message: 'API key is missing', usedKeyTail: formatApiKeyTail(apiKey, 'gemini'), attemptedKeys: [] };
        const model = normalizeGeminiModelId(options.model);
        const payload = options.payload || geminiMessagesToPayload(options.messages, options);
        const res = await geminiRequest(`${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(payload),
            timeoutMs: options.timeoutMs,
            signal: options.signal
        });
        const keyTail = formatApiKeyTail(apiKey, 'gemini');
        if (res.networkError) return { ok: false, code: res.code, status: 0, elapsedMs: res.elapsedMs, message: res.message, waitMs: 0, usedKeyTail: keyTail, attemptedKeys: [{ model, keyTail, keyIndex: 0, totalKeys: 1, ok: false, status: 0, code: res.code, detail: res.message, elapsedMs: res.elapsedMs, totalTokens: 0 }] };
        if (!res.ok) {
            const err = formatGeminiError(res.status, res.text, res.retryAfter);
            return { ...err, elapsedMs: res.elapsedMs, waitMs: err.retryAfterMs || 0, rootCode: err.code, rootStatus: res.status, rootMessage: err.message, usedKeyTail: keyTail, attemptedKeys: [{ model, keyTail, keyIndex: 0, totalKeys: 1, ok: false, status: res.status, code: err.code, detail: err.message, elapsedMs: res.elapsedMs, totalTokens: 0 }] };
        }
        if (!res.data) return { ok: false, code: 'parse_error', status: res.status, elapsedMs: res.elapsedMs, message: 'Invalid JSON response', usedKeyTail: keyTail, attemptedKeys: [] };
        const usage = extractGeminiUsage(res.data);
        return { ok: true, status: res.status, elapsedMs: res.elapsedMs, data: res.data, text: extractGeminiText(res.data), usage: usage.totalTokens, usageDetail: usage, usedKeyTail: keyTail, attemptedKeys: [{ model, keyTail, keyIndex: 0, totalKeys: 1, ok: true, status: res.status, code: 'ok', detail: '', elapsedMs: res.elapsedMs, totalTokens: usage.totalTokens }] };
    }

    async function geminiGenerateContent(options = {}) {
        const apiKey = String(options.apiKey || '').trim();
        if (!apiKey) return { ok: false, code: 'invalid_key', status: 0, message: 'API key is missing', usedKeyTail: formatApiKeyTail(apiKey, 'gemini'), attemptedKeys: [] };
        const model = normalizeGeminiModelId(options.model || AUDIO_ALIGN_GEMINI_MODEL);
        const res = await geminiRequest(`${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(options.payload || {}),
            timeoutMs: options.timeoutMs,
            signal: options.signal
        });
        const keyTail = formatApiKeyTail(apiKey, 'gemini');
        if (res.networkError) return { ok: false, code: res.code, status: 0, elapsedMs: res.elapsedMs, message: res.message, usedKeyTail: keyTail, attemptedKeys: [] };
        if (!res.ok) {
            const err = formatGeminiError(res.status, res.text, res.retryAfter);
            return { ...err, elapsedMs: res.elapsedMs, waitMs: err.retryAfterMs || 0, rootCode: err.code, rootStatus: res.status, rootMessage: err.message, usedKeyTail: keyTail, attemptedKeys: [{ model, keyTail, keyIndex: 0, totalKeys: 1, ok: false, status: res.status, code: err.code, detail: err.message, elapsedMs: res.elapsedMs, totalTokens: 0 }] };
        }
        if (!res.data) return { ok: false, code: 'parse_error', status: res.status, elapsedMs: res.elapsedMs, message: 'Invalid JSON response', usedKeyTail: keyTail, attemptedKeys: [] };
        const usage = extractGeminiUsage(res.data);
        return { ok: true, status: res.status, elapsedMs: res.elapsedMs, data: res.data, text: extractGeminiText(res.data), usage: usage.totalTokens, usageDetail: usage, usedKeyTail: keyTail, attemptedKeys: [{ model, keyTail, keyIndex: 0, totalKeys: 1, ok: true, status: res.status, code: 'ok', detail: '', elapsedMs: res.elapsedMs, totalTokens: usage.totalTokens }] };
    }

    function geminiToModelEntry(raw) {
        const name = String((raw && (raw.name || raw.id)) || '').replace(/^models\//, '');
        if (!name) return null;
        return {
            id: name,
            name: String((raw && raw.displayName) || name.replace(/^gemini-/, 'Gemini ').replace(/-/g, ' ')),
            description: String((raw && raw.description) || ''),
            retentionDays: null,
            monthlyLimitUsd: null,
            audioInput: true,
            structuredOutput: true,
            zdr: false,
            training: false,
            limitedRegions: false,
            featured: /flash-lite|hydrogen/i.test(name)
        };
    }

    async function geminiListModels(options = {}) {
        if (geminiModelCache && !options.force) return geminiModelCache;
        const apiKey = String(options.apiKey || '').trim();
        const res = await geminiRequest(`${GEMINI_API_BASE}?pageSize=100`, { headers: { 'x-goog-api-key': apiKey }, timeoutMs: options.timeoutMs || 15000 });
        if (res.ok && res.data && Array.isArray(res.data.models)) {
            const list = res.data.models
                .filter((m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
                .map(geminiToModelEntry)
                .filter(Boolean);
            if (list.length > 0) {
                geminiModelCache = list;
                return list;
            }
        }
        return GEMINI_CURATED_MODELS.map((m) => ({ ...m }));
    }

    async function geminiValidateKey(apiKey) {
        const key = String(apiKey || '').trim();
        if (!key) return { ok: false, code: 'invalid_key', status: 401, message: 'API key is empty' };
        const res = await geminiRequest(`${GEMINI_API_BASE}?pageSize=1`, { headers: { 'x-goog-api-key': key }, timeoutMs: 12000 });
        if (!res.ok) {
            if (res.networkError) return { ok: false, code: res.code, status: 0, message: res.message };
            return { ...formatGeminiError(res.status, res.text, res.retryAfter), elapsedMs: res.elapsedMs };
        }
        return { ok: true, latencyMs: res.elapsedMs, usage: null, usedKeyTail: formatApiKeyTail(key, 'gemini') };
    }

    async function geminiGetUsage(apiKey) {
        if (!String(apiKey || '').trim()) return { ok: false, code: 'invalid_key', status: 401, message: 'API key is empty' };
        return { ok: true, usage: null };
    }

    const AI_PROVIDER_IDS = ['opencode-go', 'gemini'];
    const AI_PROVIDERS = {
        'opencode-go': {
            id: 'opencode-go',
            label: 'OpenCode Go',
            defaultModel: OpenCodeGo.DEFAULT_MODEL,
            fallbackModel: OpenCodeGo.FALLBACK_MODEL,
            audioAlignModel: OpenCodeGo.AUDIO_ALIGN_MODEL,
            curatedModels: OpenCodeGo.CURATED_MODELS,
            capabilities: { chat: true, json: true, audio: true, usage: true, models: true },
            normalizeModelId: (raw) => normalizeAiModelId(raw, 'opencode-go'),
            formatApiKeyTail: (key) => OpenCodeGo.formatApiKeyTail(key),
            chat: (opts) => OpenCodeGo.chat(opts),
            generateContent: (opts) => OpenCodeGo.generateContent(opts),
            listModels: (opts) => OpenCodeGo.listModels(opts),
            getUsage: (key) => OpenCodeGo.getUsage(key),
            validateKey: (key) => OpenCodeGo.validateKey(key)
        },
        gemini: {
            id: 'gemini',
            label: 'Google Gemini',
            defaultModel: DEFAULT_GEMINI_MODEL,
            fallbackModel: AUDIO_ALIGN_GEMINI_MODEL,
            audioAlignModel: AUDIO_ALIGN_GEMINI_MODEL,
            curatedModels: GEMINI_CURATED_MODELS,
            capabilities: { chat: true, json: true, audio: true, usage: false, models: true },
            normalizeModelId: (raw) => normalizeGeminiModelId(raw),
            formatApiKeyTail: (key) => formatApiKeyTail(key, 'gemini'),
            chat: (opts) => geminiChat(opts),
            generateContent: (opts) => geminiGenerateContent(opts),
            listModels: (opts) => geminiListModels(opts),
            getUsage: (key) => geminiGetUsage(key),
            validateKey: (key) => geminiValidateKey(key)
        }
    };

    function getAiProvider(id) {
        return AI_PROVIDERS[String(id || '')] || null;
    }

    const hasBrowserApi = typeof globalThis.browser !== 'undefined' && Boolean(globalThis.browser && globalThis.browser.runtime);
    const rawExtApi = hasBrowserApi
        ? globalThis.browser
        : (typeof globalThis.chrome !== 'undefined' ? globalThis.chrome : null);
    const hasExtStorage = Boolean(rawExtApi && rawExtApi.storage && rawExtApi.storage.local);

    function extStorageGet(defaults) {
        if (!hasExtStorage) return Promise.resolve({ ...defaults });
        if (hasBrowserApi) {
            return globalThis.browser.storage.local.get(defaults).catch(() => ({ ...defaults }));
        }
        return new Promise((resolve) => {
            try {
                globalThis.chrome.storage.local.get(defaults, (res) => {
                    if (globalThis.chrome.runtime && globalThis.chrome.runtime.lastError) {
                        resolve({ ...defaults });
                        return;
                    }
                    resolve(res || {});
                });
            } catch (e) {
                resolve({ ...defaults });
            }
        });
    }

    function extStorageSet(patch) {
        if (!hasExtStorage) return;
        try {
            if (hasBrowserApi) {
                globalThis.browser.storage.local.set(patch).catch(() => { });
            } else {
                globalThis.chrome.storage.local.set(patch, () => {
                    void (globalThis.chrome.runtime && globalThis.chrome.runtime.lastError);
                });
            }
        } catch (e) { }
    }

    /**
     * Persists a storage patch and awaits completion before risky offscreen GPU/WASM work,
     * falling back after a short safety race if a mock/non-callback environment is used.
     */
    async function extStorageSetAsync(patch) {
        if (!hasExtStorage) return;
        if (hasBrowserApi) {
            await globalThis.browser.storage.local.set(patch).catch(() => { });
            return;
        }
        await new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            const guardTimer = setTimeout(finish, 40);
            if (guardTimer && typeof guardTimer.unref === 'function') guardTimer.unref();
            try {
                const maybePromise = globalThis.chrome.storage.local.set(patch, () => {
                    void (globalThis.chrome.runtime && globalThis.chrome.runtime.lastError);
                    clearTimeout(guardTimer);
                    finish();
                });
                if (maybePromise && typeof maybePromise.then === 'function') {
                    maybePromise.then(() => {
                        clearTimeout(guardTimer);
                        finish();
                    }).catch(() => {
                        clearTimeout(guardTimer);
                        finish();
                    });
                }
            } catch (_e) {
                clearTimeout(guardTimer);
                finish();
            }
        });
    }

    const AI_SETTINGS_DEFAULTS = {
        aiProviderMode: null,
        aiActiveProvider: null,
        aiProviderOrder: null,
        aiFallbackOnBilling: null,
        opencodeGoApiKey: '',
        opencodeGoModel: '',
        opencodeGoEnabled: true,
        geminiApiKey: '',
        geminiModel: '',
        geminiBackupKeys: [],
        geminiEnabled: true
    };

    function normalizeAiSettings(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const nested = src.aiProviders && typeof src.aiProviders === 'object' ? src.aiProviders : {};
        const goNested = nested['opencode-go'] && typeof nested['opencode-go'] === 'object' ? nested['opencode-go'] : {};
        const gemNested = nested.gemini && typeof nested.gemini === 'object' ? nested.gemini : {};
        const goKey = String(src.opencodeGoApiKey || goNested.apiKey || '').trim();
        const gemKey = String(src.geminiApiKey || gemNested.apiKey || '').trim();
        const goModelRaw = String(src.opencodeGoModel || goNested.model || '').trim();
        const gemModelRaw = String(src.geminiModel || gemNested.model || '').trim();
        const goEnabled = src.opencodeGoEnabled !== undefined ? Boolean(src.opencodeGoEnabled) : (goNested.enabled !== false);
        const gemEnabled = src.geminiEnabled !== undefined ? Boolean(src.geminiEnabled) : (gemNested.enabled !== false);
        let active = String(src.aiActiveProvider || '').trim();
        if (!getAiProvider(active)) {
            if (gemKey && !goKey) active = 'gemini';
            else if (goKey) active = 'opencode-go';
            else if (gemKey) active = 'gemini';
            else active = 'opencode-go';
        }
        const rawOrder = Array.isArray(src.aiProviderOrder) ? src.aiProviderOrder : [];
        const order = [];
        for (const id of rawOrder) {
            if (getAiProvider(id) && !order.includes(id)) order.push(id);
        }
        for (const id of AI_PROVIDER_IDS) {
            if (!order.includes(id)) order.push(id);
        }
        return {
            aiProviderMode: src.aiProviderMode === 'multiple' ? 'multiple' : 'single',
            aiActiveProvider: active,
            aiProviderOrder: order,
            aiFallbackOnBilling: Boolean(src.aiFallbackOnBilling),
            opencodeGoApiKey: goKey,
            opencodeGoModel: normalizeAiModelId(goModelRaw || DEFAULT_AI_MODEL, 'opencode-go'),
            opencodeGoEnabled: goEnabled,
            geminiApiKey: gemKey,
            geminiModel: normalizeAiModelId(gemModelRaw || DEFAULT_GEMINI_MODEL, 'gemini'),
            geminiBackupKeys: Array.isArray(src.geminiBackupKeys) ? src.geminiBackupKeys.filter(Boolean).slice(0, 5) : [],
            geminiEnabled: gemEnabled
        };
    }

    function getAiProviderConfig(settings, providerId) {
        if (providerId === 'gemini') {
            return { apiKey: settings.geminiApiKey || '', model: settings.geminiModel || DEFAULT_GEMINI_MODEL, enabled: settings.geminiEnabled !== false };
        }
        return { apiKey: settings.opencodeGoApiKey || '', model: settings.opencodeGoModel || DEFAULT_AI_MODEL, enabled: settings.opencodeGoEnabled !== false };
    }

    function hasAnyConfiguredKey(settings) {
        return Boolean(String(settings.opencodeGoApiKey || '').trim() || String(settings.geminiApiKey || '').trim());
    }

    function getAiProviderChain(settings, capability) {
        let ids;
        if (settings.aiProviderMode === 'multiple') {
            ids = settings.aiProviderOrder.filter((id) => {
                const cfg = getAiProviderConfig(settings, id);
                return cfg.enabled && String(cfg.apiKey || '').trim();
            });
        } else {
            ids = [settings.aiActiveProvider];
        }
        if (capability) {
            ids = ids.filter((id) => {
                const provider = getAiProvider(id);
                return provider && provider.capabilities && provider.capabilities[capability];
            });
        }
        return ids.map((id) => {
            const provider = getAiProvider(id);
            const cfg = getAiProviderConfig(settings, id);
            return { providerId: id, adapter: provider, apiKey: cfg.apiKey || '', model: cfg.model || provider.defaultModel, enabled: cfg.enabled };
        });
    }

    function buildLegacySettings(opts = {}) {
        const providerId = getAiProvider(opts.provider) ? opts.provider : 'opencode-go';
        const settings = normalizeAiSettings({});
        settings.aiProviderMode = 'single';
        settings.aiActiveProvider = providerId;
        if (providerId === 'gemini') {
            settings.geminiApiKey = String(opts.apiKey || '').trim();
            settings.geminiModel = normalizeAiModelId(opts.model || DEFAULT_GEMINI_MODEL, 'gemini');
        } else {
            settings.opencodeGoApiKey = String(opts.apiKey || '').trim();
            settings.opencodeGoModel = normalizeAiModelId(opts.model || DEFAULT_AI_MODEL, 'opencode-go');
        }
        return settings;
    }

    async function readAiSettingsFromStorage() {
        const raw = await extStorageGet(AI_SETTINGS_DEFAULTS);
        return normalizeAiSettings(raw);
    }

    function legacyKeysFromMessage(msg) {
        if (Array.isArray(msg && msg.apiKeys) && msg.apiKeys.length > 0) return [...msg.apiKeys];
        return normalizeKeyPool(msg && msg.apiKey, msg && msg.backupKeys);
    }

    async function resolveAiSettingsForRequest(msg, fallbackKeySource, fallbackModel, providerOverride) {
        const stored = await readAiSettingsFromStorage();
        if (hasAnyConfiguredKey(stored)) return stored;
        const keys = fallbackKeySource !== undefined ? normalizeKeyPool(fallbackKeySource) : legacyKeysFromMessage(msg);
        if (keys.length === 0) return stored;
        return buildLegacySettings({
            apiKey: keys[0],
            model: fallbackModel,
            provider: providerOverride || (msg && msg.provider) || 'opencode-go'
        });
    }

    function normalizeKeyPool(primaryKey, backupKeys) {
        const first = Array.isArray(primaryKey) ? primaryKey[0] : primaryKey;
        const key = String(first || '').trim();
        return key ? [key] : [];
    }

    function getUsageSnapshot() {
        return { model: DEFAULT_AI_MODEL, waitMs: 0, resetInSec: 0, dailyExhausted: false, totalKeys: 1, readyKeys: 1, activeKeyIndex: 0, perKey: [{ status: 'ready' }] };
    }

    function getPoolUsageSnapshot() {
        return getUsageSnapshot();
    }

    function parseRetryDelayMs(rawBody, retryAfterHeader) {
        return OpenCodeGo.parseRetryAfterMs(retryAfterHeader, rawBody) || 15000;
    }

    function classifyGeminiError(status, rawBody, retryAfterHeader) {
        return OpenCodeGo.formatError(status, rawBody, retryAfterHeader);
    }

    function extractTextFromResponse(data) {
        return OpenCodeGo.extractTextFromResponse(data);
    }

    function parseTranslationArray(rawText) {
        const cleaned = String(rawText || '')
            .trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
        if (!cleaned) return null;

        const unwrap = (val) => {
            if (Array.isArray(val)) return val;
            if (val && typeof val === 'object') {
                // Tolerate wrapper objects like {"roster":"...","translations":[...]}
                const rosterVal = typeof val.roster === 'string'
                    ? val.roster
                    : (typeof val.speakerRoster === 'string' ? val.speakerRoster : '');
                for (const v of Object.values(val)) {
                    if (Array.isArray(v)) {
                        if (rosterVal) {
                            return [{ id: -1, t: rosterVal }, ...v];
                        }
                        return v;
                    }
                }
            }
            return null;
        };

        try {
            return unwrap(JSON.parse(cleaned));
        } catch (e) {
            const start = cleaned.indexOf('[');
            const end = cleaned.lastIndexOf(']');
            if (start !== -1 && end > start) {
                try {
                    return unwrap(JSON.parse(cleaned.slice(start, end + 1)));
                } catch (e2) { }
            }
            // Rescue complete leading JSON objects if MAX_TOKENS truncated a long array mid-entry
            if (start !== -1) {
                let inStr = false;
                let esc = false;
                let depth = 0;
                let lastObjEnd = -1;
                for (let i = start + 1; i < cleaned.length; i++) {
                    const ch = cleaned[i];
                    if (esc) { esc = false; continue; }
                    if (ch === '\\' && inStr) { esc = true; continue; }
                    if (ch === '"') { inStr = !inStr; continue; }
                    if (inStr) continue;
                    if (ch === '{') depth++;
                    else if (ch === '}') {
                        depth--;
                        if (depth === 0) lastObjEnd = i;
                    }
                }
                if (lastObjEnd > start) {
                    try {
                        return unwrap(JSON.parse(`${cleaned.slice(start, lastObjEnd + 1)}]`));
                    } catch (_e3) { }
                }
            }
            return null;
        }
    }

    function geminiPayloadToMessages(payload) {
        const messages = [];
        const sysParts = payload && payload.systemInstruction && Array.isArray(payload.systemInstruction.parts)
            ? payload.systemInstruction.parts
            : [];
        const sysText = sysParts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n').trim();
        if (sysText) messages.push({ role: 'system', content: sysText });
        const contents = payload && Array.isArray(payload.contents) ? payload.contents : [];
        for (const item of contents) {
            if (!item || !Array.isArray(item.parts)) continue;
            const role = item.role === 'model' ? 'assistant' : 'user';
            const text = item.parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n').trim();
            messages.push({ role, content: text });
        }
        return messages;
    }

    function geminiSchemaToOpenAI(schema) {
        if (!schema || typeof schema !== 'object') return null;
        if (Array.isArray(schema)) return schema.map(geminiSchemaToOpenAI);
        const out = {};
        if (schema.type) out.type = String(schema.type).toLowerCase();
        if (schema.description) out.description = schema.description;
        if (schema.enum) out.enum = schema.enum;
        if (Array.isArray(schema.required)) out.required = schema.required.slice();
        if (schema.items) out.items = geminiSchemaToOpenAI(schema.items);
        if (schema.properties && typeof schema.properties === 'object') {
            out.properties = {};
            for (const [k, v] of Object.entries(schema.properties)) out.properties[k] = geminiSchemaToOpenAI(v);
            out.additionalProperties = false;
        }
        return out;
    }

    function normalizeAiAttempt(entry, providerId, model, keyTail) {
        return {
            providerId,
            model,
            keyTail: (entry && entry.keyTail) || keyTail || '',
            keyIndex: entry && typeof entry.keyIndex === 'number' ? entry.keyIndex : 0,
            totalKeys: entry && typeof entry.totalKeys === 'number' ? entry.totalKeys : 1,
            ok: Boolean(entry && entry.ok),
            status: entry && typeof entry.status === 'number' ? entry.status : 0,
            code: (entry && entry.code) || 'error',
            detail: (entry && entry.detail) || '',
            elapsedMs: entry && typeof entry.elapsedMs === 'number' ? entry.elapsedMs : 0,
            totalTokens: entry && typeof entry.totalTokens === 'number' ? entry.totalTokens : 0
        };
    }

    function collectAiAttempts(res, cfg, model, allAttempts) {
        const keyTail = (res && res.usedKeyTail) || cfg.adapter.formatApiKeyTail(cfg.apiKey);
        const raw = res && Array.isArray(res.attemptedKeys) && res.attemptedKeys.length > 0
            ? res.attemptedKeys
            : [{ keyTail, ok: Boolean(res && res.ok), status: (res && res.status) || 0, code: (res && res.code) || 'network', detail: (res && res.message) || '', elapsedMs: (res && res.elapsedMs) || 0, totalTokens: (res && res.usageDetail && res.usageDetail.totalTokens) || 0 }];
        for (const entry of raw) allAttempts.push(normalizeAiAttempt(entry, cfg.providerId, model, keyTail));
    }

    function finalAiResult(res, cfg, model, allAttempts, extra = {}) {
        const totalTokens = res && res.usageDetail ? (res.usageDetail.totalTokens || 0) : Number((res && res.usage) || 0);
        const keyTail = (res && res.usedKeyTail) || cfg.adapter.formatApiKeyTail(cfg.apiKey);
        const out = {
            ...res,
            providerId: cfg.providerId,
            providerLabel: cfg.adapter.label,
            model,
            usedKeyIndex: 0,
            usedKeyTail: keyTail,
            elapsedMs: (res && res.elapsedMs) || 0,
            waitMs: (res && (res.retryAfterMs || res.waitMs)) || 0,
            retryAfterMs: (res && res.retryAfterMs) || 0,
            totalTokens,
            usage: getUsageSnapshot(),
            attemptedKeys: allAttempts,
            ...extra
        };
        if (!out.ok) {
            out.rootCode = out.code;
            out.rootStatus = out.status || 0;
            out.rootMessage = out.message || '';
            out.message = out.message || 'AI provider request failed';
        }
        return out;
    }

    function canTryNextAiProvider(code, settings, hasNext) {
        if (!hasNext) return false;
        if (code === 'invalid_key' || code === 'entitlement' || code === 'insufficient_balance') {
            return Boolean(settings && settings.aiFallbackOnBilling);
        }
        return ['model_access', 'model_error', 'server_error', 'network', 'timeout', 'rate_limit', 'api_error'].includes(code);
    }

    async function routeAiChat(settings, request, options = {}) {
        const normalized = normalizeAiSettings(settings);
        const chain = getAiProviderChain(normalized, 'chat');
        if (chain.length === 0) return { ok: false, code: 'invalid_key', status: 0, message: 'No AI provider configured', waitMs: 0, usage: getUsageSnapshot(), attemptedKeys: [] };
        const allAttempts = [];
        let firstFailedProvider = '';
        let lastFailure = null;
        for (let i = 0; i < chain.length; i += 1) {
            const cfg = chain[i];
            const hasNext = i + 1 < chain.length;
            let model = cfg.model || cfg.adapter.defaultModel;
            let res = await cfg.adapter.chat({
                apiKey: cfg.apiKey,
                model,
                messages: request.messages || [],
                json: Boolean(request.json),
                jsonSchema: request.jsonSchema,
                temperature: request.temperature,
                maxTokens: request.maxTokens,
                timeoutMs: options.timeoutMs || request.timeoutMs,
                signal: options.signal || request.signal
            });
            collectAiAttempts(res, cfg, model, allAttempts);
            let fallbackFromModel = '';
            let fallbackReason = '';
            let fallbackStatus = 0;
            if (!res.ok && res.code === 'model_error' && cfg.adapter.fallbackModel && model !== cfg.adapter.fallbackModel) {
                const fb = await cfg.adapter.chat({
                    apiKey: cfg.apiKey,
                    model: cfg.adapter.fallbackModel,
                    messages: request.messages || [],
                    json: Boolean(request.json),
                    jsonSchema: request.jsonSchema,
                    temperature: request.temperature,
                    maxTokens: request.maxTokens,
                    timeoutMs: options.timeoutMs || request.timeoutMs,
                    signal: options.signal || request.signal
                });
                collectAiAttempts(fb, cfg, cfg.adapter.fallbackModel, allAttempts);
                if (fb.ok) {
                    fallbackFromModel = model;
                    fallbackReason = res.code;
                    fallbackStatus = res.status || 0;
                    model = cfg.adapter.fallbackModel;
                    res = fb;
                }
            }
            const extra = {};
            if (firstFailedProvider) extra.fallbackFromProvider = firstFailedProvider;
            if (fallbackFromModel) {
                extra.fallbackFromModel = fallbackFromModel;
                extra.fallbackReason = fallbackReason;
                extra.fallbackStatus = fallbackStatus;
                extra.fallbackDetail = (lastFailure && lastFailure.message) || '';
                extra.fallbackReasonLabel = fallbackStatus ? `HTTP ${fallbackStatus}` : fallbackReason;
            }
            if (res.ok) return finalAiResult(res, cfg, model, allAttempts, extra);
            lastFailure = { ...res, providerId: cfg.providerId, providerLabel: cfg.adapter.label, model };
            if (canTryNextAiProvider(res.code, normalized, hasNext)) {
                if (!firstFailedProvider) firstFailedProvider = cfg.providerId;
                continue;
            }
            return finalAiResult(res, cfg, model, allAttempts, extra);
        }
        const lastCfg = chain[chain.length - 1];
        return finalAiResult(lastFailure || { ok: false, code: 'api_error', message: 'No provider available' }, lastCfg, lastFailure ? lastFailure.model : lastCfg.model, allAttempts, firstFailedProvider ? { fallbackFromProvider: firstFailedProvider } : {});
    }

    async function routeAiGenerateContent(settings, payload, options = {}) {
        const normalized = normalizeAiSettings(settings);
        const chain = getAiProviderChain(normalized, 'audio');
        if (chain.length === 0) return { ok: false, code: 'model_error', status: 0, message: 'No configured provider supports audio alignment', waitMs: 0, usage: getUsageSnapshot(), attemptedKeys: [] };
        const allAttempts = [];
        let firstFailedProvider = '';
        let lastFailure = null;
        for (let i = 0; i < chain.length; i += 1) {
            const cfg = chain[i];
            const hasNext = i + 1 < chain.length;
            const model = cfg.adapter.audioAlignModel || cfg.model;
            const res = await cfg.adapter.generateContent({ apiKey: cfg.apiKey, model, payload, timeoutMs: options.timeoutMs, signal: options.signal });
            collectAiAttempts(res, cfg, model, allAttempts);
            const extra = firstFailedProvider ? { fallbackFromProvider: firstFailedProvider } : {};
            if (res.ok) return finalAiResult(res, cfg, model, allAttempts, extra);
            lastFailure = { ...res, model };
            if (canTryNextAiProvider(res.code, normalized, hasNext)) {
                if (!firstFailedProvider) firstFailedProvider = cfg.providerId;
                continue;
            }
            return finalAiResult(res, cfg, model, allAttempts, extra);
        }
        const lastCfg = chain[chain.length - 1];
        return finalAiResult(lastFailure || { ok: false, code: 'api_error', message: 'No provider available' }, lastCfg, (lastFailure && lastFailure.model) || lastCfg.model, allAttempts, firstFailedProvider ? { fallbackFromProvider: firstFailedProvider } : {});
    }

    async function callGeminiWithFailover(keys, model, payload, opts = {}) {
        let settings = opts.settings;
        if (!settings) {
            settings = await readAiSettingsFromStorage();
            if (!hasAnyConfiguredKey(settings)) {
                const pool = normalizeKeyPool(keys);
                if (pool.length === 0) {
                    return { ok: false, code: 'invalid_key', message: 'API key is missing', waitMs: 0, usage: getUsageSnapshot(), attemptedKeys: [] };
                }
                settings = buildLegacySettings({
                    apiKey: pool[0],
                    model,
                    provider: opts.provider || (payload && payload.__provider) || 'opencode-go'
                });
            }
        }
        const gen = payload && payload.generationConfig ? payload.generationConfig : {};
        const json = Boolean(gen.responseMimeType === 'application/json' || gen.responseSchema);
        const jsonSchema = gen.responseSchema ? geminiSchemaToOpenAI(gen.responseSchema) : null;
        const messages = geminiPayloadToMessages(payload);
        return routeAiChat(settings, {
            messages,
            json,
            jsonSchema,
            temperature: gen.temperature,
            maxTokens: gen.maxOutputTokens
        }, { timeoutMs: opts.timeoutMs });
    }

    async function handleTestKey(msg) {
        const apiKeyInput = String((msg && msg.apiKey) || '').trim();
        const providerId = getAiProvider(msg && msg.provider) ? msg.provider : 'opencode-go';
        let apiKey = apiKeyInput;
        if (!apiKey) {
            const settings = await readAiSettingsFromStorage();
            apiKey = String(getAiProviderConfig(settings, providerId).apiKey || '').trim();
        }
        const adapter = getAiProvider(providerId);
        const model = normalizeAiModelId(msg && msg.model, providerId);
        const keyTail = adapter.formatApiKeyTail(apiKey);
        if (!apiKey) {
            return { ok: false, code: 'invalid_key', provider: providerId, usedKeyTail: keyTail, message: 'API key is empty' };
        }
        try {
            const result = await adapter.validateKey(apiKey);
            if (!result.ok) return { ...result, provider: providerId, usedKeyTail: result.usedKeyTail || keyTail };
            return {
                ok: true,
                provider: providerId,
                latencyMs: result.latencyMs,
                model,
                usedKeyTail: result.usedKeyTail || keyTail,
                usage: result.usage
            };
        } catch (err) {
            return { ok: false, code: 'network', provider: providerId, usedKeyTail: keyTail, message: err && err.message ? err.message : 'Network error' };
        }
    }

    const AI_SPEAKER_TAG_RE = /^([MFS])([1-8])$/i;
    const INLINE_TAG_LEAK_RE = /^\s*\[(?:M|F|S|VOICE)[1-8]\]\s*/i;
    const INLINE_TURN_MARKER_GLOBAL_RE = /\[S:([MFS][1-8]?)\]\s*/gi;
    // Reject hallucinated non-Latin script characters (Cyrillic/Greek/Hebrew/Arabic/Devanagari/CJK/Hangul/Thai) inside Turkish TTS phonetic field "p"
    const NON_LATIN_TTS_RE = /[\u0370-\u03FF\u0400-\u04FF\u0590-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;
    const STRAY_LATIN_ACCENT_MAP = {
        á: 'a', à: 'a', â: 'a', ä: 'a', ã: 'a',
        é: 'e', è: 'e', ê: 'e', ë: 'e',
        í: 'i', ì: 'i', î: 'i', ï: 'i',
        ó: 'o', ò: 'o', ô: 'o', õ: 'o',
        ú: 'u', ù: 'u', û: 'u',
        ñ: 'n',
        Á: 'A', À: 'A', Â: 'A', Ä: 'A', Ã: 'A',
        É: 'E', È: 'E', Ê: 'E', Ë: 'E',
        Í: 'I', Ì: 'I', Î: 'I', Ï: 'I',
        Ó: 'O', Ò: 'O', Ô: 'O', Õ: 'O',
        Ú: 'U', Ù: 'U', Û: 'U',
        Ñ: 'N'
    };

    function sanitizePhoneticFieldText(rawP) {
        return String(rawP || '')
            .replace(INLINE_TAG_LEAK_RE, '')
            .replace(/[áàâäãéèêëíìîïóòôõúùûñÁÀÂÄÃÉÈÊËÍÌÎÏÓÒÔÕÚÙÛÑ]/g, (ch) => STRAY_LATIN_ACCENT_MAP[ch] || ch)
            .replace(/\s+/g, ' ')
            .trim();
    }

    function normalizeSpeakerTagFromModel(raw, allowSkip = false) {
        if (typeof raw !== 'string') return '';
        const clean = raw.trim().replace(/^\[|\]$/g, '');
        if (allowSkip && /^(?:SKIP|COMMENTATOR|ANNOUNCER)$/i.test(clean)) return 'SKIP';
        const m = AI_SPEAKER_TAG_RE.exec(clean);
        return m ? `${m[1].toUpperCase()}${m[2]}` : '';
    }

    function sanitizeRosterString(raw) {
        if (typeof raw !== 'string') return '';
        return raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 480);
    }

    function buildBatchPromptPayload(cues, targetLangName, videoTitle, prevContext, nextContext, channelName, opts = {}) {
        const includeSpeakerTags = Boolean(opts && opts.includeSpeakerTags);
        const includeSportsSkip = Boolean(includeSpeakerTags && opts && opts.includeSportsSkip);
        const allowMultiTurnSplit = Boolean(includeSpeakerTags && opts && opts.speakerCountMode === 'multi');
        const dubbingMode = Boolean(opts && opts.dubbingMode);
        const includeDubPhonetics = Boolean(dubbingMode && opts && opts.includeDubPhonetics);
        const videoDescription = includeSpeakerTags ? String((opts && opts.videoDescription) || '').slice(0, 380) : '';
        const speakerRoster = includeSpeakerTags ? sanitizeRosterString(opts && opts.speakerRoster) : '';
        const requestRoster = Boolean(includeSpeakerTags && opts && opts.requestRoster);
        const returnShapeDesc = includeSpeakerTags && includeDubPhonetics
            ? '[{"id": <number>, "t": "<translated text>", "s": "<tag or empty string>", "p": "<phonetic Turkish TTS sentence or empty string>"}]'
            : includeSpeakerTags
                ? '[{"id": <number>, "t": "<translated text>", "s": "<tag or empty string>"}]'
                : includeDubPhonetics
                    ? '[{"id": <number>, "t": "<translated text>", "p": "<phonetic Turkish TTS sentence or empty string>"}]'
                    : '[{"id": <number>, "t": "<translated text>"}]';
        const sysLines = [
            `You are a professional YouTube subtitle translator translating captions into natural, idiomatic ${targetLangName}.`,
            videoTitle ? `Video title for domain context: "${videoTitle}".` : '',
            channelName ? `Channel name for speaker/domain context: "${channelName}".` : '',
            videoDescription ? `Video description summary (hosts/guests/roles): "${videoDescription}".` : '',
            speakerRoster ? `Known speaker roster (USE THESE EXACT TAGS CONSISTENTLY): ${speakerRoster}` : '',
            'Rules:',
            '- Translate each item\'s "t" field accurately using surrounding cues and context.',
            '- CRITICAL 1-TO-1 ID LOCK: Preserve EVERY input "id" 1-to-1. YouTube auto-captions often split a single sentence across two consecutive items (item X ends mid-clause and item X+1 continues it). Translate ONLY the exact words physically inside item X\'s "t" into output id X — NEVER pull words or clauses from id X+1 forward into id X, NEVER push words from id X into id X+1, and NEVER shift subsequent translations up or down by 1 id.',
            '- Keep translations concise and natural for on-screen subtitle reading (no notes, no markdown, no hallucinated pet names).',
            '- Keep technical terms, software/brand names, and domain vocabulary accurate for the video topic.',
            dubbingMode
                ? `- Voice dubbing timing (isochronous): each item includes its spoken window "d" in seconds. Phrase translations in crisp, natural spoken ${targetLangName} keeping character length strictly within ~16-17 * d characters (never 25-35 chars/sec bloated literal phrasing!) so dubbing finishes on-time without rushing or falling behind the speaker; trim wordy filler ("konusunda", "bir şekilde", "olduğunda hemfikiriz") while preserving complete meaning.`
                : '',
            includeDubPhonetics
                ? '- Spoken TTS phonetic field "p" (hidden Turkish dubbing pronunciation ONLY — subtitles ALWAYS display "t"): keep "t" in normal standard spelling. NEVER omit "p" when "t" contains ANY foreign/English words, person/character names (e.g. "Simon"->"Saymın", "Matthew McConaughey"->"Metyu Mıkonahi", "Brad Bird"->"Bred Börd", "Jedi"->"Ceday"), cities/places ("Vancouver"->"Venkuvır", "Hawaii"->"Havayi"), movie/game/show titles even if short ("Ray Gun"->"Rey Gan", "Top Gun"->"Tap Gan", "God of War"->"Gad of Vor", "Star Wars"->"Star Vors"), brands/software ("CorelDRAW"->"Korel Dro", "PlayStation"->"Pleysteyşın"), or acronyms ("CGI"->"si ci ay", "CG"->"si ci", "VFX"->"vi ef eks"). Set "p" to the full Turkish sentence with EVERY foreign token respelled using ONLY plain Turkish alphabet letters (a-z, ç, ğ, ı, i, ö, ş, ü — NEVER use non-Latin scripts or accent marks, never drop vowels like "Betlstar", keep spelling identical across lines, keep numbers as digits, keep Turkish words intact). Omit "p" or set "" ONLY when "t" is 100% native Turkish words with zero foreign names, cities, brands, or acronyms.'
                : '',
            includeSpeakerTags
                ? '- Speaker tag field "s": assign the matching speaker tag ("M1".."M5" for male, "F1".."F5" for female, "S1".."S5" ONLY when gender is not textually confirmed) to every line. CRITICAL GENDER & CONTINUITY RULES: (1) Scan ALL items in this batch (and nextContext) BEFORE choosing tags: if an initially unnamed challenger/student/caller states or answers their name later in the dialogue (e.g. "What is your name? Jean."), assign that exact person\'s tag (e.g. F1=Jean) starting from their VERY FIRST line in item 1 — NEVER invent a separate placeholder tag for their earlier lines! (2) NEVER assume an unnamed student, debater, audience questioner, or caller is male ("M2=Male Student"): whenever a speaker\'s gender is not explicitly clear from their name, pronouns, or title/description, you MUST use "S1".."S5" (e.g. "S1=College Student (challenger, gender unconfirmed)"). (3) Give EACH distinct named host, co-host, and guest their own separate tag — NEVER collapse multiple co-hosts under one tag, and keep the exact same tag for the same person across turns. NEVER put bare tags like [M1] inside "t".'
                : '',
            allowMultiTurnSplit
                ? '- Multi-speaker intra-cue split: whenever a SINGLE input item contains 2+ different speakers talking back-to-back — even in unpunctuated YouTube auto-captions without hyphens or punctuation (e.g. an interruption "hold on", echoed counter-question "than a professor? who are you?", or question -> immediate reply like "What is your name? Jean." inside one cue) — split EVERY speaker turn inside "t" (and matching turns inside "p" if "p" is non-empty) starting from index 0 with exact markers `[S:<tag>] ` on EVERY turn including the very first turn, e.g. `"[S:M2] Adın ne? [S:F1] Jean. [S:M2] Peki..."` or `"[S:M1] Bir profesörden ne farkı var? [S:F1] Kimsin ki sen?"`, and set "s" to the first turn tag. NEVER leave untagged text before the first `[S:...]` marker and NEVER drop short questions or 1-word replies. Do NOT use `[S:...]` on single-speaker cues.'
                : '',
            includeSportsSkip
                ? '- First verify from the video title, channel, description, and dialogue whether this video is actually about a sports match (football/basketball/etc.). ONLY if it truly is a sports match video AND a line is spoken by a background TV broadcast commentator / play-by-play announcer (NOT the YouTuber/host reacting), still translate "t" normally for subtitles, but set "s" to "SKIP" so dubbing stays silent. If this is NOT a sports match video, NEVER use "SKIP".'
                : '',
            requestRoster
                ? (includeDubPhonetics
                    ? '- Also include ONE metadata item first with id -1 listing ALL identified speakers separately in compact form, giving each named co-host and guest a distinct tag (NEVER lump co-hosts together as one "Host") AND a brief English age/vocal timbre note in parentheses when inferable (e.g. "M1=Alex (30s upbeat); M2=Darth Vader (very deep heavy bass); F1=Leia (20s youthful sweet)"), {"id": -1, "t": "...", "s": "", "p": ""} (under 240 chars).'
                    : '- Also include ONE metadata item first with id -1 listing ALL identified speakers separately in compact form, giving each named co-host and guest a distinct tag (NEVER lump co-hosts together as one "Host") AND a brief English age/vocal timbre note in parentheses when inferable (e.g. "M1=Alex (30s upbeat); M2=Darth Vader (very deep heavy bass); F1=Leia (20s youthful sweet)"), {"id": -1, "t": "...", "s": ""} (under 240 chars).')
                : '',
            `- Return ONLY a valid JSON array: ${returnShapeDesc}.`
        ].filter(Boolean);

        const userLines = [];
        if (Array.isArray(prevContext) && prevContext.length > 0) {
            userLines.push(`Previous context (do NOT include in output): ${prevContext.join(' | ')}`);
        }
        if (Array.isArray(nextContext) && nextContext.length > 0) {
            userLines.push(`Following context (do NOT include in output): ${nextContext.join(' | ')}`);
        }
        userLines.push('Translate this JSON array:');
        userLines.push(JSON.stringify(cues.map(c => {
            if (dubbingMode && Number.isFinite(c.d) && c.d > 0) {
                return { id: c.id, t: c.t, d: c.d };
            }
            return { id: c.id, t: c.t };
        })));

        const generationConfig = {
            temperature: 0.2,
            responseMimeType: 'application/json'
        };
        if (includeSpeakerTags || includeDubPhonetics) {
            const props = {
                id: { type: 'INTEGER' },
                t: { type: 'STRING' }
            };
            // Keep only id and t required so pure-Turkish lines omit empty "p" (cuts output tokens ~35% & prevents truncation)
            const req = ['id', 't'];
            if (includeSpeakerTags) {
                props.s = { type: 'STRING' };
            }
            if (includeDubPhonetics) {
                props.p = { type: 'STRING' };
            }
            generationConfig.responseSchema = {
                type: 'ARRAY',
                items: {
                    type: 'OBJECT',
                    properties: props,
                    required: req
                }
            };
        }

        if (!generationConfig.responseSchema) {
            generationConfig.responseSchema = {
                type: 'ARRAY',
                items: {
                    type: 'OBJECT',
                    properties: { id: { type: 'INTEGER' }, t: { type: 'STRING' } },
                    required: ['id', 't']
                }
            };
        }
        return {
            systemInstruction: { parts: [{ text: sysLines.join('\n') }] },
            contents: [{ role: 'user', parts: [{ text: userLines.join('\n') }] }],
            generationConfig
        };
    }

    async function handleTranslateBatch(msg) {
        const keyPool = Array.isArray(msg && msg.apiKeys) && msg.apiKeys.length > 0
            ? normalizeKeyPool(msg.apiKeys)
            : normalizeKeyPool(msg && msg.apiKey, msg && msg.backupKeys);
        const model = String((msg && msg.model) || DEFAULT_AI_MODEL).trim();
        const targetLangName = String((msg && msg.targetLangName) || 'English').trim();
        const targetLangCode = String((msg && msg.targetLangCode) || '').trim().toLowerCase();
        const videoTitle = String((msg && msg.videoTitle) || '').slice(0, 140);
        const channelName = String((msg && msg.channelName) || '').slice(0, 80);
        const includeSpeakerTags = Boolean(msg && msg.includeSpeakerTags);
        const includeSportsSkip = Boolean(includeSpeakerTags && msg && msg.includeSportsSkip);
        const speakerCountMode = (msg && msg.speakerCountMode === 'single') ? 'single' : 'multi';
        const dubbingMode = Boolean(msg && msg.dubbingMode);
        const includeDubPhonetics = Boolean(dubbingMode && !(msg && msg.skipDubPhonetics) && (targetLangCode === 'tr' || /turkish/i.test(targetLangName)));
        const videoDescription = includeSpeakerTags ? String((msg && msg.videoDescription) || '').slice(0, 380) : '';
        const speakerRoster = includeSpeakerTags ? sanitizeRosterString(msg && msg.speakerRoster) : '';
        const requestRoster = Boolean(includeSpeakerTags && msg && msg.requestRoster);
        const promptOpts = includeSpeakerTags
            ? { includeSpeakerTags: true, includeSportsSkip, speakerCountMode, dubbingMode, includeDubPhonetics, videoDescription, speakerRoster, requestRoster }
            : (dubbingMode ? { dubbingMode: true, includeDubPhonetics } : {});
        const cues = Array.isArray(msg && msg.cues) ? msg.cues : [];
        const prevContext = Array.isArray(msg && msg.prevContext) ? msg.prevContext : [];
        const nextContext = Array.isArray(msg && msg.nextContext) ? msg.nextContext : [];

        const requestSettings = await resolveAiSettingsForRequest(msg, keyPool, model, msg && msg.provider);
        if (!hasAnyConfiguredKey(requestSettings) && keyPool.length === 0) {
            return { ok: false, code: 'invalid_key', message: 'API key is missing', attemptedKeys: [], usage: getUsageSnapshot() };
        }
        if (cues.length === 0) {
            return { ok: true, translations: {}, speakerTags: {}, spokenTexts: {}, speakerRoster: '', latencyMs: 0, usage: getUsageSnapshot() };
        }

        let extractedRoster = '';
        const collectItems = (arr, translations, speakerTags, spokenTexts) => {
            for (const item of arr) {
                if (item && (typeof item.id === 'number' || typeof item.id === 'string') && typeof item.t === 'string') {
                    const numId = Number(item.id);
                    if (includeSpeakerTags && numId === -1) {
                        const r = sanitizeRosterString(item.t);
                        if (r) extractedRoster = r;
                        continue;
                    }
                    let rawStr = includeSpeakerTags
                        ? item.t.replace(INLINE_TAG_LEAK_RE, '').trim()
                        : item.t.trim();
                    let turnMarkerMatches = rawStr.match(INLINE_TURN_MARKER_GLOBAL_RE) || [];
                    // Leading spoken text before the first inline [S:...] marker (whether 1 or 2+ markers
                    // follow, e.g. "Adın ne? [S:F1] Jean. [S:M1] ...") is ALWAYS a real speaker turn:
                    // prefix the item's own speaker tag so the leading question/clause is never dropped.
                    let prefixedLeadingOwnTag = '';
                    if (includeSpeakerTags && speakerCountMode === 'multi' && turnMarkerMatches.length >= 1 && rawStr.indexOf(turnMarkerMatches[0]) > 2) {
                        const ownTagRaw = item.s !== undefined ? item.s : (item.speaker !== undefined ? item.speaker : item.tag);
                        const ownTag = normalizeSpeakerTagFromModel(ownTagRaw, includeSportsSkip);
                        if (ownTag && /^[MFS][1-8]$/.test(ownTag)) {
                            rawStr = `[S:${ownTag}] ${rawStr}`;
                            prefixedLeadingOwnTag = ownTag;
                            turnMarkerMatches = rawStr.match(INLINE_TURN_MARKER_GLOBAL_RE) || [];
                        }
                    }
                    const normTurnTag = (tTag) => {
                        const up = String(tTag).toUpperCase();
                        return up.length === 1 ? `${up}1` : up;
                    };
                    const keepMultiTurnMarkup = Boolean(includeSpeakerTags && speakerCountMode === 'multi' && turnMarkerMatches.length >= 2);
                    let rescuedInlineTag = '';
                    if (!keepMultiTurnMarkup && turnMarkerMatches.length === 1) {
                        const mFirst = /\[S:([MFS][1-8]?)\]/i.exec(turnMarkerMatches[0]);
                        if (mFirst) rescuedInlineTag = normTurnTag(mFirst[1]);
                    }
                    const cleanedText = keepMultiTurnMarkup
                        ? rawStr.replace(INLINE_TURN_MARKER_GLOBAL_RE, (_m, tTag) => `[S:${normTurnTag(tTag)}] `).replace(/\s+/g, ' ').trim()
                        : rawStr.replace(INLINE_TURN_MARKER_GLOBAL_RE, '').replace(/\s+/g, ' ').trim();
                    if (Number.isFinite(numId) && numId >= 0 && cleanedText) {
                        translations[numId] = cleanedText;
                        if (includeSpeakerTags) {
                            const rawTag = item.s !== undefined ? item.s : (item.speaker !== undefined ? item.speaker : item.tag);
                            const tag = normalizeSpeakerTagFromModel(rawTag, includeSportsSkip) || rescuedInlineTag;
                            if (tag) speakerTags[numId] = tag;
                        }
                        if (includeDubPhonetics && typeof item.p === 'string') {
                            let pSan = sanitizePhoneticFieldText(item.p);
                            if (prefixedLeadingOwnTag && keepMultiTurnMarkup) {
                                const pMatches = pSan.match(INLINE_TURN_MARKER_GLOBAL_RE) || [];
                                if (pMatches.length >= 1 && pSan.indexOf(pMatches[0]) > 2) {
                                    pSan = `[S:${prefixedLeadingOwnTag}] ${pSan}`;
                                }
                            }
                            const cleanedP = keepMultiTurnMarkup
                                ? pSan.replace(INLINE_TURN_MARKER_GLOBAL_RE, (_m, tTag) => `[S:${normTurnTag(tTag)}] `).replace(/\s+/g, ' ').trim()
                                : pSan.replace(INLINE_TURN_MARKER_GLOBAL_RE, '').replace(/\s+/g, ' ').trim();
                            if (
                                cleanedP &&
                                cleanedP !== cleanedText &&
                                !NON_LATIN_TTS_RE.test(cleanedP) &&
                                cleanedP.length >= Math.max(2, Math.floor(cleanedText.length * 0.45)) &&
                                cleanedP.length <= Math.max(56, Math.ceil(cleanedText.length * 2.8))
                            ) {
                                spokenTexts[numId] = cleanedP;
                            }
                        }
                    }
                }
            }
        };

        try {
            const payload = buildBatchPromptPayload(cues, targetLangName, videoTitle, prevContext, nextContext, channelName, promptOpts);
            const debugPrompt = {
                system: (payload && payload.systemInstruction && payload.systemInstruction.parts && payload.systemInstruction.parts[0] && payload.systemInstruction.parts[0].text) || '',
                user: (payload && payload.contents && payload.contents[0] && payload.contents[0].parts && payload.contents[0].parts[0] && payload.contents[0].parts[0].text) || ''
            };
            let effectiveModel = normalizeAiModelId(model, requestSettings.aiActiveProvider);
            let first = await callGeminiWithFailover(keyPool, effectiveModel, payload, { settings: requestSettings });
            let fallbackMeta = first.fallbackFromModel ? {
                fallbackFromModel: first.fallbackFromModel,
                fallbackReason: first.fallbackReason,
                fallbackStatus: first.fallbackStatus,
                fallbackDetail: first.fallbackDetail,
                fallbackReasonLabel: first.fallbackReasonLabel
            } : null;
            if (first.fallbackFromProvider) {
                if (fallbackMeta) fallbackMeta.fallbackFromProvider = first.fallbackFromProvider;
                else fallbackMeta = { fallbackFromProvider: first.fallbackFromProvider };
            }
            if (first.ok && first.model) effectiveModel = first.model;

            if (!first.ok) return { ...first, model: effectiveModel, debugPrompt };

            const attemptedKeys = Array.isArray(first.attemptedKeys) ? first.attemptedKeys.slice() : [];
            const rawText = first.text || extractTextFromResponse(first.data);
            const arr = parseTranslationArray(rawText);
            if (!arr) {
                const finishReason = (first.data && first.data.choices && first.data.choices[0] && first.data.choices[0].finish_reason)
                    || (first.data && first.data.candidates && first.data.candidates[0] && first.data.candidates[0].finishReason);
                const blockReason = first.data && first.data.promptFeedback && first.data.promptFeedback.blockReason;
                if (blockReason || finishReason === 'content_filter' || finishReason === 'SAFETY' || finishReason === 'RECITATION' || finishReason === 'PROHIBITED_CONTENT') {
                    return { ok: false, code: 'content_blocked', model: effectiveModel, ...(fallbackMeta || {}), usedKeyIndex: first.usedKeyIndex, usedKeyTail: first.usedKeyTail, attemptedKeys, usage: first.usage, debugPrompt, debugRawOutput: rawText || '', message: `OpenCode Go response filtered (${blockReason || finishReason})` };
                }
                return { ok: false, code: 'parse_error', model: effectiveModel, ...(fallbackMeta || {}), usedKeyIndex: first.usedKeyIndex, usedKeyTail: first.usedKeyTail, attemptedKeys, usage: first.usage, debugPrompt, debugRawOutput: rawText || '', message: 'Model did not return valid JSON array' };
            }

            const translations = {};
            const speakerTags = {};
            const spokenTexts = {};
            collectItems(arr, translations, speakerTags, spokenTexts);

            // Deterministic off-by-one shift detector & auto-repair:
            // On long unpunctuated auto-caption arrays, flash-lite can merge two mid-sentence items and shift
            // all subsequent translations by ±1 cue ID (putting cue i+1's numbers/names onto cue i).
            const extractCueAnchorChecks = (srcText) => {
                const raw = String(srcText || '');
                const checks = [];
                const seen = new Set();
                const addCheck = (key, srcRe, trRe) => {
                    if (seen.has(key)) return;
                    seen.add(key);
                    checks.push({ key, srcRe, trRe });
                };
                const nums = raw.match(/\b\d+\b/g) || [];
                for (let nIdx = 0; nIdx < nums.length; nIdx += 1) {
                    const num = nums[nIdx];
                    const esc = num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const re = new RegExp(`(?:^|[^0-9])${esc}(?:$|[^0-9])`, 'i');
                    addCheck(`num:${num}`, re, re);
                }
                const acr = raw.match(/\b(?:TV|LGBTQ|LGBT|FBI|CIA|NATO|EU|UN|TikTok|YouTube|Instagram|Congress)\b/gi) || [];
                for (let aIdx = 0; aIdx < acr.length; aIdx += 1) {
                    const tok = acr[aIdx].toUpperCase();
                    if (tok === 'CONGRESS') {
                        addCheck('stem:congress', /\bcongress\b/i, /\b(?:congress|kongre|congreso|congrès|kongress)/i);
                    } else if (tok === 'LGBTQ' || tok === 'LGBT') {
                        addCheck('acr:lgbt', /\blgbtq?\b/i, /\blgbt/i);
                    } else {
                        const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        addCheck(`acr:${tok}`, new RegExp(`\\b${esc}\\b`, 'i'), new RegExp(`\\b${esc}\\b`, 'i'));
                    }
                }
                const propMatches = raw.slice(1).match(/\b[A-Z][a-z]{3,}\b/g) || [];
                const stopProp = new Set(['That', 'This', 'What', 'When', 'Where', 'Which', 'There', 'They', 'Then', 'Well', 'Thank', 'Here', 'Just', 'Look', 'Wait', 'Hold', 'Next', 'Western']);
                for (let pIdx = 0; pIdx < propMatches.length; pIdx += 1) {
                    const prop = propMatches[pIdx];
                    if (stopProp.has(prop)) continue;
                    const stem = prop.slice(0, Math.min(prop.length, 5)).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    if (stem.length >= 4) {
                        addCheck(`prop:${stem}`, new RegExp(`\\b${stem}`, 'i'), new RegExp(`\\b${stem}`, 'i'));
                    }
                }
                return checks;
            };
            const detectShiftedStartIndex = () => {
                if (cues.length < 5) return -1;
                const cueAnchors = cues.map((c) => extractCueAnchorChecks(c && c.t));
                const pulledEarlyHits = [];
                const pushedLateHits = [];
                for (let i = 0; i < cues.length; i += 1) {
                    const trCur = String(translations[cues[i].id] || '');
                    if (!trCur) continue;
                    const curSrc = String(cues[i].t || '');
                    const prevSrc = i > 0 ? String(cues[i - 1].t || '') : '';
                    const nextSrc = i + 1 < cues.length ? String(cues[i + 1].t || '') : '';
                    if (i + 1 < cues.length) {
                        const nextAnchors = cueAnchors[i + 1];
                        for (let a = 0; a < nextAnchors.length; a += 1) {
                            const chk = nextAnchors[a];
                            if (!chk.srcRe.test(curSrc) && !chk.srcRe.test(prevSrc) && chk.trRe.test(trCur)) {
                                const trNext = String(translations[cues[i + 1].id] || '');
                                const next2Src = i + 2 < cues.length ? String(cues[i + 2].t || '') : '';
                                if (!trNext || !chk.trRe.test(trNext) || chk.srcRe.test(next2Src)) {
                                    pulledEarlyHits.push(i);
                                    break;
                                }
                            }
                        }
                    }
                    if (i > 0) {
                        const prevAnchors = cueAnchors[i - 1];
                        for (let a = 0; a < prevAnchors.length; a += 1) {
                            const chk = prevAnchors[a];
                            if (!chk.srcRe.test(curSrc) && !chk.srcRe.test(nextSrc) && chk.trRe.test(trCur)) {
                                const trPrev = String(translations[cues[i - 1].id] || '');
                                const prev2Src = i >= 2 ? String(cues[i - 2].t || '') : '';
                                if (!trPrev || !chk.trRe.test(trPrev) || chk.srcRe.test(prev2Src)) {
                                    pushedLateHits.push(i - 1);
                                    break;
                                }
                            }
                        }
                    }
                }
                if (pulledEarlyHits.length >= 2) return Math.max(0, pulledEarlyHits[0] - 4);
                if (pushedLateHits.length >= 2) return Math.max(0, pushedLateHits[0] - 2);
                return -1;
            };

            // If a small subset of IDs were dropped OR an off-by-one cue shift occurred and pool headroom remains, repair cleanly
            let debugRetryPrompt = null;
            let debugRetryRawOutput = '';
            let shiftRepairedFromId = null;
            const shiftedStartIdx = detectShiftedStartIndex();
            const snap = getPoolUsageSnapshot(keyPool, Date.now(), effectiveModel);
            if (shiftedStartIdx >= 0 && snap.waitMs === 0 && !snap.dailyExhausted) {
                const repairSlice = cues.slice(shiftedStartIdx);
                shiftRepairedFromId = repairSlice[0] ? repairSlice[0].id : null;
                const REPAIR_CHUNK = 10;
                const repairRawParts = [];
                for (let rPos = 0; rPos < repairSlice.length; rPos += REPAIR_CHUNK) {
                    const chunkCues = repairSlice.slice(rPos, rPos + REPAIR_CHUNK);
                    const absStart = shiftedStartIdx + rPos;
                    const chunkPrev = absStart > 0
                        ? cues.slice(Math.max(0, absStart - 2), absStart).map((c) => String(c.t || '').replace(/\n/g, ' '))
                        : prevContext;
                    const absEnd = absStart + chunkCues.length;
                    const chunkNext = absEnd < cues.length
                        ? cues.slice(absEnd, Math.min(cues.length, absEnd + 2)).map((c) => String(c.t || '').replace(/\n/g, ' '))
                        : nextContext;
                    const chunkOpts = { ...promptOpts, requestRoster: false };
                    const chunkPayload = buildBatchPromptPayload(chunkCues, targetLangName, videoTitle, chunkPrev, chunkNext, channelName, chunkOpts);
                    if (!debugRetryPrompt) {
                        debugRetryPrompt = {
                            system: (chunkPayload && chunkPayload.systemInstruction && chunkPayload.systemInstruction.parts && chunkPayload.systemInstruction.parts[0] && chunkPayload.systemInstruction.parts[0].text) || '',
                            user: (chunkPayload && chunkPayload.contents && chunkPayload.contents[0] && chunkPayload.contents[0].parts && chunkPayload.contents[0].parts[0] && chunkPayload.contents[0].parts[0].text) || ''
                        };
                    }
                    const chunkRes = await callGeminiWithFailover(keyPool, effectiveModel, chunkPayload, { settings: requestSettings });
                    if (Array.isArray(chunkRes && chunkRes.attemptedKeys)) {
                        attemptedKeys.push(...chunkRes.attemptedKeys);
                    }
                    if (chunkRes && chunkRes.ok) {
                        const cRaw = chunkRes.text || extractTextFromResponse(chunkRes.data) || '';
                        repairRawParts.push(cRaw);
                        const cArr = parseTranslationArray(cRaw);
                        if (cArr) {
                            collectItems(cArr, translations, speakerTags, spokenTexts);
                        }
                    } else {
                        break;
                    }
                }
                debugRetryRawOutput = repairRawParts.join('\n---\n');
            }

            const missing = cues.filter(c => !(c.id in translations));
            const snapMissing = getPoolUsageSnapshot(keyPool, Date.now(), effectiveModel);
            if (missing.length > 0 && missing.length <= Math.max(8, Math.floor(cues.length * 0.25)) && snapMissing.waitMs === 0 && !snapMissing.dailyExhausted) {
                const retryPayload = buildBatchPromptPayload(missing, targetLangName, videoTitle, prevContext, nextContext, channelName, { ...promptOpts, requestRoster: false });
                if (!debugRetryPrompt) {
                    debugRetryPrompt = {
                        system: (retryPayload && retryPayload.systemInstruction && retryPayload.systemInstruction.parts && retryPayload.systemInstruction.parts[0] && retryPayload.systemInstruction.parts[0].text) || '',
                        user: (retryPayload && retryPayload.contents && retryPayload.contents[0] && retryPayload.contents[0].parts && retryPayload.contents[0].parts[0] && retryPayload.contents[0].parts[0].text) || ''
                    };
                }
                const retry = await callGeminiWithFailover(keyPool, effectiveModel, retryPayload, { settings: requestSettings });
                if (Array.isArray(retry && retry.attemptedKeys)) {
                    attemptedKeys.push(...retry.attemptedKeys);
                }
                if (retry.ok) {
                    const mRaw = retry.text || extractTextFromResponse(retry.data) || '';
                    debugRetryRawOutput = debugRetryRawOutput ? `${debugRetryRawOutput}\n---\n${mRaw}` : mRaw;
                    const retryArr = parseTranslationArray(mRaw);
                    if (retryArr) {
                        collectItems(retryArr, translations, speakerTags, spokenTexts);
                    }
                }
            }

            return {
                ok: true,
                providerId: first.providerId,
                providerLabel: first.providerLabel,
                model: effectiveModel,
                ...(fallbackMeta || {}),
                translations,
                speakerTags,
                spokenTexts,
                speakerRoster: extractedRoster,
                latencyMs: first.elapsedMs,
                usedKeyIndex: first.usedKeyIndex,
                usedKeyTail: first.usedKeyTail,
                attemptedKeys,
                matchedCount: cues.filter(c => c.id in translations).length,
                totalCount: cues.length,
                usage: getPoolUsageSnapshot(keyPool, Date.now(), effectiveModel),
                debugPrompt,
                debugRawOutput: rawText || '',
                ...(shiftRepairedFromId !== null ? { shiftRepairedFromId } : {}),
                ...(debugRetryPrompt ? { debugRetryPrompt, debugRetryRawOutput } : {})
            };
        } catch (err) {
            return { ok: false, code: 'network', message: err && err.message ? err.message : 'Network error' };
        }
    }

    async function readConfiguredKeyFromStorage(providerId = 'opencode-go') {
        const settings = await readAiSettingsFromStorage();
        const adapter = getAiProvider(providerId) || getAiProvider('opencode-go');
        return String(getAiProviderConfig(settings, adapter.id).apiKey || '').trim();
    }

    async function handleGetUsage(msg) {
        const providerId = getAiProvider(msg && msg.provider) ? msg.provider : 'opencode-go';
        const adapter = getAiProvider(providerId);
        const settings = await readAiSettingsFromStorage();
        let apiKey = String((msg && (msg.apiKey || (Array.isArray(msg.apiKeys) && msg.apiKeys[0]))) || '').trim();
        if (!apiKey) apiKey = String(getAiProviderConfig(settings, providerId).apiKey || '').trim();
        const targetModel = normalizeAiModelId(msg && msg.model, providerId);
        if (!apiKey) return { ok: false, provider: providerId, code: 'invalid_key', model: targetModel, message: 'API key is missing' };
        if (!adapter.getUsage) return { ok: true, provider: providerId, model: targetModel, usage: null };
        const res = await adapter.getUsage(apiKey);
        if (!res.ok) return { ...res, provider: providerId, model: targetModel };
        return { ok: true, provider: providerId, model: targetModel, usage: res.usage, latencyMs: res.elapsedMs };
    }

    async function handleListModels(msg) {
        const providerId = getAiProvider(msg && msg.provider) ? msg.provider : 'opencode-go';
        const adapter = getAiProvider(providerId);
        let apiKey = String((msg && msg.apiKey) || '').trim();
        if (!apiKey) apiKey = await readConfiguredKeyFromStorage(providerId);
        const models = await adapter.listModels({ apiKey, force: Boolean(msg && msg.force) });
        return {
            ok: true,
            provider: providerId,
            providerLabel: adapter.label,
            models,
            defaultModel: adapter.defaultModel,
            fallbackModel: adapter.fallbackModel
        };
    }

    function resetUsageForTesting() {
        OpenCodeGo.resetSessionForTests();
        geminiModelCache = null;
    }

    const DUB_OFFSCREEN_PATH = 'tts-offscreen.html';
    const DUB_IDLE_UNLOAD_MS = 15 * 60 * 1000;
    const DUB_IDLE_UNLOAD_PERF_MS = 5 * 60 * 1000;
    const DUB_IDLE_UNLOAD_LIVE_MS = 30 * 60 * 1000;
    const DUB_WEBGPU_STATE_KEY = 'fysDubWebGpuState';
    const DUB_SW_KEEPALIVE_INTERVAL_MS = 18000;
    const YOUTUBE_VIDEO_URL_RE = /^https:\/\/(?:www\.|m\.)?youtube\.com\/(?:watch|shorts\/|live\/)/i;
    let dubPerformanceMode = false;
    let dubLiveTranslateEnabled = false;
    let dubSettingsLoaded = false;
    let dubOffscreenPromise = null;
    let dubDisposePromise = null;
    let dubIdleTimer = null;
    let dubSwKeepAliveCount = 0;
    let dubSwKeepAliveTimer = null;
    let dubDispatchSeq = 0;
    let dubSessionEpoch = 0;
    const dubTabLatestState = new Map();
    const dubTabControlQueues = new Map();
    const activeDubTabIds = new Set();
    let claimedDubOwnerTabId = null;

    const hasOffscreenApi = Boolean(rawExtApi && rawExtApi.offscreen && typeof rawExtApi.offscreen.createDocument === 'function');
    function hasDirectOffscreenEngine() {
        return typeof globalThis.__fysDirectOffscreenDispatch === 'function';
    }
    let localTtsAssetsPromise = null;
    function detectLocalTtsAssets() {
        if (localTtsAssetsPromise) return localTtsAssetsPromise;
        localTtsAssetsPromise = (async () => {
            if (hasDirectOffscreenEngine() && !hasOffscreenApi) return false;
            if (!rawExtApi || !rawExtApi.runtime || typeof rawExtApi.runtime.getURL !== 'function' || typeof fetch !== 'function') {
                return true;
            }
            const lexUrl = String(rawExtApi.runtime.getURL('src/tr-tts-lexicon.js') || '');
            if (!/^(?:chrome|moz)-extension:\/\//i.test(lexUrl)) {
                return true;
            }
            try {
                const rLex = await fetch(lexUrl);
                if (!rLex || !rLex.ok) return false;
                const dlUrl = String(rawExtApi.runtime.getURL('src/model-downloader.js') || '');
                const rDl = await fetch(dlUrl);
                if (rDl && rDl.ok) return true;
                const cfgUrl = String(rawExtApi.runtime.getURL('tts/supertonic3/tts.json') || '');
                const rCfg = await fetch(cfgUrl);
                return Boolean(rCfg && rCfg.ok);
            } catch (_e) {
                return false;
            }
        })();
        return localTtsAssetsPromise;
    }

    function getCurrentExtVersion() {
        try {
            if (rawExtApi && rawExtApi.runtime && typeof rawExtApi.runtime.getManifest === 'function') {
                const mf = rawExtApi.runtime.getManifest();
                return (mf && mf.version) ? String(mf.version) : '';
            }
        } catch (_e) { }
        return '';
    }

    function createDefaultDubWebGpuState() {
        return {
            forceWasm: false,
            pendingProbe: false,
            crashCount: 0,
            lastCrashAt: 0,
            appVersion: getCurrentExtVersion()
        };
    }

    let dubWebGpuState = createDefaultDubWebGpuState();
    let dubWebGpuStateLoaded = false;

    const dubWebGpuStatePromise = hasExtStorage
        ? extStorageGet({ [DUB_WEBGPU_STATE_KEY]: null }).then((stored) => {
            const raw = stored && stored[DUB_WEBGPU_STATE_KEY];
            const curVer = getCurrentExtVersion();
            if (raw && typeof raw === 'object') {
                // Re-allow WebGPU probing after an extension version update
                if (curVer && raw.appVersion && raw.appVersion !== curVer) {
                    dubWebGpuState = createDefaultDubWebGpuState();
                } else {
                    dubWebGpuState = {
                        forceWasm: Boolean(raw.forceWasm),
                        pendingProbe: Boolean(raw.pendingProbe),
                        crashCount: Number(raw.crashCount) || 0,
                        lastCrashAt: Number(raw.lastCrashAt) || 0,
                        appVersion: curVer || String(raw.appVersion || '')
                    };
                }
            }
            dubWebGpuStateLoaded = true;
        }).catch(() => { dubWebGpuStateLoaded = true; })
        : Promise.resolve().then(() => { dubWebGpuStateLoaded = true; });

    async function ensureDubWebGpuStateLoaded() {
        if (!dubWebGpuStateLoaded) {
            await dubWebGpuStatePromise;
        }
        return dubWebGpuState;
    }

    async function saveDubWebGpuState(patch) {
        await ensureDubWebGpuStateLoaded();
        dubWebGpuState = {
            ...dubWebGpuState,
            ...patch,
            appVersion: getCurrentExtVersion() || dubWebGpuState.appVersion || ''
        };
        await extStorageSetAsync({ [DUB_WEBGPU_STATE_KEY]: { ...dubWebGpuState } });
        return dubWebGpuState;
    }

    function isChannelClosedErrorMessage(errOrMsg) {
        const msg = (errOrMsg && errOrMsg.message ? errOrMsg.message : String(errOrMsg || '')).toLowerCase();
        return msg.includes('message channel closed')
            || msg.includes('message port closed')
            || msg.includes('receiving end does not exist')
            || msg.includes('could not establish connection')
            || msg.includes('disconnected port');
    }

    function pingDubSwKeepAlive() {
        try {
            if (rawExtApi && rawExtApi.runtime && typeof rawExtApi.runtime.getPlatformInfo === 'function') {
                const p = rawExtApi.runtime.getPlatformInfo(() => {
                    void (rawExtApi.runtime && rawExtApi.runtime.lastError);
                });
                if (p && typeof p.catch === 'function') p.catch(() => { });
            }
        } catch (_e) { }
        hasDubOffscreenDocument().catch(() => false);
    }

    function scheduleNextDubSwKeepAlivePing() {
        if (dubSwKeepAliveCount <= 0 || dubSwKeepAliveTimer) return;
        dubSwKeepAliveTimer = setTimeout(() => {
            dubSwKeepAliveTimer = null;
            if (dubSwKeepAliveCount <= 0) return;
            pingDubSwKeepAlive();
            scheduleNextDubSwKeepAlivePing();
        }, DUB_SW_KEEPALIVE_INTERVAL_MS);
        if (dubSwKeepAliveTimer && typeof dubSwKeepAliveTimer.unref === 'function') {
            dubSwKeepAliveTimer.unref();
        }
    }

    /**
     * Keeps the MV3 Service Worker active across >30s cold ONNX/WASM initialization or downloads
     * so long offscreen responses never die mid-flight at Chromium's 30s idle ceiling.
     */
    async function withDubSwKeepAlive(workFn) {
        dubSwKeepAliveCount += 1;
        if (dubSwKeepAliveCount === 1) {
            scheduleNextDubSwKeepAlivePing();
        }
        try {
            return await workFn();
        } finally {
            dubSwKeepAliveCount = Math.max(0, dubSwKeepAliveCount - 1);
            if (dubSwKeepAliveCount === 0 && dubSwKeepAliveTimer) {
                clearTimeout(dubSwKeepAliveTimer);
                dubSwKeepAliveTimer = null;
            }
        }
    }

    function isYouTubeVideoUrl(url) {
        return YOUTUBE_VIDEO_URL_RE.test(String(url || ''));
    }

    /**
     * Queries all currently open tab IDs without requiring the broad `tabs` permission.
     */
    function queryAllOpenTabIds() {
        return new Promise((resolve) => {
            if (!rawExtApi || !rawExtApi.tabs || typeof rawExtApi.tabs.query !== 'function') {
                resolve(null);
                return;
            }
            try {
                let settled = false;
                const done = (tabs) => {
                    if (settled) return;
                    settled = true;
                    if (!Array.isArray(tabs)) {
                        resolve(null);
                        return;
                    }
                    const ids = new Set();
                    for (let i = 0; i < tabs.length; i += 1) {
                        const t = tabs[i];
                        if (t && typeof t.id === 'number') ids.add(t.id);
                    }
                    resolve(ids);
                };
                const maybePromise = rawExtApi.tabs.query({}, (tabs) => {
                    if (globalThis.chrome && globalThis.chrome.runtime && globalThis.chrome.runtime.lastError) {
                        done(null);
                        return;
                    }
                    done(tabs);
                });
                if (maybePromise && typeof maybePromise.then === 'function') {
                    maybePromise.then(done).catch(() => done(null));
                }
            } catch (_e) {
                resolve(null);
            }
        });
    }

    /**
     * Releases Live audio PCM cache and closes the offscreen renderer process immediately
     * when no active dubbing tab remains open.
     */
    async function reclaimDubResourcesForTab(tabId) {
        if (typeof tabId === 'number') {
            dubTabLatestState.delete(tabId);
            activeDubTabIds.delete(tabId);
            if (claimedDubOwnerTabId === tabId) claimedDubOwnerTabId = null;
        }
        if (!rawExtApi || !rawExtApi.offscreen || !(await hasDubOffscreenDocument())) {
            return { ok: true, closed: false };
        }
        const openTabIds = await queryAllOpenTabIds();
        if (openTabIds instanceof Set) {
            for (const trackedId of Array.from(activeDubTabIds)) {
                if (!openTabIds.has(trackedId)) {
                    activeDubTabIds.delete(trackedId);
                    dubTabLatestState.delete(trackedId);
                }
            }
        }
        if (activeDubTabIds.size === 0) {
            await forwardToDubOffscreen('LIVE_TRANSLATE_STOP', { clearCache: true, abortPrefetches: true }, null).catch(() => { });
            await closeDubOffscreenDocument();
            if (hasExtStorage && typeof rawExtApi.storage.local.set === 'function') {
                try { rawExtApi.storage.local.set({ voiceDubEnabled: false }); } catch (_e) { }
            }
            return { ok: true, closed: true };
        }
        return { ok: true, closed: false };
    }

    const dubSettingsPromise = hasExtStorage
        ? extStorageGet({ dubPerformanceMode: false, dubLiveTranslate: false }).then((stored) => {
            if (stored && stored.dubPerformanceMode !== undefined) {
                dubPerformanceMode = Boolean(stored.dubPerformanceMode);
            }
            if (stored && stored.dubLiveTranslate !== undefined) {
                dubLiveTranslateEnabled = Boolean(stored.dubLiveTranslate);
            }
            dubSettingsLoaded = true;
        }).catch(() => { dubSettingsLoaded = true; })
        : Promise.resolve().then(() => { dubSettingsLoaded = true; });

    function clearDubIdleUnload() {
        if (dubIdleTimer) {
            clearTimeout(dubIdleTimer);
            dubIdleTimer = null;
        }
    }

    function scheduleDubIdleUnload(delayMs) {
        if (!rawExtApi || !rawExtApi.offscreen) return;
        const scheduledEpoch = dubSessionEpoch;
        if (!Number.isFinite(delayMs) && !dubSettingsLoaded) {
            dubSettingsPromise.then(() => {
                if (scheduledEpoch === dubSessionEpoch) {
                    scheduleDubIdleUnload();
                }
            }).catch(() => { });
            return;
        }
        const effectiveDelay = Number.isFinite(delayMs)
            ? delayMs
            : (dubLiveTranslateEnabled
                ? DUB_IDLE_UNLOAD_LIVE_MS
                : (dubPerformanceMode ? DUB_IDLE_UNLOAD_PERF_MS : DUB_IDLE_UNLOAD_MS));
        clearDubIdleUnload();
        dubIdleTimer = setTimeout(async () => {
            dubIdleTimer = null;
            if (scheduledEpoch !== dubSessionEpoch) return;
            // Never wipe cached Live dubbing audio while an active YouTube dubbing tab is still open
            // (e.g. user paused and went AFK for 30+ minutes); verify tab liveness before unloading.
            if (dubLiveTranslateEnabled && activeDubTabIds.size > 0 && rawExtApi && rawExtApi.tabs && typeof rawExtApi.tabs.get === 'function') {
                let anyAlive = false;
                for (const tid of Array.from(activeDubTabIds)) {
                    const alive = await new Promise((resolve) => {
                        try {
                            const maybeP = rawExtApi.tabs.get(tid, (tabObj) => {
                                const err = rawExtApi.runtime && rawExtApi.runtime.lastError;
                                resolve(Boolean(!err && tabObj && tabObj.id === tid));
                            });
                            if (maybeP && typeof maybeP.then === 'function') {
                                maybeP.then((tabObj) => resolve(Boolean(tabObj && tabObj.id === tid))).catch(() => resolve(false));
                            }
                        } catch (_e) {
                            resolve(false);
                        }
                    });
                    if (alive) {
                        anyAlive = true;
                    } else {
                        activeDubTabIds.delete(tid);
                    }
                }
                if (anyAlive) {
                    scheduleDubIdleUnload();
                    return;
                }
            }
            if (scheduledEpoch === dubSessionEpoch) {
                await closeDubOffscreenDocument();
            }
        }, effectiveDelay);
    }

    async function hasDubOffscreenDocument() {
        if (hasDirectOffscreenEngine() && !hasOffscreenApi) return true;
        if (!rawExtApi || !rawExtApi.offscreen) return false;
        if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome.runtime && typeof globalThis.chrome.runtime.getContexts === 'function') {
            const offUrl = globalThis.chrome.runtime.getURL(DUB_OFFSCREEN_PATH);
            const ctxs = await globalThis.chrome.runtime.getContexts({
                contextTypes: ['OFFSCREEN_DOCUMENT'],
                documentUrls: [offUrl]
            });
            return Array.isArray(ctxs) && ctxs.length > 0;
        }
        if (typeof rawExtApi.offscreen.hasDocument === 'function') {
            return rawExtApi.offscreen.hasDocument();
        }
        return false;
    }

    async function closeDubOffscreenDocument(options) {
        clearDubIdleUnload();
        const keepPendingProbe = Boolean(options && options.keepPendingProbe);
        if (!keepPendingProbe) {
            await ensureDubWebGpuStateLoaded().catch(() => { });
            if (dubWebGpuState.pendingProbe) {
                await saveDubWebGpuState({ pendingProbe: false }).catch(() => { });
            }
        }
        if (!rawExtApi || !rawExtApi.offscreen || typeof rawExtApi.offscreen.closeDocument !== 'function') {
            if (hasDirectOffscreenEngine()) {
                try {
                    await globalThis.__fysDirectOffscreenDispatch({ target: 'fys-offscreen', action: 'DISPOSE' });
                } catch (_e) { }
            }
            dubTabLatestState.clear();
            dubTabControlQueues.clear();
            activeDubTabIds.clear();
            return { ok: true };
        }
        if (dubDisposePromise) return dubDisposePromise;
        const closeEpoch = ++dubSessionEpoch;

        dubDisposePromise = (async () => {
            if (dubOffscreenPromise) {
                try { await dubOffscreenPromise; } catch (e) { }
            }
            if (closeEpoch !== dubSessionEpoch) return { ok: true, aborted: true };
            if (!(await hasDubOffscreenDocument())) return { ok: true };
            try {
                await Promise.race([
                    globalThis.chrome.runtime.sendMessage({ target: 'fys-offscreen', action: 'DISPOSE' }).catch(() => { }),
                    new Promise((resolve) => setTimeout(resolve, 600))
                ]);
            } catch (e) { }
            if (closeEpoch !== dubSessionEpoch) return { ok: true, aborted: true };
            try {
                if (await hasDubOffscreenDocument()) {
                    await rawExtApi.offscreen.closeDocument();
                }
            } catch (e) { }
            dubTabLatestState.clear();
            dubTabControlQueues.clear();
            activeDubTabIds.clear();
            return { ok: true };
        })();

        try {
            return await dubDisposePromise;
        } finally {
            dubDisposePromise = null;
        }
    }

    async function ensureDubOffscreenDocument() {
        if (!rawExtApi || !rawExtApi.offscreen || typeof rawExtApi.offscreen.createDocument !== 'function') {
            return false;
        }
        if (dubDisposePromise) {
            try { await dubDisposePromise; } catch (e) { }
        }
        if (await hasDubOffscreenDocument()) return true;
        if (dubOffscreenPromise) return dubOffscreenPromise;

        dubOffscreenPromise = (async () => {
            try {
                await rawExtApi.offscreen.createDocument({
                    url: DUB_OFFSCREEN_PATH,
                    reasons: [rawExtApi.offscreen.Reason.AUDIO_PLAYBACK],
                    justification: 'Synthesize and play local Turkish EMA Lightning voiceover aligned to YouTube subtitle cues'
                });
                return true;
            } catch (err) {
                const msg = err && err.message ? err.message.toLowerCase() : '';
                if (msg.includes('single offscreen document')) return true;
                throw err;
            } finally {
                dubOffscreenPromise = null;
            }
        })();

        return dubOffscreenPromise;
    }

    async function forwardToDubOffscreen(action, msg, sender) {
        const directMode = !hasOffscreenApi && hasDirectOffscreenEngine();
        if (!hasOffscreenApi && !directMode) {
            return { ok: false, supported: false };
        }
        if (action === 'DISPOSE') {
            return closeDubOffscreenDocument();
        }
        dubSessionEpoch += 1;
        if (msg && msg.performanceMode !== undefined) {
            dubPerformanceMode = Boolean(msg.performanceMode);
        }
        if (action === 'LIVE_TRANSLATE_PREFETCH' || action === 'LIVE_TRANSLATE_PLAY' || action === 'LIVE_TRANSLATE_STOP' || action === 'LIVE_ANALYZE_SPEAKERS') {
            dubLiveTranslateEnabled = true;
        }
        if (
            action === 'PLAY' || action === 'PREFETCH' || action === 'RESUME' || action === 'PREPARE'
            || action === 'SET_VOICE' || action === 'EMBED_SPEAKERS' || action === 'CLASSIFY_GENDER'
            || action === 'MDX_PREPARE' || action === 'MDX_SEPARATE' || action === 'STOP' || action === 'PAUSE'
            || action === 'LIVE_TRANSLATE_PREFETCH' || action === 'LIVE_TRANSLATE_PLAY' || action === 'LIVE_TRANSLATE_STOP'
            || action === 'LIVE_ANALYZE_SPEAKERS'
        ) {
            scheduleDubIdleUnload();
        }

        const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : (msg && msg.tabId);
        const stateKey = tabId !== undefined ? tabId : '__global';
        const isOrderedControl = (
            action === 'PLAY' || action === 'LIVE_TRANSLATE_PLAY' || action === 'PAUSE'
            || action === 'STOP' || action === 'LIVE_TRANSLATE_STOP' || action === 'RESUME' || action === 'SET_VOICE'
        );
        let playSeq = 0;

        if (
            typeof tabId === 'number'
            && (action === 'PREPARE' || action === 'PREFETCH' || action === 'PLAY' || action === 'RESUME'
                || action === 'MDX_PREPARE' || action === 'MDX_SEPARATE'
                || action === 'LIVE_TRANSLATE_PREFETCH' || action === 'LIVE_TRANSLATE_PLAY'
                || action === 'LIVE_ANALYZE_SPEAKERS')
        ) {
            activeDubTabIds.add(tabId);
        }

        if (isOrderedControl) {
            playSeq = ++dubDispatchSeq;
            dubTabLatestState.set(stateKey, { action, seq: playSeq });
        }

        const dispatchCore = async () => {
            if (isOrderedControl) {
                const latest = dubTabLatestState.get(stateKey);
                if (latest && latest.seq !== playSeq) {
                    if (action === 'PLAY' || action === 'LIVE_TRANSLATE_PLAY' || action === 'RESUME') {
                        return { ok: false, stale: true };
                    }
                    if ((action === 'STOP' || action === 'LIVE_TRANSLATE_STOP' || action === 'PAUSE')
                        && (latest.action === 'PLAY' || latest.action === 'LIVE_TRANSLATE_PLAY' || latest.action === 'RESUME')) {
                        // Never let an older stop/pause race behind and kill a newer play/resume
                        return { ok: true, supersededByPlay: true };
                    }
                }
            }

            if (directMode) {
                if (action === 'PLAY' || action === 'LIVE_TRANSLATE_PLAY' || action === 'RESUME') {
                    const latest = dubTabLatestState.get(stateKey);
                    if (latest && latest.seq !== playSeq) {
                        return { ok: false, stale: true };
                    }
                }
            } else if (action === 'STOP' || action === 'LIVE_TRANSLATE_STOP' || action === 'LIVE_VOICE_PREVIEW_STOP' || action === 'LIVE_PRUNE_CACHE' || action === 'PAUSE' || action === 'SET_VOLUME' || action === 'SET_VOICE' || action === 'SET_PERF_MODE' || action === 'MDX_DISPOSE' || action === 'SPEAKER_DISPOSE') {
                if (dubOffscreenPromise) {
                    try { await dubOffscreenPromise; } catch (e) { }
                }
                const exists = await hasDubOffscreenDocument();
                if (!exists) return { ok: true, offscreenMissing: true };
            } else {
                const ready = await ensureDubOffscreenDocument();
                if (!ready) return { ok: false, supported: false };
                if (action === 'PLAY' || action === 'LIVE_TRANSLATE_PLAY' || action === 'RESUME') {
                    const latest = dubTabLatestState.get(stateKey);
                    if (latest && latest.seq !== playSeq) {
                        return { ok: false, stale: true };
                    }
                }
            }

            let attemptForceWasm = false;
            if (action === 'PREPARE') {
                await ensureDubWebGpuStateLoaded();
                if (dubWebGpuState.pendingProbe && !dubWebGpuState.forceWasm) {
                    // Previous PREPARE died before completion (e.g. simultaneous offscreen + SW crash): promote to WASM fallback.
                    await saveDubWebGpuState({
                        forceWasm: true,
                        pendingProbe: false,
                        crashCount: (dubWebGpuState.crashCount || 0) + 1,
                        lastCrashAt: Date.now()
                    });
                }
                attemptForceWasm = Boolean(dubWebGpuState.forceWasm || (msg && msg.forceWasm));
                if (!attemptForceWasm) {
                    await saveDubWebGpuState({ pendingProbe: true });
                }
            }

            const buildPayload = (forceWasmFlag) => ({
                target: 'fys-offscreen',
                action,
                tabId,
                text: msg && msg.text,
                cueIdx: msg && msg.cueIdx,
                targetDurationSec: msg && msg.targetDurationSec,
                playGeneration: msg && msg.playGeneration,
                keepContinuation: Boolean(msg && msg.keepContinuation),
                dubGain: msg && msg.dubGain,
                voice: msg && msg.voice,
                speakerTempo: msg && msg.speakerTempo,
                cues: msg && msg.cues,
                audioWindow: msg && msg.audioWindow,
                computeAcoustics: Boolean(msg && msg.computeAcoustics),
                inlineGenderCount: Number(msg && msg.inlineGenderCount) || 0,
                warmSpeakers: Boolean(msg && msg.warmSpeakers),
                warmGender: msg && msg.warmGender !== false,
                forceWasm: Boolean(forceWasmFlag),
                performanceMode: msg && msg.performanceMode !== undefined ? Boolean(msg.performanceMode) : dubPerformanceMode,
                genderItems: msg && msg.genderItems,
                pcmB64: msg && msg.pcmB64,
                sampleRate: msg && msg.sampleRate,
                slotIdx: msg && msg.slotIdx,
                startSec: msg && msg.startSec,
                outSamples: msg && msg.outSamples,
                segKey: msg && msg.segKey,
                segIdx: msg && msg.segIdx,
                targetLang: msg && msg.targetLang,
                targetLangName: msg && msg.targetLangName,
                sourceLangName: msg && msg.sourceLangName,
                apiKeys: msg && msg.apiKeys,
                segmentDurationSec: msg && msg.segmentDurationSec,
                maxFitDurationSec: msg && msg.maxFitDurationSec,
                startOffsetSec: msg && msg.startOffsetSec,
                startDelaySec: msg && msg.startDelaySec,
                segStartSec: msg && msg.segStartSec,
                segEndSec: msg && msg.segEndSec,
                mediaTimeSec: msg && msg.mediaTimeSec,
                sentWallMs: msg && msg.sentWallMs,
                playbackRate: msg && msg.playbackRate,
                cueOffsetSec: Number(msg && msg.cueOffsetSec) || 0,
                fullWindowSec: Number(msg && msg.fullWindowSec) || 0,
                replayAfterPause: Boolean(msg && msg.replayAfterPause),
                clearPausedClip: Boolean(msg && msg.clearPausedClip),
                forceRestart: Boolean(msg && msg.forceRestart),
                minKeepSec: msg && msg.minKeepSec,
                voiceName: msg && msg.voiceName,
                liveModel: msg && msg.liveModel,
                speakerCountMode: msg && msg.speakerCountMode,
                speakerLabel: msg && typeof msg.speakerLabel === 'string' ? String(msg.speakerLabel).slice(0, 180) : '',
                segmentBounds: Array.isArray(msg && msg.segmentBounds) ? msg.segmentBounds : undefined,
                sensitiveSpeech: Boolean(msg && msg.sensitiveSpeech),
                scriptMode: msg && typeof msg.scriptMode === 'string' ? msg.scriptMode : 'audio',
                guidedScript: msg && typeof msg.guidedScript === 'string' ? String(msg.guidedScript).slice(0, 600) : '',
                cueTextHint: msg && msg.cueTextHint ? String(msg.cueTextHint).slice(0, 260) : '',
                prevCueText: msg && msg.prevCueText ? String(msg.prevCueText).slice(0, 140) : '',
                windowStartSec: msg && msg.windowStartSec,
                needGender: msg && msg.needGender,
                expectedGender: msg && msg.expectedGender,
                expectedGenderConfidence: msg && msg.expectedGenderConfidence,
                fallbackVoiceName: msg && msg.fallbackVoiceName,
                forceRefresh: Boolean(msg && msg.forceRefresh),
                abortPrefetches: msg && msg.abortPrefetches,
                clearCache: Boolean(msg && msg.clearCache)
            });

            if (directMode) {
                return globalThis.__fysDirectOffscreenDispatch(buildPayload(attemptForceWasm));
            }
            if (action !== 'PREPARE' && action !== 'MDX_PREPARE' && action !== 'MDX_SEPARATE') {
                return globalThis.chrome.runtime.sendMessage(buildPayload(attemptForceWasm));
            }

            try {
                const resp = await globalThis.chrome.runtime.sendMessage(buildPayload(attemptForceWasm));
                if (action === 'PREPARE' && dubWebGpuState.pendingProbe) {
                    await saveDubWebGpuState({ pendingProbe: false });
                }
                return resp;
            } catch (err) {
                const offAlive = await hasDubOffscreenDocument().catch(() => false);
                const channelDied = isChannelClosedErrorMessage(err) || !offAlive;
                if (action === 'PREPARE') {
                    if (channelDied && !attemptForceWasm) {
                        await saveDubWebGpuState({
                            forceWasm: true,
                            pendingProbe: false,
                            crashCount: (dubWebGpuState.crashCount || 0) + 1,
                            lastCrashAt: Date.now()
                        });
                        await closeDubOffscreenDocument().catch(() => { });
                        if (typeof tabId === 'number') {
                            activeDubTabIds.add(tabId);
                        }
                        const retryReady = await ensureDubOffscreenDocument();
                        if (!retryReady) return { ok: false, supported: false };
                        try {
                            const retryResp = await globalThis.chrome.runtime.sendMessage(buildPayload(true));
                            if (retryResp && typeof retryResp === 'object') {
                                return { ...retryResp, webgpuRecoveredToWasm: Boolean(retryResp.ok) };
                            }
                            return retryResp;
                        } catch (retryErr) {
                            return {
                                ok: false,
                                code: 'network',
                                reason: 'webgpu_crashed',
                                message: 'Tarayıcı WebGPU/grafik süreci çöktü; CPU (WASM) yedeği de tamamlanamadı. Tekrar deneyin.'
                            };
                        }
                    }
                    if (dubWebGpuState.pendingProbe) {
                        await saveDubWebGpuState({ pendingProbe: false });
                    }
                    if (channelDied) {
                        return {
                            ok: false,
                            code: 'network',
                            reason: 'channel_closed',
                            message: 'Ses motoru başlatılırken arka plan bağlantısı kapandı. Sayfayı yenileyip tekrar deneyin.'
                        };
                    }
                    throw err;
                }
                if (channelDied) {
                    return {
                        ok: false,
                        reason: 'webgpu_crashed',
                        message: 'MDX-Net WebGPU başlatılırken tarayıcı grafik süreci çöktü; AI Vokal Silme kapatıldı.'
                    };
                }
                throw err;
            }
        };

        const needsKeepAlive = (
            action === 'PREPARE' || action === 'MDX_PREPARE'
            || action === 'EMBED_SPEAKERS' || action === 'CLASSIFY_GENDER'
            || action === 'LIVE_TRANSLATE_PREFETCH' || action === 'LIVE_TRANSLATE_PLAY'
            || action === 'LIVE_ANALYZE_SPEAKERS'
        );
        const dispatchNow = needsKeepAlive
            ? () => withDubSwKeepAlive(dispatchCore)
            : dispatchCore;

        if (!isOrderedControl) {
            return dispatchNow();
        }
        const prevQueue = dubTabControlQueues.get(stateKey) || Promise.resolve();
        const nextPromise = prevQueue.catch(() => { }).then(dispatchNow);
        // Never allow a cold multi-second LIVE_TRANSLATE_PLAY WebSocket wait to head-of-line block
        // subsequent PAUSE / STOP / RESUME control messages once dispatchNow has sent the message.
        let gateTimer = null;
        const queueGate = action === 'LIVE_TRANSLATE_PLAY'
            ? Promise.race([
                nextPromise.catch(() => { }),
                new Promise((resolve) => {
                    gateTimer = setTimeout(resolve, 120);
                    if (gateTimer && typeof gateTimer.unref === 'function') gateTimer.unref();
                })
            ]).finally(() => {
                if (gateTimer) {
                    clearTimeout(gateTimer);
                    gateTimer = null;
                }
            })
            : nextPromise;
        const tailSentinel = queueGate.then(() => {
            if (dubTabControlQueues.get(stateKey) === tailSentinel) {
                dubTabControlQueues.delete(stateKey);
            }
        }).catch(() => {
            if (dubTabControlQueues.get(stateKey) === tailSentinel) {
                dubTabControlQueues.delete(stateKey);
            }
        });
        dubTabControlQueues.set(stateKey, tailSentinel);
        return nextPromise;
    }

    async function forwardDubEventToTab(msg) {
        scheduleDubIdleUnload();
        if (typeof msg.tabId === 'number' && rawExtApi && rawExtApi.tabs && typeof rawExtApi.tabs.sendMessage === 'function') {
            try {
                await rawExtApi.tabs.sendMessage(msg.tabId, {
                    type: 'DUB_EVENT',
                    event: msg.event,
                    reason: msg.reason,
                    cueIdx: msg.cueIdx,
                    playGeneration: msg.playGeneration,
                    pct: msg.pct,
                    received: msg.received,
                    total: msg.total,
                    message: msg.message,
                    keyIndex: msg.keyIndex,
                    totalKeys: msg.totalKeys,
                    totalTokens: msg.totalTokens,
                    outputText: msg.outputText,
                    inputText: msg.inputText,
                    statusText: msg.statusText,
                    isError: Boolean(msg.isError)
                });
            } catch (e) { }
        }
        return { ok: true };
    }
    globalThis.__fysForwardDubEventToTab = forwardDubEventToTab;

    async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        try {
            const resp = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
            if (!resp || !resp.ok) return null;
            return await resp.json();
        } catch (_e) {
            return null;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    const wordLookupCache = new Map();
    const WORD_LOOKUP_CACHE_MAX = 150;

    function rememberWordLookup(cacheKey, value) {
        if (wordLookupCache.has(cacheKey)) wordLookupCache.delete(cacheKey);
        wordLookupCache.set(cacheKey, value);
        if (wordLookupCache.size > WORD_LOOKUP_CACHE_MAX) {
            const oldestKey = wordLookupCache.keys().next().value;
            if (oldestKey !== undefined) wordLookupCache.delete(oldestKey);
        }
    }

    /**
     * Free-API-only contextual word dictionary/translator (never uses Gemini API quota).
     * Uses public translate gtx endpoint + Free Dictionary API + MyMemory fallback, with LRU cache.
     */
    async function handleLookupWord(msg) {
        const word = String((msg && msg.word) || '').trim().slice(0, 64);
        const rawSrc = String((msg && msg.sourceLang) || 'auto').split('-')[0].toLowerCase() || 'auto';
        let pairTgt = String((msg && msg.targetLang) || 'tr').split('-')[0].toLowerCase() || 'tr';
        if (!word) return { ok: false, error: 'Empty word' };

        const pairSrc = (rawSrc && rawSrc !== 'auto') ? rawSrc : 'auto';
        // If clicked subtitle line is already in targetLang, translate to English (or show EN definition)
        if (pairSrc !== 'auto' && pairSrc === pairTgt) {
            pairTgt = 'en';
        }
        if (pairTgt === 'auto') pairTgt = 'en';

        const cacheKey = `${pairSrc}|${pairTgt}|${word.toLowerCase()}`;
        if (wordLookupCache.has(cacheKey)) {
            return wordLookupCache.get(cacheKey);
        }

        let translation = '';
        let definition = '';
        let partOfSpeech = '';
        let phonetic = '';
        let equivalents = [];
        let detectedSrc = pairSrc;

        // 1. Primary fast free translator + dictionary equivalents (Google Translate public gtx, ~80-140ms)
        if (!(pairSrc === 'en' && pairTgt === 'en')) {
            const gtxUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(pairSrc)}&tl=${encodeURIComponent(pairTgt)}&dt=t&dt=bd&q=${encodeURIComponent(word)}`;
            const gtx = await fetchJsonWithTimeout(gtxUrl, 4000);
            if (Array.isArray(gtx)) {
                if (Array.isArray(gtx[0])) {
                    const joined = gtx[0]
                        .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
                        .join('')
                        .trim();
                    if (joined) translation = joined;
                }
                if (typeof gtx[2] === 'string' && gtx[2]) {
                    detectedSrc = gtx[2].split('-')[0].toLowerCase();
                }
                if (Array.isArray(gtx[1]) && gtx[1][0]) {
                    const firstGroup = gtx[1][0];
                    if (typeof firstGroup[0] === 'string') partOfSpeech = firstGroup[0].trim();
                    if (Array.isArray(firstGroup[1])) {
                        equivalents = firstGroup[1]
                            .map((s) => String(s || '').trim())
                            .filter((s) => s && s.toLowerCase() !== translation.toLowerCase())
                            .slice(0, 5);
                    }
                }
            }
        }

        // 2. Fallback to MyMemory if gtx did not return a translation
        if (!translation && pairSrc !== pairTgt) {
            const mmSrc = pairSrc === 'auto' ? 'en' : pairSrc;
            const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(word)}&langpair=${encodeURIComponent(`${mmSrc}|${pairTgt}`)}`;
            const mm = await fetchJsonWithTimeout(mmUrl, 4500);
            if (mm && mm.responseData && mm.responseData.translatedText) {
                translation = String(mm.responseData.translatedText).trim();
            }
        }

        // 3. Enrich English words with Free Dictionary API definition + phonetic
        if (detectedSrc === 'en' || pairSrc === 'en' || (/^[a-zA-Z'-]+$/.test(word) && word.length >= 2)) {
            const dictUrl = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`;
            const dict = await fetchJsonWithTimeout(dictUrl, 3500);
            if (Array.isArray(dict) && dict[0]) {
                if (typeof dict[0].phonetic === 'string' && dict[0].phonetic) {
                    phonetic = dict[0].phonetic.trim();
                }
                if (Array.isArray(dict[0].meanings) && dict[0].meanings[0]) {
                    const firstMeaning = dict[0].meanings[0];
                    if (!partOfSpeech && firstMeaning.partOfSpeech) {
                        partOfSpeech = String(firstMeaning.partOfSpeech).trim();
                    }
                    if (Array.isArray(firstMeaning.definitions) && firstMeaning.definitions[0]) {
                        definition = String(firstMeaning.definitions[0].definition || '').trim();
                    }
                }
            }
        }

        if (translation || definition || equivalents.length > 0) {
            const result = {
                ok: true,
                translation: translation || (equivalents[0] || word),
                equivalents,
                partOfSpeech,
                phonetic,
                definition,
                source: definition ? 'Free Dictionary' : 'Free Translate'
            };
            rememberWordLookup(cacheKey, result);
            return result;
        }
        return { ok: false, error: 'No definition found' };
    }

    async function handleClearModelCache() {
        await saveDubWebGpuState(createDefaultDubWebGpuState()).catch(() => { });
        try {
            if (typeof caches !== 'undefined' && typeof caches.delete === 'function') {
                const deleted = await caches.delete('fys-tts-models-v1');
                await caches.delete('fys-mdx-models-v1').catch(() => false);
                return { ok: true, deleted };
            }
        } catch (_e) {
            // Ignore cache API unavailability
        }
        return { ok: false, deleted: false };
    }

    /**
     * Builds a multimodal Gemini generateContent payload combining a 16kHz mono WAV audio slice
     * with YouTube's rough auto-captions to produce Whisper-grade millisecond timestamps, clean
     * sentence/turn splits, audio-heard speaker gender/ID tags, and dubbing-ready translations.
     */
    const AUDIO_ALIGN_LANG_NAMES = {
        tr: 'Turkish', en: 'English', es: 'Spanish', de: 'German', fr: 'French',
        pt: 'Portuguese', it: 'Italian', nl: 'Dutch', ru: 'Russian', ar: 'Arabic',
        ja: 'Japanese', ko: 'Korean', zh: 'Chinese', 'zh-hans': 'Chinese',
        hi: 'Hindi', pl: 'Polish', uk: 'Ukrainian', sv: 'Swedish', id: 'Indonesian'
    };

    function resolveAudioAlignLangName(rawName, rawCode) {
        const cleanName = String(rawName || '').trim();
        if (cleanName && !/^[a-z]{2,3}(?:-[a-z]{2,4})?$/i.test(cleanName)) {
            return cleanName;
        }
        const codeFull = String(rawCode || cleanName || '').trim().toLowerCase().replace(/_/g, '-');
        const codeBase = codeFull.split('-')[0];
        return AUDIO_ALIGN_LANG_NAMES[codeFull] || AUDIO_ALIGN_LANG_NAMES[codeBase] || cleanName || 'English';
    }

    function countAudioAlignSpokenUnits(str) {
        const text = String(str || '').trim();
        if (!text) return 0;
        const cjkMatches = text.match(/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/g);
        const cjkUnits = cjkMatches ? Math.ceil(cjkMatches.length / 2) : 0;
        const nonCjk = text.replace(/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]+/g, ' ').trim();
        const spaceUnits = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
        return cjkUnits + spaceUnits;
    }

    function buildAudioAlignPromptPayload(wavB64, winStartSec, winEndSec, rawCues, targetLangName, videoTitle, channelName, opts = {}) {
        const winStart = Math.max(0, Number(winStartSec) || 0);
        const winEnd = Math.max(winStart + 0.5, Number(winEndSec) || (winStart + 38));
        const winDur = winEnd - winStart;
        const durStr = winDur.toFixed(2);
        const speakerCountMode = opts && opts.speakerCountMode === 'single' ? 'single' : 'multi';
        const includeSportsSkip = Boolean(opts && opts.includeSportsSkip);
        const includeDubPhonetics = Boolean(opts && opts.includeDubPhonetics);
        const forceFullCoverage = Boolean(opts && opts.forceFullCoverage);
        const videoDescription = String((opts && opts.videoDescription) || '').slice(0, 320);
        const speakerRoster = sanitizeRosterString(opts && opts.speakerRoster);
        const audioPrefixSec = Math.max(0, Number(opts && opts.audioPrefixSec) || 0);
        const voiceAnchors = Array.isArray(opts && opts.voiceAnchors) ? opts.voiceAnchors : [];
        const hasVoiceAnchors = audioPrefixSec > 0.25 && voiceAnchors.length > 0;
        const wavTotalDurStr = (audioPrefixSec + winDur).toFixed(2);
        const prefixStr = audioPrefixSec.toFixed(2);
        const targetStartNum = hasVoiceAnchors ? audioPrefixSec : 0;
        const targetStartStr = targetStartNum.toFixed(2);
        const targetEndNum = hasVoiceAnchors ? (audioPrefixSec + winDur) : winDur;
        const targetEndStr = targetEndNum.toFixed(2);
        const rawTargetCode = String((opts && opts.targetLangCode) || '').trim().toLowerCase().split(/[-_]/)[0];
        const effTargetLangName = resolveAudioAlignLangName(targetLangName, opts && opts.targetLangCode);
        const effSourceLangName = String((opts && opts.sourceLangName) || '').trim();
        const isTurkishTarget = rawTargetCode === 'tr' || /^turkish$/i.test(effTargetLangName);
        const isCjkTarget = rawTargetCode === 'ja' || rawTargetCode === 'zh' || /^(?:japanese|chinese)$/i.test(effTargetLangName);
        const isKoreanTarget = rawTargetCode === 'ko' || /^korean$/i.test(effTargetLangName);
        const isDenseScriptTarget = rawTargetCode === 'ar' || rawTargetCode === 'hi' || /^(?:arabic|hindi)$/i.test(effTargetLangName);
        const srcKey = isTurkishTarget ? 'en' : 'src';
        const dstKey = isTurkishTarget ? 'tr' : 'dst';
        const budgetCps = isCjkTarget ? 6 : (isKoreanTarget ? 9 : (isDenseScriptTarget ? 13 : 15));
        const quickTurnCharCap = isCjkTarget ? 10 : (isKoreanTarget ? 14 : (isDenseScriptTarget ? 19 : 22));
        const compactCues = (Array.isArray(rawCues) ? rawCues : []).map((c) => {
            const relS = Math.max(0, Math.min(winDur, (Number(c.start) || 0) - winStart));
            const relE = Math.max(relS + 0.1, Math.min(winDur, (Number(c.end) || 0) - winStart));
            return {
                s: Number((targetStartNum + relS).toFixed(2)),
                e: Number((targetStartNum + relE).toFixed(2)),
                t: String(c.text || '').replace(/\s+/g, ' ').trim()
            };
        }).filter((c) => c.t);

        const cueShape = (includeDubPhonetics && isTurkishTarget)
            ? `{"s": ${(targetStartNum + 0.19).toFixed(2)}, "e": ${(targetStartNum + 9.60).toFixed(2)}, "spk": "F1", "${srcKey}": "...", "${dstKey}": "...", "p": "..."}`
            : `{"s": ${(targetStartNum + 0.19).toFixed(2)}, "e": ${(targetStartNum + 9.60).toFixed(2)}, "spk": "F1", "${srcKey}": "...", "${dstKey}": "..."}`;

        const anchorLegend = hasVoiceAnchors
            ? voiceAnchors.map((a) => `   - ${String(a.tag || '').toUpperCase()}${a.desc ? ` (${String(a.desc).slice(0, 48)})` : ''}: listen ONLY as voice sample at [${(Number(a.startSec) || 0).toFixed(2)}s .. ${(Number(a.endSec) || 0).toFixed(2)}s]`).join('\n')
            : '';

        const promptLines = [
            `You are a Whisper-grade audio-to-subtitle timestamp aligner, acoustic speaker diarizer, and ${effTargetLangName} dubbing translator.`,
            videoTitle ? `Video title: "${videoTitle}".` : '',
            channelName ? `Channel: "${channelName}".` : '',
            videoDescription ? `Video context: "${videoDescription}".` : '',
            hasVoiceAnchors
                ? `Attached is a ${wavTotalDurStr}s 16kHz WAV audio file containing TWO sections:\n`
                  + `A) VOICE REFERENCE SAMPLES [${0.00.toFixed(2)}s .. ${prefixStr}s] — DO NOT TRANSCRIBE OR EMIT CUES FOR [${0.00.toFixed(2)}s .. ${prefixStr}s]! These are real voice recordings of previously established speakers:\n${anchorLegend}\n`
                  + `B) TARGET WINDOW [${prefixStr}s .. ${wavTotalDurStr}s] (= video time ${winStart.toFixed(2)}s .. ${winEnd.toFixed(2)}s) — TRANSCRIBE, DIARIZE & ALIGN ONLY SPEECH INSIDE [${prefixStr}s .. ${wavTotalDurStr}s]!`
                : `Attached is a ${durStr}s 16kHz audio clip where clip time 0.000s equals video time ${winStart.toFixed(2)}s.`,
            speakerRoster
                ? `Known speaker roster (COMPARE EVERY VOICE in the target window directly against the ${hasVoiceAnchors ? 'VOICE REFERENCE SAMPLES above and ' : ''}roster; REUSE the EXACT SAME TAG when the same person speaks; assign a NEW tag like M2/F2 whenever a DIFFERENT person speaks — never mislabel a new male speaker as F1 or a female speaker as M1): ${speakerRoster}`
                : '',
            'YouTube\'s rough auto-captions below provide vocabulary hints, but YouTube merges multiple speakers/sentences, drops punctuation, and drifts timestamps.',
            forceFullCoverage
                ? `MANDATORY COMPLETENESS: Your previous draft stopped early! You MUST transcribe and align EVERY SINGLE spoken sentence across the ENTIRE target window from ${targetStartStr}s all the way to ${targetEndStr}s without skipping or truncating the second half!`
                : '',
            'CRITICAL RULES:',
            '1) COMPLETE COVERAGE & WHISPER-STYLE SENTENCE/TURN SPLITTING:',
            hasVoiceAnchors
                ? `   - NEVER emit cues from the reference header [0.00s .. ${prefixStr}s]. Cover 100% of spoken speech across the ENTIRE target window [${targetStartStr}s .. ${targetEndStr}s] — NEVER stop early or drop spoken lines.`
                : `   - Cover 100% of spoken speech across the ENTIRE clip from 0.000s to ${durStr}s — NEVER stop early or drop spoken lines.`,
            `   - STRICT 1-SENTENCE-PER-CUE RULE: Put EVERY single sentence, standalone clause, question, or speaker turn in its OWN JSON cue object! NEVER put 2 sentences separated by ".", "?", "!", "。", "？", "！", or "؟" inside the same cue's "${srcKey}" field — ALWAYS split them into separate cues with each sentence's own exact audible start/end seconds!`,
            '   - Split cleanly at every speaker switch AND at every sentence boundary (. ? ! 。 ？ ！ ؟) or audible pause >= 0.25s even when YouTube omitted punctuation (separate back-to-back statements, quick self-clarifications/re-assertions like two rapid short sentences in a row, rhetorical questions, echoed replies, and short 1-word answers/tag questions like "Yeah?" or "Right?" onto their own cues).',
            '   - NEVER drop quiet, fast, overlapped, or clipped speech fragments (for example when YouTube captions cut off mid-phrase like "I\'m a" right before the next speaker cuts in, listen closely to those milliseconds in the audio and emit the complete heard phrase on its own separate cue rather than skipping it as a false start).',
            `   - Keep "${srcKey}" strictly in the ORIGINAL spoken audio language${effSourceLangName ? ` (${effSourceLangName})` : ''} in its native script (never romanize and never write ${effTargetLangName} inside "${srcKey}"), and NEVER hallucinate duplicate repeated cues from a single continuous clause unless the audio genuinely speaks those words twice.`,
            '2) MILLISECOND TIMESTAMPS:',
            `   - "s" (start) and "e" (end) MUST be in ATTACHED-WAV SECONDS (${targetStartStr} to ${targetEndStr}) pinned to the exact audible speech onset and offset of that cue in the audio.`,
            '   - Strictly monotonic and non-overlapping: next.s >= prev.e - 0.02.',
            speakerCountMode === 'multi'
                ? `3) ACOUSTIC SPEAKER DIARIZATION ("spk"): Listen strictly to the ACTUAL voice timbre, pitch, and vocal identity in the audio!${hasVoiceAnchors ? ` Compare each voice in [${targetStartStr}s .. ${targetEndStr}s] side-by-side against the reference voices in [0.00s .. ${prefixStr}s] so the same voice keeps the exact same ID.` : ''} Use "F1".."F5" ONLY for genuine female voices, "M1".."M5" ONLY for genuine male voices. Pay close attention to lower/deeper male voices vs higher/brighter female voices on every single turn (especially rapid interruptions, rhetorical questions, echoed phrases, and short 1-word replies).`
                : '3) SPEAKER TAG ("spk"): Single-speaker video mode — identify the speaker\'s actual heard gender from the audio as "F1" (female) or "M1" (male) consistently on every cue.',
            includeSportsSkip
                ? '   - ONLY if this is a sports match video and a line is spoken by a background TV broadcast commentator (NOT the reacting host), set "spk" to "SKIP".'
                : '',
            `4) ${effTargetLangName.toUpperCase()} DUBBING TRANSLATION ("${dstKey}"):`,
            `   - Translate each cue's "${srcKey}" into crisp, natural, spoken ${effTargetLangName} that fits cleanly inside ~${budgetCps} * (e - s) characters (e.g. for a quick 1.0-1.5s turn, use tight idiomatic phrasing <= ${quickTurnCharCap} chars with zero redundant filler words so spoken dubbing stays real-time without rushing).`,
            isTurkishTarget
                ? '   - Translate idioms, slang, and discourse emphasis naturally by meaning — NEVER word-for-word literally (e.g. English emphasis ", period," = "kesinlikle / hiç / o kadar", NEVER "nokta"; "schtick/stick" = "numara / rol").'
                : `   - STRICT TARGET LANGUAGE LOCK: EVERY "${dstKey}" value MUST be 100% natural spoken ${effTargetLangName} (NEVER write Turkish or any language other than ${effTargetLangName} inside "${dstKey}"). Translate idioms, slang, and discourse emphasis naturally by meaning — NEVER word-for-word literally.`,
            (includeDubPhonetics && isTurkishTarget)
                ? '   - Optional hidden Turkish TTS phonetic field "p": include ONLY when "tr" contains foreign names, brands, cities, or acronyms (plain Turkish alphabet letters a-z, ç, ğ, ı, i, ö, ş, ü), else omit or "".'
                : '',
            `5) OUTPUT FORMAT: Return ONLY valid JSON: {"roster": "F1=...; M1=...", "cues": [${cueShape}]}`,
            '',
            `YouTube rough reference captions (attached WAV seconds ${targetStartStr}..${targetEndStr}):`,
            JSON.stringify(compactCues)
        ].filter(Boolean).join('\n');

        const generationConfig = {
            temperature: 0.0,
            maxOutputTokens: 8192,
            responseMimeType: 'application/json'
        };

        return {
            contents: [{
                role: 'user',
                parts: [
                    { inlineData: { mimeType: 'audio/wav', data: wavB64 } },
                    { text: promptLines }
                ]
            }],
            generationConfig
        };
    }

    /**
     * Parses a multimodal audio-alignment JSON response (`{ roster, cues }` or array),
     * rescuing complete leading cue objects if output was truncated mid-JSON.
     */
    function parseAudioAlignResponse(text) {
        if (!text || typeof text !== 'string') return null;
        const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        if (!cleaned) return null;
        const unwrap = (val) => {
            if (Array.isArray(val)) return { roster: '', cues: val };
            if (val && typeof val === 'object') {
                const roster = sanitizeRosterString(val.roster || val.speakerRoster || '');
                const cues = Array.isArray(val.cues)
                    ? val.cues
                    : (Object.values(val).find((v) => Array.isArray(v)) || []);
                return { roster, cues };
            }
            return null;
        };
        try {
            return unwrap(JSON.parse(cleaned));
        } catch (_e) {
            const objStart = cleaned.indexOf('{');
            const objEnd = cleaned.lastIndexOf('}');
            if (objStart !== -1 && objEnd > objStart) {
                try {
                    return unwrap(JSON.parse(cleaned.slice(objStart, objEnd + 1)));
                } catch (_e2) { }
            }
            const arrStart = cleaned.indexOf('[');
            if (arrStart !== -1) {
                const salvaged = parseTranslationArray(cleaned.slice(arrStart));
                if (Array.isArray(salvaged) && salvaged.length > 0) {
                    const mRoster = /"roster"\s*:\s*"([^"]{1,480})"/.exec(cleaned);
                    return { roster: mRoster ? sanitizeRosterString(mRoster[1]) : '', cues: salvaged };
                }
            }
            return null;
        }
    }

    async function handleAudioAlignWindow(msg) {
        const alignKeys = legacyKeysFromMessage(msg);
        const alignSettings = await resolveAiSettingsForRequest(msg, alignKeys, AUDIO_ALIGN_AI_MODEL, msg && msg.provider);
        if (!hasAnyConfiguredKey(alignSettings) && alignKeys.length === 0) {
            return { ok: false, code: 'invalid_key', message: 'API key is missing' };
        }
        const wavB64 = String((msg && msg.wavB64) || '').trim();
        if (!wavB64 || wavB64.length < 256) return { ok: false, code: 'invalid_audio', message: 'Empty audio slice' };
        const targetLangCode = String((msg && msg.targetLangCode) || '').trim();
        const targetLangName = resolveAudioAlignLangName(msg && msg.targetLangName, targetLangCode);
        const sourceLangName = String((msg && msg.sourceLangName) || '').trim();
        const videoTitle = String((msg && msg.videoTitle) || '').slice(0, 140);
        const channelName = String((msg && msg.channelName) || '').slice(0, 80);
        const winStartSec = Number(msg && msg.winStartSec) || 0;
        const winEndSec = Number(msg && msg.winEndSec) || (winStartSec + 38);
        const rawCues = Array.isArray(msg && msg.rawCues) ? msg.rawCues : [];
        const requestedModel = AUDIO_ALIGN_AI_MODEL;
        const winDur = Math.max(0.5, winEndSec - winStartSec);
        const countWords = countAudioAlignSpokenUnits;
        let expectedEndRel = 0;
        let rawWordCount = 0;
        for (let i = 0; i < rawCues.length; i += 1) {
            const rc = rawCues[i];
            if (!rc) continue;
            const cS = Number(rc.start) || 0;
            const cE = Number(rc.end) || cS;
            const ov = Math.min(winEndSec, cE) - Math.max(winStartSec, cS);
            const cDur = Math.max(0.2, cE - cS);
            if (ov > 0.1) {
                expectedEndRel = Math.max(expectedEndRel, Math.min(winDur, cE - winStartSec));
                rawWordCount += Math.round(countWords(rc.text) * Math.min(1, ov / cDur));
            }
        }

        const audioPrefixSec = Math.max(0, Number(msg && msg.audioPrefixSec) || 0);
        const voiceAnchors = Array.isArray(msg && msg.voiceAnchors) ? msg.voiceAnchors : [];

        const evaluateCoverage = (cuesArr) => {
            if (!Array.isArray(cuesArr) || cuesArr.length === 0) {
                return { ok: false, maxEndRel: 0, words: 0 };
            }
            const rawStarts = cuesArr.map((it) => Number(it && (it.s !== undefined ? it.s : it.start))).filter(Number.isFinite);
            const rawEnds = cuesArr.map((it) => Number(it && (it.e !== undefined ? it.e : it.end))).filter(Number.isFinite);
            let timeBase = 0;
            if (audioPrefixSec > 0.25 && rawEnds.length > 0) {
                const maxRawEnd = Math.max(...rawEnds);
                const minRawStart = Math.min(...rawStarts);
                const beforePrefixCount = rawEnds.filter((ev) => ev <= audioPrefixSec - 0.15).length;
                const afterPrefixCount = rawStarts.length - beforePrefixCount;
                if (winStartSec >= Math.max(12, audioPrefixSec + 6) && minRawStart >= winStartSec - 1.5 && maxRawEnd > audioPrefixSec + winDur + 0.6) {
                    timeBase = winStartSec;
                } else if (afterPrefixCount > 0 && (maxRawEnd > winDur + 0.5 || afterPrefixCount >= beforePrefixCount)) {
                    timeBase = audioPrefixSec;
                } else {
                    timeBase = maxRawEnd <= winDur + 0.6 ? 0 : audioPrefixSec;
                }
            } else if (winStartSec >= 8 && rawStarts.length > 0 && rawStarts[0] > winDur * 0.65 && rawStarts.every((v) => v >= winStartSec - 1.5)) {
                timeBase = winStartSec;
            }
            let maxEndRel = 0;
            let words = 0;
            for (let i = 0; i < cuesArr.length; i += 1) {
                const it = cuesArr[i];
                if (!it || typeof it !== 'object') continue;
                const rawE = Number(it.e !== undefined ? it.e : it.end);
                const rawS = Number(it.s !== undefined ? it.s : it.start);
                if (audioPrefixSec > 0.25 && timeBase >= audioPrefixSec - 0.1 && Number.isFinite(rawE) && rawE <= audioPrefixSec - 0.15) {
                    continue;
                }
                if (Number.isFinite(rawE)) {
                    const relE = rawE - timeBase;
                    if (relE > maxEndRel) maxEndRel = relE;
                }
                if (Number.isFinite(rawS) || Number.isFinite(rawE)) {
                    const srcField = it.src !== undefined ? it.src : (it.en !== undefined ? it.en : (it.origText || it.dst || it.tr || it.text || ''));
                    words += countWords(srcField);
                }
            }
            const timeOk = winDur < 12 || expectedEndRel < 8 || maxEndRel >= (expectedEndRel - 4.8);
            const wordOk = rawWordCount < 18 || words >= Math.floor(rawWordCount * 0.62);
            return { ok: timeOk && wordOk, maxEndRel, words };
        };

        const explicitReqTimeoutMs = Math.max(0, Number(msg && msg.requestTimeoutMs) || 0);
        const timeoutMs = explicitReqTimeoutMs > 0 ? explicitReqTimeoutMs : 52000;
        const runOneAlignAttempt = async (forceFullCoverage) => {
            const payload = buildAudioAlignPromptPayload(wavB64, winStartSec, winEndSec, rawCues, targetLangName, videoTitle, channelName, {
                targetLangCode,
                sourceLangName,
                speakerCountMode: msg && msg.speakerCountMode,
                includeSportsSkip: Boolean(msg && msg.includeSportsSkip),
                includeDubPhonetics: Boolean(msg && msg.includeDubPhonetics),
                videoDescription: msg && msg.videoDescription,
                speakerRoster: msg && msg.speakerRoster,
                audioPrefixSec,
                voiceAnchors,
                forceFullCoverage,
                model: requestedModel
            });
            const res = await routeAiGenerateContent(alignSettings, payload, { timeoutMs });
            const normalized = {
                ...res,
                model: res.model || requestedModel,
                usedKeyIndex: 0,
                totalTokens: res.usageDetail ? res.usageDetail.totalTokens : (res.usage || 0),
                usage: getUsageSnapshot()
            };
            const effectiveModel = normalized.model;
            if (!normalized.ok) return { ok: false, first: normalized, effectiveModel, parsed: null, cov: { ok: false, maxEndRel: 0, words: 0 } };
            const rawText = (normalized.text || extractTextFromResponse(normalized.data)).trim();
            const parsed = parseAudioAlignResponse(rawText);
            const cov = evaluateCoverage(parsed && parsed.cues);
            return { ok: true, first: normalized, effectiveModel, parsed, cov };
        };

        try {
            const alignAttempt0StartMs = Date.now();
            let best = await runOneAlignAttempt(false);
            if (!best.ok) return { ...best.first, model: best.effectiveModel };
            const attempt0ElapsedMs = Date.now() - alignAttempt0StartMs;
            const hasUsablePartialCues = Boolean(best.parsed && Array.isArray(best.parsed.cues) && best.parsed.cues.length > 0);
            const shouldRetryCoverage = !hasUsablePartialCues || (!best.cov.ok && attempt0ElapsedMs < 16000);
            if (shouldRetryCoverage) {
                const retry = await runOneAlignAttempt(true);
                const mergedAttempts = [
                    ...(Array.isArray(best.first.attemptedKeys) ? best.first.attemptedKeys : []),
                    ...(retry.first && Array.isArray(retry.first.attemptedKeys) ? retry.first.attemptedKeys : [])
                ];
                if (retry.ok && retry.parsed && Array.isArray(retry.parsed.cues) && retry.parsed.cues.length > 0) {
                    const retryBetter = retry.cov.ok || retry.cov.maxEndRel > best.cov.maxEndRel + 2.0 || retry.cov.words > best.cov.words;
                    if (retryBetter) {
                        best = { ...retry, first: { ...retry.first, attemptedKeys: mergedAttempts } };
                    } else {
                        best.first = { ...best.first, attemptedKeys: mergedAttempts };
                    }
                } else {
                    best.first = { ...best.first, attemptedKeys: mergedAttempts };
                }
            }
            if (!best.parsed || !Array.isArray(best.parsed.cues) || best.parsed.cues.length === 0) {
                return {
                    ok: false,
                    code: 'parse_error',
                    model: best.effectiveModel,
                    usedKeyIndex: 0,
                    usedKeyTail: best.first.usedKeyTail,
                    attemptedKeys: best.first.attemptedKeys,
                    usage: best.first.usage,
                    message: 'Could not parse audio-aligned subtitle JSON'
                };
            }
            if (!best.cov.ok) {
                return {
                    ok: false,
                    code: 'incomplete_coverage',
                    model: best.effectiveModel,
                    usedKeyIndex: 0,
                    usedKeyTail: best.first.usedKeyTail,
                    attemptedKeys: best.first.attemptedKeys,
                    usage: best.first.usage,
                    message: `Audio alignment truncated early (${best.cov.maxEndRel.toFixed(1)}s/${expectedEndRel.toFixed(1)}s, ${best.cov.words}/${rawWordCount}w)`
                };
            }
            return {
                ok: true,
                providerId: best.first.providerId,
                providerLabel: best.first.providerLabel,
                model: best.effectiveModel,
                roster: best.parsed.roster || '',
                rawItems: best.parsed.cues,
                latencyMs: best.first.elapsedMs,
                usedKeyIndex: 0,
                usedKeyTail: best.first.usedKeyTail,
                attemptedKeys: best.first.attemptedKeys,
                totalTokens: best.first.totalTokens || 0,
                usage: best.first.usage
            };
        } catch (err) {
            return { ok: false, code: 'network', model: requestedModel, message: (err && err.message) || 'Audio align request failed' };
        }
    }

    function dispatchRuntimeMessage(msg, sender) {
        if (!msg || typeof msg.type !== 'string') return undefined;
        if (msg.type.startsWith('DUB_LIVE_')) return Promise.resolve({ ok: false, reason: 'unsupported' });
        if (msg.type === 'GEMINI_TEST_KEY') return handleTestKey(msg);
        if (msg.type === 'GEMINI_TRANSLATE_BATCH') return handleTranslateBatch(msg);
        if (msg.type === 'GEMINI_AUDIO_ALIGN_WINDOW') return handleAudioAlignWindow(msg);
        if (msg.type === 'GEMINI_GET_USAGE') return handleGetUsage(msg);
        if (msg.type === 'OPENCODE_GO_MODELS' || msg.type === 'AI_LIST_MODELS') return handleListModels(msg);
        if (msg.type === 'LOOKUP_WORD') return handleLookupWord(msg);
        if (msg.type === 'CLEAR_MODEL_CACHE') return handleClearModelCache();
        if (msg.type === 'DUB_GET_CAPABILITIES') {
            return detectLocalTtsAssets().then((supportsLocalTts) => ({
                ok: true,
                supportsVoiceDubbing: hasOffscreenApi || hasDirectOffscreenEngine(),
                supportsLocalTts: Boolean(supportsLocalTts)
            }));
        }
        if (msg.type === 'DUB_PREPARE') return forwardToDubOffscreen('PREPARE', msg, sender);
        if (msg.type === 'DUB_PREFETCH') return forwardToDubOffscreen('PREFETCH', msg, sender);
        if (msg.type === 'DUB_PLAY') return forwardToDubOffscreen('PLAY', msg, sender);
        if (msg.type === 'DUB_PAUSE') return forwardToDubOffscreen('PAUSE', msg, sender);
        if (msg.type === 'DUB_RESUME') return forwardToDubOffscreen('RESUME', msg, sender);
        if (msg.type === 'DUB_STOP') return forwardToDubOffscreen('STOP', msg, sender);
        if (msg.type === 'DUB_SET_VOLUME') return forwardToDubOffscreen('SET_VOLUME', msg, sender);
        if (msg.type === 'DUB_SET_VOICE') return forwardToDubOffscreen('SET_VOICE', msg, sender);
        if (msg.type === 'DUB_SET_PERF_MODE') return forwardToDubOffscreen('SET_PERF_MODE', msg, sender);
        if (msg.type === 'DUB_EMBED_SPEAKERS') return forwardToDubOffscreen('EMBED_SPEAKERS', msg, sender);
        if (msg.type === 'DUB_CLASSIFY_GENDER') return forwardToDubOffscreen('CLASSIFY_GENDER', msg, sender);
        if (msg.type === 'DUB_MDX_PREPARE') return forwardToDubOffscreen('MDX_PREPARE', msg, sender);
        if (msg.type === 'DUB_MDX_SEPARATE') return forwardToDubOffscreen('MDX_SEPARATE', msg, sender);
        if (msg.type === 'DUB_MDX_DISPOSE') return forwardToDubOffscreen('MDX_DISPOSE', msg, sender);
        if (msg.type === 'DUB_CLAIM_ACTIVE_TAB') {
            const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : (msg && msg.tabId);
            clearDubIdleUnload();
            let yieldedOthers = 0;
            if (typeof tabId === 'number') {
                claimedDubOwnerTabId = tabId;
                for (const otherId of Array.from(activeDubTabIds)) {
                    if (otherId === tabId) continue;
                    activeDubTabIds.delete(otherId);
                    dubTabLatestState.delete(otherId);
                    yieldedOthers += 1;
                    if (rawExtApi && rawExtApi.tabs && typeof rawExtApi.tabs.sendMessage === 'function') {
                        try {
                            const p = rawExtApi.tabs.sendMessage(otherId, { type: 'DUB_YIELD_TO_OTHER_TAB' });
                            if (p && typeof p.catch === 'function') p.catch(() => { });
                        } catch (_e) { }
                    }
                }
                activeDubTabIds.add(tabId);
            }
            if (yieldedOthers > 0) {
                return hasDubOffscreenDocument().then((exists) => (
                    exists
                        ? forwardToDubOffscreen('LIVE_TRANSLATE_STOP', { clearCache: false, abortPrefetches: true }, null)
                            .then(() => ({ ok: true, yieldedOthers }))
                            .catch(() => ({ ok: true, yieldedOthers }))
                        : { ok: true, yieldedOthers }
                ));
            }
            return Promise.resolve({ ok: true, yieldedOthers: 0 });
        }
        if (msg.type === 'DUB_RELEASE_ACTIVE_TAB') {
            const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : (msg && msg.tabId);
            if (typeof tabId === 'number') {
                activeDubTabIds.delete(tabId);
                dubTabLatestState.delete(tabId);
                if (claimedDubOwnerTabId === tabId) claimedDubOwnerTabId = null;
            }
            if (activeDubTabIds.size === 0) {
                return hasDubOffscreenDocument().then(async (exists) => {
                    if (exists) {
                        await forwardToDubOffscreen('LIVE_TRANSLATE_STOP', { clearCache: true, abortPrefetches: true }, null).catch(() => { });
                        await forwardToDubOffscreen('STOP', {}, null).catch(() => { });
                        scheduleDubIdleUnload(10000);
                    }
                    return { ok: true, releasedAll: true };
                });
            }
            return Promise.resolve({ ok: true, releasedAll: false });
        }
        if (msg.type === 'DUB_KEEPALIVE') {
            const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : (msg && msg.tabId);
            if (typeof tabId === 'number') {
                if (claimedDubOwnerTabId !== null && tabId !== claimedDubOwnerTabId) {
                    return Promise.resolve({ ok: false, yielded: true });
                }
                activeDubTabIds.add(tabId);
            }
            if (msg && msg.liveTranslate) dubLiveTranslateEnabled = true;
            scheduleDubIdleUnload();
            return Promise.resolve({ ok: true });
        }
        const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : (msg && msg.tabId);
        const isNonOwnerStop = Boolean(
            claimedDubOwnerTabId !== null
            && typeof senderTabId === 'number'
            && senderTabId !== claimedDubOwnerTabId
        );
        if (msg.type === 'DUB_VIDEO_CLOSED') {
            const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : (msg && msg.tabId);
            return reclaimDubResourcesForTab(tabId);
        }
        if (msg.type === 'DUB_SPEAKER_DISPOSE') {
            if (isNonOwnerStop) return Promise.resolve({ ok: true, ignoredNonOwner: true });
            return forwardToDubOffscreen('SPEAKER_DISPOSE', msg, sender);
        }
        if (msg.type === 'DUB_DISPOSE') {
            if (isNonOwnerStop) return Promise.resolve({ ok: true, ignoredNonOwner: true });
            return forwardToDubOffscreen('DISPOSE', msg, sender);
        }
        if (msg.type === 'DUB_OFFSCREEN_EVENT') return forwardDubEventToTab(msg);
        return undefined;
    }

    // Keep offscreen warm on brief standby (10s) when toggling dubbing off->on, then free 100% WebGPU/ONNX RAM cleanly
    if (rawExtApi && rawExtApi.storage && rawExtApi.storage.onChanged) {
        try {
            rawExtApi.storage.onChanged.addListener(async (changes, area) => {
                if (area !== 'local' || !changes) return;
                if (changes.dubLiveTranslate && changes.dubLiveTranslate.newValue !== undefined) {
                    dubLiveTranslateEnabled = Boolean(changes.dubLiveTranslate.newValue);
                    if (!dubLiveTranslateEnabled && await hasDubOffscreenDocument()) {
                        await forwardToDubOffscreen('LIVE_TRANSLATE_STOP', { clearCache: true, abortPrefetches: true }, null).catch(() => { });
                    }
                }
                if (changes.dubPerformanceMode && changes.dubPerformanceMode.newValue !== undefined) {
                    const nextPerf = Boolean(changes.dubPerformanceMode.newValue);
                    dubPerformanceMode = nextPerf;
                    if (await hasDubOffscreenDocument()) {
                        await forwardToDubOffscreen('SET_PERF_MODE', { performanceMode: nextPerf }, null).catch(() => { });
                    }
                }
                if (!changes.voiceDubEnabled) return;
                if (changes.voiceDubEnabled.newValue === false) {
                    activeDubTabIds.clear();
                    if (await hasDubOffscreenDocument()) {
                        await forwardToDubOffscreen('LIVE_TRANSLATE_STOP', { clearCache: true, abortPrefetches: true }, null).catch(() => { });
                        await forwardToDubOffscreen('STOP', {}, null).catch(() => { });
                        scheduleDubIdleUnload(10000);
                    }
                } else if (changes.voiceDubEnabled.newValue === true) {
                    clearDubIdleUnload();
                }
            });
        } catch (e) { }
    }
    if (rawExtApi && rawExtApi.tabs && rawExtApi.tabs.onRemoved) {
        try {
            rawExtApi.tabs.onRemoved.addListener(async (tabId) => {
                await reclaimDubResourcesForTab(tabId);
            });
        } catch (e) { }
    }
    if (rawExtApi && rawExtApi.tabs && rawExtApi.tabs.onUpdated) {
        try {
            rawExtApi.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
                if (!changeInfo || typeof changeInfo.url !== 'string') return;
                if (isYouTubeVideoUrl(changeInfo.url)) return;
                if (!activeDubTabIds.has(tabId) && !dubTabLatestState.has(tabId)) return;
                await reclaimDubResourcesForTab(tabId);
            });
        } catch (e) { }
    }

    if (rawExtApi && rawExtApi.runtime && rawExtApi.runtime.onMessage) {
        if (hasBrowserApi) {
            // Firefox MV3 native Promise-return message handler
            globalThis.browser.runtime.onMessage.addListener((msg, sender) => {
                const promise = dispatchRuntimeMessage(msg, sender);
                if (!promise) return undefined;
                return promise.catch((err) => ({
                    ok: false,
                    code: 'network',
                    message: (err && err.message) || 'Background error'
                }));
            });
        } else {
            // Chromium MV3 callback message handler
            globalThis.chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
                const promise = dispatchRuntimeMessage(msg, sender);
                if (!promise) return;
                promise
                    .then((resp) => sendResponse(resp))
                    .catch((err) => sendResponse({
                        ok: false,
                        code: 'network',
                        message: (err && err.message) || 'Background error'
                    }));
                return true;
            });
        }
    }

    if (hasExtStorage) {
        extStorageGet({
            ...AI_SETTINGS_DEFAULTS,
            aiProviders: null,
            dubLiveModel: '',
            dubLiveTranslate: false,
            dubLiveTranslateUserSet: false
        }).then((raw) => {
            const normalized = normalizeAiSettings(raw);
            const patch = {};
            if (raw && raw.aiProviders) {
                for (const key of Object.keys(AI_SETTINGS_DEFAULTS)) patch[key] = normalized[key];
                patch.aiProviders = null;
            }
            if (raw && raw.dubLiveModel) patch.dubLiveModel = '';
            if (raw && raw.dubLiveTranslate) patch.dubLiveTranslate = false;
            if (Object.keys(patch).length > 0) extStorageSet(patch);
        }).catch(() => { });
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            DEFAULT_AI_MODEL,
            AUDIO_ALIGN_AI_MODEL,
            DEFAULT_GEMINI_MODEL,
            AUDIO_ALIGN_GEMINI_MODEL,
            normalizeAiModelId,
            normalizeGeminiModelId,
            normalizeAiSettings,
            getAiProvider,
            getAiProviderConfig,
            getAiProviderChain,
            buildLegacySettings,
            routeAiChat,
            routeAiGenerateContent,
            geminiChat,
            geminiGenerateContent,
            geminiListModels,
            geminiValidateKey,
            geminiGetUsage,
            formatGeminiError,
            normalizeAudioAlignModelId,
            formatApiKeyTail,
            normalizeKeyPool,
            parseRetryDelayMs,
            classifyGeminiError,
            parseTranslationArray,
            buildBatchPromptPayload,
            buildAudioAlignPromptPayload,
            parseAudioAlignResponse,
            getPoolUsageSnapshot,
            getUsageSnapshot,
            callGeminiWithFailover,
            readAiSettingsFromStorage,
            resetUsageForTesting,
            handleTestKey,
            handleTranslateBatch,
            handleAudioAlignWindow,
            handleGetUsage,
            handleListModels
        };
    }
})();
