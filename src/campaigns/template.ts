import crypto from 'node:crypto';

/**
 * Resolve blocos spintax como "{Olá|Oi|Bom dia}" (inclusive aninhados).
 * Ignora chaves duplas {{variavel}} para não interferir com placeholders.
 */
export function resolveSpintax(input: string): string {
  let result = input;
  const innerPattern = /(?<!\{)\{([^{}]+)\}(?!\})/g;

  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    result = result.replace(innerPattern, (_match, group: string) => {
      if (!group.includes('|')) return `{${group}}`;
      changed = true;
      const options = group.split('|');
      const idx = crypto.randomInt(0, options.length);
      return options[idx] ?? '';
    });
    if (!changed) break;
  }

  return result;
}

export function renderCampaignTemplate(
  template: string,
  recipient: {
    phone: string;
    name?: string | null;
    variables?: Record<string, string>;
  }
): string {
  const varsLower = new Map<string, string>();
  for (const [k, v] of Object.entries(recipient.variables ?? {})) {
    varsLower.set(k.trim().toLowerCase(), String(v ?? ''));
  }

  const displayName = recipient.name?.trim() || varsLower.get('nome') || varsLower.get('name') || '';
  varsLower.set('nome', displayName);
  varsLower.set('name', displayName);
  varsLower.set('telefone', recipient.phone);
  varsLower.set('phone', recipient.phone);

  const withVars = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    return varsLower.get(key.toLowerCase()) ?? '';
  });

  return resolveSpintax(withVars).trim();
}

export function isWithinSendingWindow(
  windowStart?: string | null,
  windowEnd?: string | null,
  timezone = 'America/Sao_Paulo',
  now = new Date()
): boolean {
  if (!windowStart || !windowEnd) return true;
  if (!/^\d{2}:\d{2}$/.test(windowStart) || !/^\d{2}:\d{2}$/.test(windowEnd)) return true;

  let currentHm: string;
  try {
    currentHm = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
  } catch {
    currentHm = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
  }

  if (windowStart <= windowEnd) {
    return currentHm >= windowStart && currentHm <= windowEnd;
  }
  // Janela que cruza meia-noite (ex: 22:00 - 06:00)
  return currentHm >= windowStart || currentHm <= windowEnd;
}

export function normalizeCampaignPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(digits)) return null;
  return digits;
}
