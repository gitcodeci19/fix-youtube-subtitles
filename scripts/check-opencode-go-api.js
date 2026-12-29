#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let key = String(process.env.OPENCODE_API_KEY || process.argv[2] || '').trim();
if (!key) {
    const envFile = path.join(ROOT, '.env');
    if (fs.existsSync(envFile)) {
        const env = fs.readFileSync(envFile, 'utf8');
        const match = env.match(/^\s*OPENCODE_API_KEY\s*=\s*(.*?)\s*$/m);
        if (match) key = match[1].replace(/^["']|["']$/g, '').trim();
    }
}
if (!key) {
    console.error('Pass OPENCODE_API_KEY=oc_sk_... in env/argument, or put it in .env (optional dev smoke test only).');
    process.exit(1);
}

const base = 'https://opencode.ai/inference/go';
const session = 'ses_api_check_' + Math.random().toString(16).slice(2, 14);
const headers = {
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    'x-opencode-session': session
};

async function call(label, url, init) {
    const started = Date.now();
    try {
        const res = await fetch(url, init);
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch (_e) { }
        console.log(label, 'HTTP', res.status, (Date.now() - started) + 'ms');
        return { ok: res.ok, status: res.status, data, text };
    } catch (err) {
        console.log(label, 'ERROR', err.message);
        return { ok: false, error: err.message };
    }
}

(async () => {
    const models = await call('models', base + '/v1/models', { headers });
    if (!models.ok) process.exit(1);
    const list = models.data && Array.isArray(models.data.data) ? models.data.data : [];
    console.log('chat models:', list.filter((m) => m.type === 'chat').length);
    const audioModels = list.filter((m) => m.type === 'chat' && m.modalities && Array.isArray(m.modalities.input) && m.modalities.input.some((x) => String(x).startsWith('audio/')));
    console.log('audio-input models:', audioModels.map((m) => m.id).join(', ') || 'none');

    const usage = await call('usage', base + '/v1/usage', { headers: { Authorization: headers.Authorization, 'x-opencode-session': session } });
    if (usage.ok) console.log('usage meters:', JSON.stringify(usage.data && usage.data.usage));

    const chat = await call('chat-json', base + '/openai/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            model: 'glm-5.3',
            temperature: 0.2,
            response_format: { type: 'json_object' },
            messages: [{ role: 'user', content: 'Translate to Turkish as JSON array [{"id":1,"t":"..."}]: [{"id":1,"t":"Hello"}]' }]
        })
    });
    if (chat.ok) {
        const msg = chat.data && chat.data.choices && chat.data.choices[0] && chat.data.choices[0].message;
        console.log('chat text:', msg && msg.content);
        console.log('usage.opencode:', JSON.stringify(chat.data && chat.data.usage && chat.data.usage.opencode));
    }

    try {
        const preflight = await fetch(base + '/v1/usage', {
            method: 'OPTIONS',
            headers: {
                Origin: 'chrome-extension://test-extension-id',
                'Access-Control-Request-Method': 'GET',
                'Access-Control-Request-Headers': 'authorization,x-opencode-session'
            }
        });
        const allowHeaders = String(preflight.headers.get('access-control-allow-headers') || '');
        console.log('CORS OPTIONS', preflight.status, 'allow-origin:', preflight.headers.get('access-control-allow-origin'), 'allow-headers:', allowHeaders);
        console.log('CORS allows x-opencode-session:', /x-opencode-session/i.test(allowHeaders));
    } catch (err) {
        console.log('CORS OPTIONS error:', err.message);
    }
})();
