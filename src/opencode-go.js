(function (root) {
    'use strict';

    const BASE_URL = 'https://opencode.ai/inference/go';
    const DEFAULT_MODEL = 'glm-5.3';
    const FALLBACK_MODEL = 'glm-5.3-flash';
    const AUDIO_ALIGN_MODEL = 'gemini-4-argon';
    const SESSION_STORAGE_KEY = 'opencodeGoSessionId';
    const MAX_RETRY_DELAY_MS = 65000;

    const CURATED_MODELS = [
        { id: 'glm-5.3', name: 'GLM-5.3', retentionDays: 0, monthlyLimitUsd: 200 },
        { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', retentionDays: 0, monthlyLimitUsd: 60 },
        { id: 'glm-5.4', name: 'GLM-5.4', retentionDays: 0, monthlyLimitUsd: 15 },
        { id: 'kimi-k3.2-flash', name: 'Kimi K3.2 Flash', retentionDays: 0, monthlyLimitUsd: 15 },
        { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', retentionDays: 0, monthlyLimitUsd: 60 },
        { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', retentionDays: 0, monthlyLimitUsd: 20 },
        { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', retentionDays: 0, monthlyLimitUsd: 30 },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', retentionDays: 0, monthlyLimitUsd: 100, privacyNote: 'Needs Global region in workspace privacy' },
        { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', retentionDays: 30, monthlyLimitUsd: 15 },
        { id: 'gpt-6-luna', name: 'GPT-6 Luna', retentionDays: 30, monthlyLimitUsd: 15 },
        { id: 'gemini-4-argon', name: 'Gemini 4 Argon', retentionDays: 55, monthlyLimitUsd: 15, audioInput: true }
    ];

    const RETENTION_BY_MODEL = {
        'glm-5.3': 0, 'glm-5.3-flash': 0, 'glm-5.4': 0, 'glm-5.3-fast': 0,
        'kimi-k3': 0, 'kimi-k3.1-pro': 0, 'kimi-k3.1-pro-fast': 0, 'kimi-k3.2-flash': 0,
        'minimax-m3': 0, 'minimax-m3.1-flash': 0, 'minimax-m4': 0,
        'qwen3.8-flash': 0, 'qwen3.8-max': 0, 'qwen4-max': 0, 'qwen3.7-plus': 0,
        'deepseek-v4.1-flash': 0, 'deepseek-v4.1-flash-fast': 0, 'deepseek-v4-pro': 0,
        'mimo-v2.6-flash': 0, 'mimo-v2.6-pro': 0, 'longcat-2.5': 0,
        'step-5': 0, 'hy4': 0, 'hy4-flash': 0,
        'claude-haiku-5-5': 30, 'gpt-5.6-luna': 30, 'gpt-6-luna': 30,
        'grok-4.7': 30, 'muse-ember-1.1': 30, 'subq-savant-1.4': 30, 'subq-savant-1.5': 30,
        'gemini-4-argon': 55
    };

    let memorySessionId = '';
    let modelCache = null;

    const hasBrowserApi = typeof root.browser !== 'undefined' && Boolean(root.browser && root.browser.runtime);
    const rawExtApi = hasBrowserApi
        ? root.browser
        : (typeof root.chrome !== 'undefined' ? root.chrome : null);
    const hasExtStorage = Boolean(rawExtApi && rawExtApi.storage && rawExtApi.storage.local);

    function storageGet(key) {
        if (!hasExtStorage) return Promise.resolve({});
        try {
            if (hasBrowserApi) {
                return root.browser.storage.local.get({ [key]: '' }).catch(() => ({ [key]: '' }));
            }
            return new Promise((resolve) => {
                try {
                    root.chrome.storage.local.get({ [key]: '' }, (res) => {
                        if (root.chrome.runtime && root.chrome.runtime.lastError) {
                            resolve({ [key]: '' });
                            return;
                        }
                        resolve(res || { [key]: '' });
                    });
                } catch (_e) {
                    resolve({ [key]: '' });
                }
            });
        } catch (_e) {
            return Promise.resolve({});
        }
    }

    function storageSet(patch) {
        if (!hasExtStorage) return Promise.resolve();
        try {
            if (hasBrowserApi) return root.browser.storage.local.set(patch).catch(() => { });
            return new Promise((resolve) => {
                try {
                    root.chrome.storage.local.set(patch, () => {
                        void (root.chrome.runtime && root.chrome.runtime.lastError);
                        resolve();
                    });
                } catch (_e) {
                    resolve();
                }
            });
        } catch (_e) {
            return Promise.resolve();
        }
    }

    function createSessionId() {
        const bytes = new Uint8Array(12);
        if (root.crypto && typeof root.crypto.getRandomValues === 'function') {
            root.crypto.getRandomValues(bytes);
        } else {
            for (let i = 0; i < bytes.length; i += 1) {
                bytes[i] = Math.floor(Math.random() * 256);
            }
        }
        return 'ses_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    async function getSessionId(forceNew = false) {
        if (forceNew) {
            memorySessionId = createSessionId();
            await storageSet({ [SESSION_STORAGE_KEY]: memorySessionId });
            return memorySessionId;
        }
        if (memorySessionId) return memorySessionId;
        const stored = await storageGet(SESSION_STORAGE_KEY);
        const existing = stored && typeof stored[SESSION_STORAGE_KEY] === 'string'
            ? stored[SESSION_STORAGE_KEY].trim()
            : '';
        if (existing.startsWith('ses_') && existing.length > 8) {
            memorySessionId = existing;
            return memorySessionId;
        }
        memorySessionId = createSessionId();
        await storageSet({ [SESSION_STORAGE_KEY]: memorySessionId });
        return memorySessionId;
    }

    function resetSessionForTests() {
        memorySessionId = '';
        modelCache = null;
    }

    function formatApiKeyTail(apiKey) {
        const s = String(apiKey || '').trim();
        if (!s) return '(none)';
        if (s.length <= 8) return '...****';
        return `...${s.slice(-8)}`;
    }

    function parseRetryAfterMs(headers, body) {
        let headerVal = '';
        if (typeof headers === 'string') headerVal = headers;
        else if (headers) {
            headerVal = typeof headers.get === 'function'
                ? String(headers.get('retry-after') || '')
                : String(headers['retry-after'] || headers['Retry-After'] || '');
        }
        if (headerVal) {
            const num = Number(headerVal);
            if (Number.isFinite(num) && num > 0) return Math.min(MAX_RETRY_DELAY_MS, Math.ceil(num * 1000) + 250);
            const at = Date.parse(headerVal);
            if (Number.isFinite(at) && at > Date.now()) return Math.min(MAX_RETRY_DELAY_MS, (at - Date.now()) + 250);
        }
        try {
            const parsed = typeof body === 'string' ? JSON.parse(body) : body;
            const msg = String((parsed && parsed.error && parsed.error.message) || '');
            const m = msg.match(/retry\s+(?:after|in)\s+([\d.]+)\s*s/i);
            if (m) return Math.min(MAX_RETRY_DELAY_MS, Math.ceil(parseFloat(m[1]) * 1000) + 250);
        } catch (_e) { }
        return 0;
    }

    function extractErrorMessage(bodyText) {
        try {
            const parsed = JSON.parse(bodyText || '{}');
            const err = parsed && (parsed.error || parsed);
            if (err && typeof err === 'object') {
                const msg = err.message || err.error || '';
                if (msg) return String(msg).slice(0, 240);
            }
            if (typeof parsed.error === 'string') return parsed.error.slice(0, 240);
        } catch (_e) { }
        return String(bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    }

    function formatError(status, body, retryAfterHeader) {
        const rawBody = typeof body === 'string' ? body : JSON.stringify(body || {});
        const message = extractErrorMessage(rawBody) || `HTTP ${status}`;
        const lower = message.toLowerCase();
        if (status === 401) {
            return { ok: false, code: 'invalid_key', status, message: message || 'Invalid API key' };
        }
        if (status === 402) {
            return { ok: false, code: 'insufficient_balance', status, message: message || 'Insufficient OpenCode balance' };
        }
        if (status === 403) {
            let code = 'model_error';
            if (/subscription|entitlement|upgrade|plan/i.test(lower)) code = 'entitlement';
            else if (/privacy|region|training|policy|content/i.test(lower)) code = 'model_access';
            return { ok: false, code, status, message: message || 'Model access denied' };
        }
        if (status === 429) {
            const retryAfterMs = parseRetryAfterMs(retryAfterHeader, rawBody) || 15000;
            return { ok: false, code: 'rate_limit', status, retryAfterMs, message: message || 'Rate limit exceeded' };
        }
        if (status === 404 || status === 410) {
            return { ok: false, code: 'model_error', status, message: message || 'Model unavailable' };
        }
        if (status >= 500) {
            return { ok: false, code: 'server_error', status, message: message || `Server error (${status})` };
        }
        return { ok: false, code: 'api_error', status, message: message || `HTTP ${status}` };
    }

    async function requestJson(url, options = {}) {
        const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0);
        const controller = timeoutMs > 0 && typeof AbortController === 'function'
            ? new AbortController()
            : null;
        let timer = null;
        const started = Date.now();
        try {
            const fetchInit = {
                method: options.method || 'GET',
                headers: options.headers || {},
                body: options.body
            };
            const signal = options.signal || (controller ? controller.signal : undefined);
            if (signal) fetchInit.signal = signal;
            const fetchExec = async () => {
                const resp = await fetch(url, fetchInit);
                const text = await resp.text();
                return { resp, text };
            };
            const exec = timeoutMs > 0
                ? Promise.race([
                    fetchExec(),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            if (controller) {
                                try { controller.abort(); } catch (_e) { }
                            }
                            const err = new Error(`Request timed out after ${timeoutMs}ms`);
                            err.isRequestTimeout = true;
                            reject(err);
                        }, timeoutMs);
                    })
                ])
                : fetchExec();
            const { resp, text } = await exec;
            const elapsedMs = Date.now() - started;
            let data = null;
            if (resp.ok) {
                try { data = JSON.parse(text); } catch (_e) { data = null; }
            }
            const retryAfter = resp.headers && typeof resp.headers.get === 'function'
                ? resp.headers.get('retry-after')
                : null;
            return { resp, status: resp.status, ok: Boolean(resp.ok), text, data, elapsedMs, retryAfter };
        } catch (err) {
            const elapsedMs = Date.now() - started;
            const isTimeout = Boolean(
                (err && (err.isRequestTimeout || err.name === 'AbortError'))
                || (controller && controller.signal && controller.signal.aborted)
            );
            if (isTimeout) {
                return {
                    ok: false,
                    networkError: true,
                    code: 'timeout',
                    status: 0,
                    elapsedMs,
                    message: `Request timed out after ${timeoutMs || elapsedMs}ms`
                };
            }
            return {
                ok: false,
                networkError: true,
                code: 'network',
                status: 0,
                elapsedMs,
                message: (err && err.message) ? String(err.message) : 'Network error'
            };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    function extractChatText(data) {
        const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
        const msg = choice && choice.message ? choice.message : null;
        if (!msg) return '';
        if (typeof msg.content === 'string') return msg.content;
        if (Array.isArray(msg.content)) {
            return msg.content
                .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
                .join('');
        }
        return '';
    }

    function extractTextFromResponse(data) {
        if (!data) return '';
        if (Array.isArray(data.choices)) return extractChatText(data);
        const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
        if (!Array.isArray(parts)) return '';
        const nonThought = parts.filter((p) => p && !p.thought && typeof p.text === 'string');
        const chosen = nonThought.length > 0 ? nonThought : parts;
        return chosen.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
    }

    function extractUsage(data) {
        const usage = data && data.usage ? data.usage : null;
        const meta = data && data.usageMetadata ? data.usageMetadata : null;
        if (usage) {
            const oc = usage.opencode && typeof usage.opencode === 'object' ? usage.opencode : {};
            return {
                promptTokens: Number(usage.prompt_tokens) || 0,
                completionTokens: Number(usage.completion_tokens) || 0,
                totalTokens: Number(usage.total_tokens) || 0,
                allowance: typeof oc.allowance === 'number' ? oc.allowance : null,
                listCost: typeof oc.list_cost === 'number' ? oc.list_cost : null,
                billingSource: typeof oc.billing_source === 'string' ? oc.billing_source : '',
                cost: typeof usage.cost === 'number' ? usage.cost : null
            };
        }
        if (meta) {
            return {
                promptTokens: Number(meta.promptTokenCount) || 0,
                completionTokens: Number(meta.candidatesTokenCount) || 0,
                totalTokens: Number(meta.totalTokenCount) || 0,
                allowance: null,
                listCost: null,
                billingSource: '',
                cost: null
            };
        }
        return { promptTokens: 0, completionTokens: 0, totalTokens: 0, allowance: null, listCost: null, billingSource: '', cost: null };
    }

    function buildHeaders(apiKey, sessionId, extra, omitContentType = false) {
        const headers = {
            'Authorization': `Bearer ${String(apiKey || '').trim()}`,
            'x-opencode-session': String(sessionId || '')
        };
        if (!omitContentType) headers['Content-Type'] = 'application/json';
        if (extra && typeof extra === 'object') {
            for (const [k, v] of Object.entries(extra)) {
                if (v === undefined) delete headers[k];
                else headers[k] = v;
            }
        }
        return headers;
    }

    function toModelEntry(raw) {
        const id = String((raw && raw.id) || '').trim();
        if (!id) return null;
        const go = raw.go && typeof raw.go === 'object' ? raw.go : {};
        const monthly = go.monthly_usage && typeof go.monthly_usage === 'object' ? go.monthly_usage : {};
        const modalities = raw.modalities && Array.isArray(raw.modalities.input) ? raw.modalities.input : [];
        const retention = Object.prototype.hasOwnProperty.call(RETENTION_BY_MODEL, id)
            ? RETENTION_BY_MODEL[id]
            : null;
        return {
            id,
            name: String(raw.name || id),
            description: String(raw.description || ''),
            retentionDays: retention,
            monthlyLimitUsd: typeof monthly.go === 'number' ? monthly.go : null,
            audioInput: modalities.some((m) => /^audio\//i.test(String(m))),
            structuredOutput: Boolean(raw.capabilities && raw.capabilities.structured_output),
            zdr: Boolean(go.zdr),
            training: Boolean(go.training),
            limitedRegions: Boolean(go.limited_regions),
            featured: Boolean(go.featured)
        };
    }

    async function listModels(options = {}) {
        const apiKey = String((options && options.apiKey) || '').trim();
        if (modelCache && !options.force) return modelCache;
        const headers = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const res = await requestJson(`${BASE_URL}/v1/models`, { headers, timeoutMs: options.timeoutMs || 15000 });
        if (!res.ok) {
            if (typeof modelCache === 'object' && Array.isArray(modelCache) && !options.force) return modelCache;
            return CURATED_MODELS.map((m) => ({ ...m }));
        }
        const rawList = res.data && (Array.isArray(res.data.data) ? res.data.data : (Array.isArray(res.data.models) ? res.data.models : []));
        const entries = rawList
            .filter((m) => m && m.type === 'chat')
            .map(toModelEntry)
            .filter(Boolean);
        if (entries.length === 0) return CURATED_MODELS.map((m) => ({ ...m }));
        modelCache = entries;
        return entries;
    }

    async function getUsage(apiKey, options = {}) {
        const key = String(apiKey || '').trim();
        if (!key) return { ok: false, code: 'invalid_key', status: 401, message: 'API key is empty' };
        const sessionId = await getSessionId();
        const res = await requestJson(`${BASE_URL}/v1/usage`, {
            headers: buildHeaders(key, sessionId, null, true),
            timeoutMs: options.timeoutMs || 12000
        });
        if (!res.ok) {
            if (res.networkError) return { ok: false, code: res.code, status: 0, message: res.message, elapsedMs: res.elapsedMs };
            return { ...formatError(res.status, res.text, res.retryAfter), elapsedMs: res.elapsedMs, status: res.status };
        }
        const usage = res.data && res.data.usage ? res.data.usage : (res.data || {});
        return { ok: true, usage, elapsedMs: res.elapsedMs, status: res.status };
    }

    async function validateKey(apiKey) {
        const result = await getUsage(apiKey);
        if (!result.ok) return result;
        return {
            ok: true,
            latencyMs: result.elapsedMs,
            usage: result.usage,
            usedKeyTail: formatApiKeyTail(apiKey)
        };
    }

    async function chat(options = {}) {
        const apiKey = String(options.apiKey || '').trim();
        if (!apiKey) return { ok: false, code: 'invalid_key', status: 0, message: 'API key is missing' };
        const model = String(options.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
        const sessionId = options.sessionId || await getSessionId();
        const body = {
            model,
            messages: Array.isArray(options.messages) ? options.messages : []
        };
        if (Number.isFinite(Number(options.temperature))) body.temperature = Number(options.temperature);
        if (Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0) body.max_tokens = Math.round(Number(options.maxTokens));
        if (options.json) {
            body.response_format = options.jsonSchema
                ? {
                    type: 'json_schema',
                    json_schema: {
                        name: options.schemaName || 'response',
                        strict: true,
                        schema: options.jsonSchema
                    }
                }
                : { type: 'json_object' };
        }
        const doChatFetch = () => requestJson(`${BASE_URL}/openai/v1/chat/completions`, {
            method: 'POST',
            headers: buildHeaders(apiKey, sessionId),
            body: JSON.stringify(body),
            timeoutMs: options.timeoutMs,
            signal: options.signal
        });
        let res = await doChatFetch();
        if (!res.ok && !res.networkError && res.status === 400 && options.json && body.response_format
            && /response_format|json_schema|json mode|structured output/i.test(String(res.text || ''))) {
            delete body.response_format;
            res = await doChatFetch();
        }
        if (res.networkError) {
            return {
                ok: false,
                code: res.code,
                status: 0,
                code_network: res.code,
                elapsedMs: res.elapsedMs,
                message: res.message,
                rootCode: res.code,
                rootStatus: 0,
                rootMessage: res.message,
                usedKeyTail: formatApiKeyTail(apiKey),
                attemptedKeys: [{
                    model,
                    keyTail: formatApiKeyTail(apiKey),
                    keyIndex: 0,
                    totalKeys: 1,
                    ok: false,
                    status: 0,
                    code: res.code,
                    detail: res.message,
                    elapsedMs: res.elapsedMs,
                    totalTokens: 0
                }]
            };
        }
        if (!res.ok) {
            const err = formatError(res.status, res.text, res.retryAfter);
            return {
                ...err,
                elapsedMs: res.elapsedMs,
                rootCode: err.code,
                rootStatus: res.status,
                rootMessage: err.message,
                waitMs: err.retryAfterMs || 0,
                usedKeyTail: formatApiKeyTail(apiKey),
                attemptedKeys: [{
                    model,
                    keyTail: formatApiKeyTail(apiKey),
                    keyIndex: 0,
                    totalKeys: 1,
                    ok: false,
                    status: res.status,
                    code: err.code,
                    detail: err.message,
                    elapsedMs: res.elapsedMs,
                    totalTokens: 0
                }]
            };
        }
        if (!res.data) {
            return {
                ok: false,
                code: 'parse_error',
                status: res.status,
                elapsedMs: res.elapsedMs,
                message: 'Invalid JSON response',
                usedKeyTail: formatApiKeyTail(apiKey),
                attemptedKeys: []
            };
        }
        const usage = extractUsage(res.data);
        const text = extractChatText(res.data);
        return {
            ok: true,
            status: res.status,
            elapsedMs: res.elapsedMs,
            data: res.data,
            text,
            usage: usage.totalTokens,
            usageDetail: usage,
            usedKeyTail: formatApiKeyTail(apiKey),
            attemptedKeys: [{
                model,
                keyTail: formatApiKeyTail(apiKey),
                keyIndex: 0,
                totalKeys: 1,
                ok: true,
                status: res.status,
                code: 'ok',
                detail: '',
                elapsedMs: res.elapsedMs,
                totalTokens: usage.totalTokens
            }]
        };
    }

    async function chatJson(options = {}) {
        return chat({ ...options, json: true });
    }

    async function generateContent(options = {}) {
        const apiKey = String(options.apiKey || '').trim();
        if (!apiKey) return { ok: false, code: 'invalid_key', status: 0, message: 'API key is missing' };
        const model = String(options.model || AUDIO_ALIGN_MODEL).trim() || AUDIO_ALIGN_MODEL;
        const sessionId = options.sessionId || await getSessionId();
        const url = `${BASE_URL}/google/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        const res = await requestJson(url, {
            method: 'POST',
            headers: buildHeaders(apiKey, sessionId),
            body: JSON.stringify(options.payload || {}),
            timeoutMs: options.timeoutMs,
            signal: options.signal
        });
        if (res.networkError) {
            return {
                ok: false,
                code: res.code,
                status: 0,
                elapsedMs: res.elapsedMs,
                message: res.message,
                rootCode: res.code,
                rootStatus: 0,
                rootMessage: res.message,
                usedKeyTail: formatApiKeyTail(apiKey)
            };
        }
        if (!res.ok) {
            const err = formatError(res.status, res.text, res.retryAfter);
            return { ...err, elapsedMs: res.elapsedMs, rootCode: err.code, rootStatus: res.status, rootMessage: err.message, waitMs: err.retryAfterMs || 0, usedKeyTail: formatApiKeyTail(apiKey) };
        }
        if (!res.data) {
            return { ok: false, code: 'parse_error', status: res.status, elapsedMs: res.elapsedMs, message: 'Invalid JSON response', usedKeyTail: formatApiKeyTail(apiKey) };
        }
        const usage = extractUsage(res.data);
        return {
            ok: true,
            status: res.status,
            elapsedMs: res.elapsedMs,
            data: res.data,
            text: extractTextFromResponse(res.data),
            usage: usage.totalTokens,
            usageDetail: usage,
            usedKeyTail: formatApiKeyTail(apiKey)
        };
    }

    function getModelRetentionLabel(modelId) {
        const id = String(modelId || '').trim();
        if (!Object.prototype.hasOwnProperty.call(RETENTION_BY_MODEL, id)) return '';
        const days = RETENTION_BY_MODEL[id];
        return days === 0 ? '0 days' : `${days} days`;
    }

    function normalizeModelId(raw) {
        const s = String(raw || '').trim();
        if (!s || /^(?:gemini-|hydrogen$)/i.test(s)) return DEFAULT_MODEL;
        return s;
    }

    const api = {
        id: 'opencode-go',
        label: 'OpenCode Go',
        capabilities: { chat: true, json: true, audio: true, usage: true, models: true },
        BASE_URL,
        DEFAULT_MODEL,
        FALLBACK_MODEL,
        AUDIO_ALIGN_MODEL,
        CURATED_MODELS,
        RETENTION_BY_MODEL,
        normalizeModelId,
        SESSION_STORAGE_KEY,
        formatApiKeyTail,
        formatError,
        parseRetryAfterMs,
        extractErrorMessage,
        extractTextFromResponse,
        extractChatText,
        extractUsage,
        buildHeaders,
        getSessionId,
        createSessionId,
        resetSessionForTests,
        listModels,
        getUsage,
        validateKey,
        chat,
        chatJson,
        generateContent,
        getModelRetentionLabel,
        toModelEntry
    };

    root.FixYtSubOpenCodeGo = api;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
