import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function compareSnowflakes(a, b) {
  try {
    const ba = BigInt(String(a ?? '0'));
    const bb = BigInt(String(b ?? '0'));
    if (ba < bb) return -1;
    if (ba > bb) return 1;
    return 0;
  } catch {
    return String(a ?? '').localeCompare(String(b ?? ''));
  }
}

export async function loadPrintHistory(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const map = parsed && typeof parsed.lastPrintedMessageIds === 'object' && parsed.lastPrintedMessageIds !== null
      ? { ...parsed.lastPrintedMessageIds }
      : {};
    return { lastPrintedMessageIds: map };
  } catch {
    return { lastPrintedMessageIds: {} };
  }
}

export async function savePrintHistory(filePath, state) {
  await mkdir(dirname(filePath), { recursive: true });
  const payload = {
    lastPrintedMessageIds: state?.lastPrintedMessageIds ?? {},
    updatedAt: new Date().toISOString()
  };
  await writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

export function updateLastPrintedMessageId(state, channelId, messageId) {
  if (!state || !channelId || !messageId) return false;
  if (!state.lastPrintedMessageIds) state.lastPrintedMessageIds = {};
  const prev = state.lastPrintedMessageIds[channelId];
  if (prev && compareSnowflakes(messageId, prev) <= 0) {
    return false;
  }
  state.lastPrintedMessageIds[channelId] = String(messageId);
  return true;
}

export function seedChannelLastMessageId(state, channelId, latestMessageId) {
  if (!state || !channelId || !latestMessageId) return false;
  if (!state.lastPrintedMessageIds) state.lastPrintedMessageIds = {};
  if (state.lastPrintedMessageIds[channelId]) return false;
  state.lastPrintedMessageIds[channelId] = String(latestMessageId);
  return true;
}

export function hasBotPrintedReaction(message, botUserId, printedReactions = []) {
  if (!message || !botUserId) return false;
  const targets = new Set(printedReactions.filter(Boolean));
  if (targets.size === 0) return false;
  const cache = message.reactions?.cache;
  if (!cache) return false;
  const values = typeof cache.values === 'function' ? [...cache.values()] : Array.isArray(cache) ? cache : [];
  for (const reaction of values) {
    const emojiKey = reaction.emoji?.toString?.() ?? reaction.emoji?.name ?? '';
    if (!targets.has(emojiKey)) continue;
    if (reaction.me === true) return true;
    const users = reaction.users?.cache;
    if (users && typeof users.has === 'function' && users.has(botUserId)) return true;
  }
  return false;
}

export function selectCatchupMessages(messages, options = {}) {
  const {
    lastPrintedMessageId = null,
    botUserId = '',
    printedReactions = ['✅', '🧻'],
    maxAgeMs = 24 * 60 * 60 * 1000,
    maxMessages = 30,
    now = Date.now(),
    isPrintable = () => true
  } = options;

  if (!lastPrintedMessageId) return [];

  const list = Array.isArray(messages) ? messages : [...(messages?.values?.() ?? [])];
  const filtered = list.filter((msg) => {
    if (!msg?.id) return false;
    if (compareSnowflakes(msg.id, lastPrintedMessageId) <= 0) return false;
    if (botUserId && msg.author?.id === botUserId) return false;
    if (maxAgeMs > 0 && Number.isFinite(msg.createdTimestamp) && now - msg.createdTimestamp > maxAgeMs) {
      return false;
    }
    if (hasBotPrintedReaction(msg, botUserId, printedReactions)) return false;
    if (!isPrintable(msg)) return false;
    return true;
  });

  filtered.sort((a, b) => compareSnowflakes(a.id, b.id));
  return maxMessages > 0 ? filtered.slice(0, maxMessages) : filtered;
}
