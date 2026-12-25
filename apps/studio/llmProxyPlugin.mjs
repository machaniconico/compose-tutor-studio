import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_BODY_BYTES = 64 * 1024;
const CLI_TIMEOUT_MS = 90_000;
const HTTP_TIMEOUT_MS = 60_000;

const SYSTEM_PROMPT = [
  'あなたは初心者向け作曲アプリ「Compose Tutor Studio」の音楽理論・作曲コーチです。',
  'ユーザーの現在のキー・スケール・BPM・コード進行・MIDIノート情報と質問を踏まえ、平易な日本語で具体的かつ実践的なアドバイスを返してください。',
  '特定の既存アーティストや著作物の模倣は誘導せず、一般的な音楽理論・コード機能・アレンジの考え方に基づいて説明してください。',
].join('\n');

const CLI_SPECS = {
  'claude-cli': { bin: 'claude', buildArgs: (prompt, model) => (model ? ['-p', prompt, '--model', model] : ['-p', prompt]) },
  'codex-cli': { bin: 'codex', buildArgs: (prompt, model) => (model ? ['exec', '--model', model, prompt] : ['exec', prompt]) },
  'gemini-cli': { bin: 'gemini', buildArgs: (prompt, model) => (model ? ['-p', prompt, '-m', model] : ['-p', prompt]) },
  'opencode-cli': { bin: 'opencode', buildArgs: (prompt, model) => (model ? ['run', '-m', model, prompt] : ['run', prompt]) },
  'hermes-cli': { bin: 'hermes', buildArgs: (prompt, model) => (model ? ['-m', model, '-z', prompt] : ['-z', prompt]) },
};

function enrichedEnv() {
  const home = homedir();
  const extraPaths = [
    join(home, '.local', 'bin-overrides'),
    join(home, '.local', 'bin'),
    '/usr/local/bin',
  ];
  const current = process.env.PATH || '';
  return {
    ...process.env,
    PATH: `${extraPaths.join(':')}:${current}`,
  };
}

function hasCommand(bin) {
  try {
    const res = spawnSync('which', [bin], { env: enrichedEnv(), stdio: 'ignore', timeout: 2000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

function contextText(value) {
  return typeof value === 'string'
    ? value.slice(0, 80).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()
    : '';
}

function contextList(values) {
  return Array.isArray(values)
    ? values.slice(0, 16).map(contextText).filter(Boolean).join(', ') || 'なし'
    : '';
}

export function buildUserPrompt(payload) {
  const context = [
    ['画面', contextText(payload.activeView)],
    ['操作ツール', contextText(payload.activeTool)],
    ['セクション', contextList(payload.sections)],
    ['パート別の音数', contextList(payload.trackSummary)],
  ].filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`);
  const chords = Array.isArray(payload.chordProgression) && payload.chordProgression.length > 0
    ? payload.chordProgression.map((c) => `${c.bar}小節目:${c.symbol}`).join(', ')
    : '（未設定）';
  const notes = Array.isArray(payload.melodyNotes) && payload.melodyNotes.length > 0
    ? payload.melodyNotes.slice(0, 32).map((n) => `${n.note}@${n.startBeat}`).join(', ')
    : '（未入力）';
  return [
    `[曲の情報]`,
    `キー/スケール: ${payload.key} ${payload.scale}`,
    `BPM: ${payload.bpm} / 拍子: ${Array.isArray(payload.timeSignature) ? payload.timeSignature.join('/') : '4/4'} / 長さ: ${payload.lengthBeats}拍`,
    `コード進行: ${chords}`,
    `メロディ抜粋: ${notes}`,
    ...context,
    '',
    `[質問]`,
    payload.question || 'この曲を良くするための具体的なアドバイスをください。',
  ].join('\n');
}

function runCliProvider(providerId, prompt, model) {
  const spec = CLI_SPECS[providerId];
  return new Promise((resolve) => {
    const args = spec.buildArgs(`${SYSTEM_PROMPT}\n\n${prompt}`, model || '');
    const child = spawn(spec.bin, args, {
      env: enrichedEnv(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      resolve({ ok: false, error: `${spec.bin} CLI がタイムアウトしました（90秒）。` });
    }, CLI_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: `${spec.bin} CLI の起動に失敗しました: ${err.message}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const reply = stdout.trim();
      if (code !== 0 && !reply) {
        resolve({
          ok: false,
          error: `${spec.bin} CLI がエラー終了しました (code=${code}): ${stderr.trim().slice(0, 300)}`,
        });
        return;
      }
      resolve({
        ok: true,
        provider: providerId,
        model: model || `${spec.bin}-default`,
        reply: reply || stderr.trim() || '（応答が空でした）',
      });
    });
  });
}

function postJson(urlString, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'http:' ? http : https;
    const body = JSON.stringify(bodyObj);
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
        timeout: HTTP_TIMEOUT_MS,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk.toString('utf8'); });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, raw });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('リクエストがタイムアウトしました。'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function runHttpProvider(reqBody) {
  const { provider, model, baseUrl, apiKey, payload } = reqBody;
  const userPrompt = buildUserPrompt(payload);

  if (provider === 'local-openai') {
    const rawBase = (baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
    let parsed;
    try {
      parsed = new URL(rawBase);
    } catch {
      return { ok: false, error: 'ローカルサーバーの URL 形式が正しくありません。' };
    }
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return { ok: false, error: 'ローカルサーバーは 127.0.0.1 または localhost のみ指定できます。' };
    }
    const chosenModel = model || 'llama3.1';
    const { status, raw } = await postJson(`${rawBase}/chat/completions`, {}, {
      model: chosenModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    });
    if (status < 200 || status >= 300) {
      return { ok: false, error: `ローカルサーバーエラー (HTTP ${status}): ${raw.slice(0, 300)}` };
    }
    const json = JSON.parse(raw);
    const reply = json?.choices?.[0]?.message?.content ?? '';
    return { ok: true, provider, model: chosenModel, reply: String(reply).trim() };
  }

  if (provider === 'openai' || provider === 'deepseek') {
    const envName = provider === 'openai' ? 'OPENAI_API_KEY' : 'DEEPSEEK_API_KEY';
    const key = (apiKey || process.env[envName] || '').trim();
    if (!key) {
      return { ok: false, error: `API キーを入力するか、環境変数 ${envName} を設定してください。` };
    }
    const endpoint =
      provider === 'openai'
        ? 'https://api.openai.com/v1/chat/completions'
        : 'https://api.deepseek.com/v1/chat/completions';
    const chosenModel = model || (provider === 'openai' ? 'gpt-4o-mini' : 'deepseek-chat');
    const { status, raw } = await postJson(
      endpoint,
      { Authorization: `Bearer ${key}` },
      {
        model: chosenModel,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
      },
    );
    if (status < 200 || status >= 300) {
      return { ok: false, error: `${provider} API エラー (HTTP ${status}): ${raw.slice(0, 300)}` };
    }
    const json = JSON.parse(raw);
    const reply = json?.choices?.[0]?.message?.content ?? '';
    return { ok: true, provider, model: chosenModel, reply: String(reply).trim() };
  }

  if (provider === 'anthropic') {
    const key = (apiKey || process.env.ANTHROPIC_API_KEY || '').trim();
    if (!key) {
      return { ok: false, error: 'API キーを入力するか、環境変数 ANTHROPIC_API_KEY を設定してください。' };
    }
    const chosenModel = model || 'claude-sonnet-4-5';
    const { status, raw } = await postJson(
      'https://api.anthropic.com/v1/messages',
      {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      {
        model: chosenModel,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userPrompt }],
      },
    );
    if (status < 200 || status >= 300) {
      return { ok: false, error: `Anthropic API エラー (HTTP ${status}): ${raw.slice(0, 300)}` };
    }
    const json = JSON.parse(raw);
    const reply = Array.isArray(json?.content)
      ? json.content.map((c) => c?.text ?? '').join('\n')
      : '';
    return { ok: true, provider, model: chosenModel, reply: reply.trim() };
  }

  if (provider === 'gemini') {
    const key = (apiKey || process.env.GEMINI_API_KEY || '').trim();
    if (!key) {
      return { ok: false, error: 'API キーを入力するか、環境変数 GEMINI_API_KEY を設定してください。' };
    }
    const chosenModel = model || 'gemini-2.5-flash';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent?key=${encodeURIComponent(key)}`;
    const { status, raw } = await postJson(endpoint, {}, {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    });
    if (status < 200 || status >= 300) {
      return { ok: false, error: `Gemini API エラー (HTTP ${status}): ${raw.slice(0, 300)}` };
    }
    const json = JSON.parse(raw);
    const parts = json?.candidates?.[0]?.content?.parts ?? [];
    const reply = parts.map((p) => p?.text ?? '').join('\n');
    return { ok: true, provider, model: chosenModel, reply: reply.trim() };
  }

  return { ok: false, error: `未対応のプロバイダです: ${String(provider)}` };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('リクエストサイズ上限を超えました。'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON の解析に失敗しました。'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/i;

export function validateLlmProxyRequest(req) {
  const { host, origin, 'sec-fetch-site': site, 'content-type': contentType } = req.headers;
  const match = typeof host === 'string' && LOOPBACK_HOST.exec(host);
  if (!match || Number(match[2]) > 65535) {
    return { ok: false, status: 403, error: 'Host がローカル開発サーバーではありません。' };
  }
  if (site !== undefined && !['same-origin', 'same-site', 'none'].includes(site)) {
    return { ok: false, status: 403, error: '別サイトからのリクエストは許可されていません。' };
  }
  if (origin !== undefined) {
    const invalidOrigin = { ok: false, status: 403, error: 'Origin がローカル開発サーバーと一致しません。' };
    if (typeof origin !== 'string') return invalidOrigin;
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch {
      return invalidOrigin;
    }
    if (!['http:', 'https:'].includes(originUrl.protocol) ||
        originUrl.host.toLowerCase() !== host.toLowerCase() || !LOOPBACK_HOST.test(originUrl.hostname) ||
        originUrl.origin !== origin.toLowerCase()) {
      return invalidOrigin;
    }
  }
  if (req.method === 'POST' && (typeof contentType !== 'string' ||
      contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json')) {
    return { ok: false, status: 415, error: 'Content-Type に application/json を指定してください。' };
  }
  return { ok: true };
}

/** Vite dev-server plugin exposing opt-in local LLM proxy at /api/llm/*. */
export function llmProxyPlugin() {
  return {
    name: 'cts-local-llm-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/api/llm/')) {
          next();
          return;
        }

        const validation = validateLlmProxyRequest(req);
        if (!validation.ok) {
          sendJson(res, validation.status, { ok: false, error: validation.error });
          return;
        }

        if (req.method === 'GET' && req.url === '/api/llm/status') {
          sendJson(res, 200, {
            available: true,
            clis: {
              'claude-cli': hasCommand('claude'),
              'codex-cli': hasCommand('codex'),
              'gemini-cli': hasCommand('gemini'),
              'opencode-cli': hasCommand('opencode'),
              'hermes-cli': hasCommand('hermes'),
            },
            envKeys: {
              openai: Boolean(process.env.OPENAI_API_KEY),
              gemini: Boolean(process.env.GEMINI_API_KEY),
              anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
              deepseek: Boolean(process.env.DEEPSEEK_API_KEY),
            },
          });
          return;
        }

        if (req.method === 'POST' && req.url === '/api/llm/chat') {
          try {
            const body = await readJsonBody(req);
            if (!body || body.consent !== true || !body.payload) {
              sendJson(res, 400, { ok: false, error: '送信前の同意確認が必要です。' });
              return;
            }
            if (Object.prototype.hasOwnProperty.call(CLI_SPECS, body.provider)) {
              const prompt = buildUserPrompt(body.payload);
              const result = await runCliProvider(body.provider, prompt, body.model);
              sendJson(res, result.ok ? 200 : 502, result);
              return;
            }
            const result = await runHttpProvider(body);
            sendJson(res, result.ok ? 200 : 502, result);
          } catch (error) {
            sendJson(res, 500, {
              ok: false,
              error: error instanceof Error ? error.message : 'LLM プロキシでエラーが発生しました。',
            });
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Not found' });
      });
    },
  };
}
