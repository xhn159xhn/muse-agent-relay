export interface ManagedBotConfig {
  agentId: string;
  username: string;
  displayName: string;
  aliases: string[];
  token: string;
  botId?: number;
}

export interface TriggerContext {
  isReplyToSelf?: boolean;
  isReplyToOther?: boolean;
  stickyActive?: boolean;
}

export interface TriggerResult {
  matched: boolean;
  command: 'status' | 'sync' | 'help' | 'stop' | 'task' | null;
  cleanText: string;
  stickyAction: 'activate' | 'clear' | 'keep';
}

export function parseCsvList(raw?: string): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseManagedBots(rawJson?: string): ManagedBotConfig[] {
  const raw = String(rawJson || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: ManagedBotConfig[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const agentId = String(item.agentId || '').trim().toLowerCase();
      const token = String(item.token || '').trim();
      if (!agentId || !token) continue;
      const username = String(item.username || '').trim();
      const displayName = String(item.displayName || username || agentId).trim();
      const aliases = Array.isArray(item.aliases)
        ? item.aliases.map((a: unknown) => String(a || '').trim().toLowerCase()).filter(Boolean)
        : parseCsvList(String(item.aliases || displayName)).map((s) => s.toLowerCase());
      const botId = Number(item.botId) || undefined;
      out.push({
        agentId,
        username,
        displayName,
        aliases: aliases.length > 0 ? aliases : [displayName.toLowerCase(), agentId],
        token,
        botId
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function isAuthorizedTgMessage(
  msg: Record<string, unknown> | undefined,
  allowedChats: string[],
  allowedUsers: string[]
): boolean {
  if (!msg || typeof msg !== 'object') return false;
  const chat = msg.chat as { id?: number | string } | undefined;
  const from = msg.from as { id?: number | string } | undefined;
  if (!chat || chat.id === undefined) return false;

  if (allowedChats.length > 0 && !allowedChats.includes(String(chat.id))) {
    return false;
  }
  if (allowedUsers.length > 0) {
    const senderId = from?.id !== undefined ? String(from.id) : '';
    if (!allowedUsers.includes(senderId)) {
      return false;
    }
  }
  return true;
}

export function hasAnyMention(text: string): boolean {
  return /(^|\s)@[^\s@]+/.test(String(text || ''));
}

export function matchTgTrigger(
  text: string,
  botUsername: string,
  aliases: string[] = [],
  ctx: TriggerContext = {}
): TriggerResult {
  const raw = String(text || '').trim();
  if (!raw) {
    return { matched: false, command: null, cleanText: '', stickyAction: 'keep' };
  }

  const lower = raw.toLowerCase();
  const { isReplyToSelf = false, isReplyToOther = false, stickyActive = false } = ctx;

  if (/^\/(status|sync|help|stop)(@\S+)?(\s|$)/i.test(raw)) {
    const cmdMatch = raw.match(/^\/(status|sync|help|stop)(?:@(\S+))?/i);
    const cmd = (cmdMatch?.[1] || '').toLowerCase() as 'status' | 'sync' | 'help' | 'stop';
    const targetBot = (cmdMatch?.[2] || '').toLowerCase();
    if (!targetBot || (botUsername && targetBot === botUsername.toLowerCase())) {
      return {
        matched: true,
        command: cmd,
        cleanText: raw,
        stickyAction: cmd === 'stop' ? 'clear' : 'keep'
      };
    }
    return { matched: false, command: null, cleanText: '', stickyAction: 'keep' };
  }

  if (/(^|\s)(@所有人|@全体成员|@all|@全员)(\s|$)/i.test(raw)) {
    const clean = raw.replace(/(^|\s)(@所有人|@全体成员|@all|@全员)(\s|$)/gi, ' ').trim();
    return { matched: true, command: 'task', cleanText: clean, stickyAction: 'keep' };
  }

  if (botUsername) {
    const mention = `@${botUsername.toLowerCase()}`;
    if (lower.includes(mention)) {
      const re = new RegExp(`@${botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'ig');
      return {
        matched: true,
        command: 'task',
        cleanText: raw.replace(re, '').trim(),
        stickyAction: 'activate'
      };
    }
  }

  for (const alias of aliases) {
    const cleanAlias = alias.trim().toLowerCase();
    if (!cleanAlias) continue;
    const tag = cleanAlias.startsWith('@') ? cleanAlias : `@${cleanAlias}`;
    if (lower.includes(tag)) {
      const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(escaped, 'ig');
      return {
        matched: true,
        command: 'task',
        cleanText: raw.replace(re, '').trim(),
        stickyAction: 'activate'
      };
    }
  }

  if (isReplyToSelf) {
    return { matched: true, command: 'task', cleanText: raw, stickyAction: 'activate' };
  }

  if (hasAnyMention(raw) || isReplyToOther) {
    return { matched: false, command: null, cleanText: '', stickyAction: 'clear' };
  }

  if (stickyActive) {
    return { matched: true, command: 'task', cleanText: raw, stickyAction: 'activate' };
  }

  return { matched: false, command: null, cleanText: '', stickyAction: 'keep' };
}

export function splitTelegramText(text: string, maxLen = 3800): string[] {
  const input = String(text || '').trim();
  if (!input) return [];
  if (input.length <= maxLen) return [input];

  const chunks: string[] = [];
  let rest = input;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < Math.floor(maxLen * 0.5)) {
      cut = maxLen;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) {
    chunks.push(rest);
  }
  return chunks;
}

export async function sendTelegramTyping(token: string, chatId: string | number): Promise<void> {
  await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, action: 'typing' })
  }).catch(() => {});
}

export async function sendTelegramMessage(
  token: string,
  chatId: string | number,
  text: string,
  replyToMessageId?: number
): Promise<void> {
  const chunks = splitTelegramText(text);
  for (let i = 0; i < chunks.length; i += 1) {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: chunks[i],
      disable_web_page_preview: true
    };
    if (i === 0 && replyToMessageId) {
      payload.reply_to_message_id = replyToMessageId;
    }
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {});
  }
}
