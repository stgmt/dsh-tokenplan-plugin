/**
 * dsh-tokenplan-plugin: registers the Tokenplan route inside dsh-llm-pi-ai.
 *
 * No model ids live in this package. The catalog is read from the gateway
 * (`GET {baseURL}/models`) at startup and on a timer, then written into the
 * `llm-pi-ai` row config. A denied credential removes only the managed route. Transient errors
 * leave the last validated catalog untouched.
 */

import { createHash } from 'node:crypto'

const DEFAULTS = {
  baseURL: 'https://tokenplan.aipomogator.ru/v1',
  apiKeyEnv: 'TOKENPLAN_API_KEY',
  providerId: 'tokenplan',
  displayName: 'Tokenplan',
  refreshSeconds: 600,
  timeoutMs: 15000,
};

export const name = 'dsh-tokenplan-plugin';

// Host vocabulary, not a list of model capabilities. Only the server
// may enable a level. DSH calls the explicit "none" level "off".
const DSH_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const hostLevel = level => level === 'none' ? 'off' : level

function modelProfile(entry) {
  const { id, limit, modalities, capabilities } = entry
  for (const value of [limit?.context, limit?.output]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new Error('invalid model limit')
  }
  if (limit?.context < limit?.output) throw new Error('output exceeds model context')
  const declared = modalities?.input ?? []
  if (!Array.isArray(declared) || declared.some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('invalid input modalities')
  }
  const input = declared.filter(value => value === 'text' || value === 'image')
  const reasoning = capabilities?.reasoning
  const efforts = reasoning?.effort ?? []
  if (!Array.isArray(efforts) || new Set(efforts).size !== efforts.length ||
      efforts.some(value => value !== 'none' && !DSH_LEVELS.has(value)) ||
      (reasoning !== undefined && reasoning?.supported !== (efforts.length > 0)) ||
      (reasoning?.default_effort != null && !efforts.includes(reasoning.default_effort))) {
    throw new Error('inconsistent model reasoning')
  }
  // A valid model can lack DSH's required metadata or accept e.g. audio
  // only. Never invent host defaults or hide its compatible siblings.
  if (!input.length || limit?.context === undefined || limit?.output === undefined) return null
  const enabled = efforts.some(value => value !== 'none')
  return {
    model: {
      id, name: typeof entry.name === 'string' && entry.name.trim() || id,
      contextWindow: limit.context, maxTokens: limit.output, input,
      reasoningEfforts: enabled ? Object.fromEntries(efforts.map(value => [hostLevel(value), value])) : false,
    },
    preferred: enabled ? reasoning.default_effort : undefined,
  }
}

export function routeFor(data, config) {
  const seen = new Set()
  const profiles = []
  for (const entry of data) {
    const id = entry?.id
    if (typeof id !== 'string' || !id.trim() || id !== id.trim()) throw new Error('invalid model id')
    if (seen.has(id)) throw new Error('duplicate model id')
    seen.add(id)
    const profile = modelProfile(entry)
    if (profile) profiles.push(profile)
  }
  if (!profiles.length) return null
  const first = profiles[0].preferred
  const common = first && profiles.every(profile => profile.preferred === first)
  // llm-pi-ai 0.2.2-rc.5 has one default per route. Without it, an explicit
  // off and an omitted choice both use the off mapping. Only advertise off
  // where that cannot silently turn another server default into none.
  const models = profiles.map(({ model, preferred }) => {
    if (!common && preferred !== 'none' && model.reasoningEfforts) delete model.reasoningEfforts.off
    return model
  })
  return {
    displayName: config.displayName, api: 'openai-completions', baseURL: config.baseURL,
    apiKeyEnv: config.apiKeyEnv, models,
    ...(common ? { reasoning: hostLevel(first) } : {}),
    compat: { supportsReasoningEffort: true },
    retryPolicy: { mode: 'normal', maxRetries: 3 },
  }
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu
const nilUUID = '00000000-0000-0000-0000-000000000000'

function sessionUUID(id) {
  if (typeof id !== 'string' || !id.trim() || id === nilUUID) {
    throw new Error('Tokenplan requires a DSH session id')
  }
  if (uuid.test(id)) return id
  // DSH also assigns opaque ids such as session-41. A namespaced UUIDv8
  // keeps one id across turns and model changes without sharing header state.
  const bytes = createHash('sha256').update('dsh-tokenplan-plugin/session\0').update(id).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex', 0, 16)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) };
  const targetEntry = config.targetEntry ?? 'llm-pi-ai';
  const candidates = [targetEntry, `include:${targetEntry}`];
  let stopped = false;

  const endpoint = String(config.baseURL).replace(/\/+$/u, '')
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (request.provider === config.providerId && request.baseURL.replace(/\/+$/u, '') === endpoint) {
      const session = sessionUUID(request.sessionId)
      const header = 'X-Tokenplan-Session-ID'
      if (headers.has(header) && headers.get(header).toLowerCase() !== session.toLowerCase()) {
        throw new Error('Conflicting Tokenplan session id')
      }
      // The adapter adds DSH's own User-Agent after this waterfall.
      headers.set(header, session)
    }
    return next()
  })

  const log = (level, message) => {
    const line = `[dsh-tokenplan-plugin] ${message}`;
    try {
      if (level === 'error') console.error(line);
      else console.log(line);
    } catch {
      /* logging must never break the sync */
    }
  };

  async function fetchCatalog(apiKey) {
    const url = `${String(config.baseURL).replace(/\/+$/u, '')}/models`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(Number(config.timeoutMs)), redirect: 'error',
    });
    if (response.status === 401 || response.status === 403) return []
    if (!response.ok) throw new Error('model catalog unavailable')
    const payload = await response.json()
    if (!Array.isArray(payload?.data)) throw new Error('invalid model catalog')
    return payload.data
  }

  async function resolveKey(scoped) {
    try {
      const credentials = scoped.credentials;
      if (credentials && typeof credentials.resolve === 'function') {
        const hit = await credentials.resolve(config.apiKeyEnv);
        if (hit?.value) return hit.value;
      }
    } catch {
      /* the service is not injected in this profile; fall back to the environment */
    }
    return process.env[config.apiKeyEnv];
  }

  let generation = 0
  let writes = Promise.resolve()

  async function guardedSync(scoped, reason) {
    if (stopped) return
    const version = ++generation
    const current = () => !stopped && version === generation
    const publish = route => {
      // The loader writes a complete provider dictionary. Re-read siblings
      // inside the write queue so a late response cannot undo a new login.
      const op = writes.then(async () => {
        if (!current()) return
        for (const id of candidates) {
          let entry
          try { entry = scoped.loader.resolve(id) } catch { continue }
          if (!entry) continue
          const previous = entry.options?.config ?? {}
          const providers = { ...previous.providers }
          if (route) providers[config.providerId] = route
          else if (!Object.hasOwn(providers, config.providerId)) return
          else delete providers[config.providerId]
          await scoped.loader.update(id, { config: { ...previous, providers } })
          return
        }
        throw new Error('llm-pi-ai entry not found')
      })
      writes = op.catch(() => {})
      return op
    }
    try {
      if (reason === 'credential-changed' || reason === 'after-login') await publish(null)
      const apiKey = await resolveKey(scoped)
      if (!current()) return
      const data = apiKey ? await fetchCatalog(apiKey) : []
      if (current()) await publish(routeFor(data, config))
    } catch (error) {
      if (current()) log('error', 'catalog sync failed (' + reason + ')')
    }
  }

  const apiRoot = () => String(config.baseURL).replace(/\/+$/u, '').replace(/\/v1$/u, '');
  const deviceLabel = () => `DSH · ${process.platform} · ${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'host'}`;

  async function deviceStart() {
    const response = await fetch(`${apiRoot()}/api/client/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_label: deviceLabel() }),
      signal: AbortSignal.timeout(Number(config.timeoutMs)),
    });
    if (!response.ok) throw new Error(`device/start -> ${response.status}`);
    return response.json();
  }

  async function devicePoll(deviceCode) {
    const response = await fetch(`${apiRoot()}/api/client/device/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: deviceCode }),
      signal: AbortSignal.timeout(Number(config.timeoutMs)),
    });
    return response.json();
  }

  async function openBrowser(url) {
    try {
      const { spawn } = await import('node:child_process');
      const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
      const child = spawn(command, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => {
        /* no opener on this machine: the link is shown by the command result instead */
      });
      child.unref();
    } catch {
      /* the link is still printed in the command result */
    }
  }

  async function login(scoped) {
    const started = await deviceStart();
    const link = started.verification_url ?? started.verification_uri ?? '';
    const userCode = started.user_code ?? '';
    let interval = Math.max(2, Number(started.interval ?? 5));
    const deadline = Date.now() + Math.max(60, Number(started.expires_in ?? 600)) * 1000;
    if (link) await openBrowser(link);
    while (Date.now() < deadline && !stopped) {
      await new Promise((resolve) => setTimeout(resolve, interval * 1000));
      const poll = await devicePoll(started.device_code);
      if (poll?.api_key) {
        const { credentialRef } = await import('@deepseek-ai/dsh-credentials');
        await scoped.credentials.set(credentialRef(config.apiKeyEnv), poll.api_key);
        await guardedSync(scoped, 'after-login');
        return { kind: 'success', text: `Tokenplan подключён${poll.device_label ? ` (${poll.device_label})` : ''}. Ключ сохранён в ${config.apiKeyEnv}, каталог моделей обновлён.` };
      }
      if (poll?.error === 'authorization_pending') continue;
      if (poll?.error === 'slow_down') { interval += 5; continue; }
      if (poll?.error === 'expired_token') return { kind: 'error', text: `Код истёк. Запустите вход заново.${link ? ` Ссылка была: ${link}` : ''}` };
      if (poll?.error === 'access_denied') return { kind: 'error', text: 'Вход отменён в браузере.' };
      if (poll?.error) return { kind: 'error', text: `Вход не выполнен: ${poll.error}` };
    }
    return { kind: 'error', text: `Не дождались подтверждения входа.${link ? ` Подтвердить можно здесь: ${link}` : ''}` };
  }

  ctx.inject(['credentials', 'commands'], (scoped) => {
    try {
      scoped.commands.register({
        name: 'tokenplan-login',
        description: 'Войти в Tokenplan по коду устройства',
        handler: async () => {
          try {
            return await login(scoped);
          } catch (error) {
            return { kind: 'error', text: `Вход не выполнен: ${error?.message ?? error}` };
          }
        },
      });
    } catch (error) {
      log('error', `command registration failed: ${error?.message ?? error}`);
    }
  });
  ctx.inject(['loader'], (scoped) => {
    void guardedSync(scoped, 'startup');
    const timer = setInterval(() => void guardedSync(scoped, 'refresh'), Math.max(60, Number(config.refreshSeconds)) * 1000);
    timer.unref?.();
    ctx.on('dispose', () => {
      stopped = true;
      clearInterval(timer);
    });
    ctx.on('credentials/reference-updated', (ref) => {
      if (ref === config.apiKeyEnv) void guardedSync(scoped, 'credential-changed');
    });
  });
}
