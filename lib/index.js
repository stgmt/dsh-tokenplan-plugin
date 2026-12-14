/**
 * dsh-tokenplan-plugin: registers the Tokenplan route inside dsh-llm-pi-ai.
 *
 * No model ids live in this package. The catalog is read from the gateway
 * (`GET {baseURL}/models`) at startup and on a timer, then written into the
 * `llm-pi-ai` row config. Without a key or catalog the previous configuration
 * stays untouched and the route simply does not appear.
 */

const DEFAULTS = {
  baseURL: 'https://tokenplan.aipomogator.ru/v1',
  apiKeyEnv: 'TOKENPLAN_API_KEY',
  providerId: 'tokenplan',
  displayName: 'Tokenplan',
  refreshSeconds: 600,
  defaultContextWindow: 1000000,
  defaultMaxTokens: 128000,
  timeoutMs: 15000,
};

export const name = 'dsh-tokenplan-plugin';

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) };
  const targetEntry = config.targetEntry ?? 'llm-pi-ai';
  const candidates = [targetEntry, `include:${targetEntry}`];
  let stopped = false;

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
      signal: AbortSignal.timeout(Number(config.timeoutMs)),
    });
    if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
    const payload = await response.json();
    const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
    return list.map((item) => (typeof item === 'string' ? item : item?.id)).filter((id) => typeof id === 'string' && id);
  }

  function routeFor(models) {
    return {
      displayName: config.displayName,
      api: 'openai-completions',
      baseURL: config.baseURL,
      apiKeyEnv: config.apiKeyEnv,
      defaultContextWindow: config.defaultContextWindow,
      defaultMaxTokens: config.defaultMaxTokens,
      models: models.map((id) => ({ id, name: id })),
      retryPolicy: { mode: 'normal', maxRetries: 3 },
    };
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

  async function syncWith(scoped, reason) {
    if (stopped) return;
    const apiKey = await resolveKey(scoped);
    if (!apiKey) {
      log('error', `no ${config.apiKeyEnv}; route ${config.providerId} not registered (${reason})`);
      return;
    }
    const models = await fetchCatalog(apiKey);
    if (models.length === 0) {
      log('error', `catalog is empty; route ${config.providerId} not registered (${reason})`);
      return;
    }
    for (const id of candidates) {
      let entry;
      try {
        entry = scoped.loader.resolve(id);
      } catch {
        entry = undefined;
      }
      if (!entry) continue;
      const current = entry?.options?.config ?? {};
      const providers = { ...(current.providers ?? {}), [config.providerId]: routeFor(models) };
      await scoped.loader.update(id, { config: { ...current, providers } });
      log('info', `route ${config.providerId}: ${models.length} model(s) into ${id} (${reason})`);
      return;
    }
    log('error', `llm-pi-ai entry not found among ${candidates.join(', ')} (${reason})`);
  }

  const guardedSync = async (scoped, reason) => {
    try {
      await syncWith(scoped, reason);
    } catch (error) {
      log('error', `catalog sync failed (${reason}): ${error?.message ?? error}`);
    }
  };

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