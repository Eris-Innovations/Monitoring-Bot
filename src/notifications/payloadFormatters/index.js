/**
 * DAM-17: payload formatters for the webhook adapter.
 *
 * The notification framework's `buildMessage` returns a Discord-shaped
 * payload (`{ embeds: [EmbedBuilder] }`). For non-Discord targets we
 * need to translate that into the receiver's expected JSON shape.
 *
 * Three formatters ship with v1:
 *   - discord  : pass-through with embed serialization (Discord's
 *                webhook API accepts the same shape as the bot API)
 *   - slack    : header + section + context blocks
 *   - generic  : flat JSON for arbitrary HTTP receivers
 *
 * Each formatter receives `{ message, target, type, payload }` where:
 *   - message  : the Discord-shaped `{ embeds, content? }` from buildMessage
 *   - target   : the recipient envelope (url, format, headers, username, ...)
 *   - type     : registered notification type key (e.g. 'app_launch')
 *   - payload  : the original payload passed to `dispatch()` —
 *                useful for the generic formatter to surface
 *                machine-readable correlation fields.
 *
 * Adding a new formatter is a one-file change: implement
 * `formatXyzPayload({ message, target, type, payload })` and add a case
 * in webhookAdapter.selectFormatter.
 */

/**
 * Pure: extract `{ title, description, footer, color, timestamp,
 * fields }` from the first embed in a Discord-shaped message. The
 * EmbedBuilder stores raw fields under `.data`; raw objects expose
 * them at the top level. We handle both.
 *
 * Returns `null` when there's no usable embed (caller decides whether
 * to fall back to `message.content`).
 */
export function pickPrimaryEmbed(message) {
  if (!message) return null;
  const embeds = message.embeds;
  if (!Array.isArray(embeds) || embeds.length === 0) return null;
  const first = embeds[0];
  return first?.data ?? first ?? null;
}

/**
 * Discord webhook payload. The shape matches the bot-message shape so
 * an embed built with EmbedBuilder serializes cleanly. We also include
 * `username` / `avatar_url` overrides when the target supplies them
 * — webhooks can customize the displayed bot name per call.
 *
 * Discord webhooks accept the exact same `embeds[]` shape EmbedBuilder
 * produces, so we just serialize via `.toJSON()` when available.
 */
export function formatDiscordPayload({ message, target /* , type, payload */ }) {
  const body = {};
  if (target?.username) body.username = target.username;
  if (target?.avatarUrl) body.avatar_url = target.avatarUrl;
  if (typeof message?.content === 'string' && message.content.length > 0) {
    body.content = message.content;
  }
  if (Array.isArray(message?.embeds) && message.embeds.length > 0) {
    body.embeds = message.embeds.map((e) => {
      // EmbedBuilder exposes both `.toJSON()` and `.data`. Prefer JSON
      // because it handles enum→string conversion (e.g. color int).
      if (typeof e?.toJSON === 'function') {
        try {
          return e.toJSON();
        } catch {
          // Fall through to `.data` shape.
        }
      }
      return e?.data ?? e;
    });
  }
  // Discord rejects an empty body — at least one of `content` /
  // `embeds` must be present. Defensive default for callers that
  // somehow produce an empty message.
  if (!body.content && !body.embeds) {
    body.content = '(empty notification)';
  }
  return body;
}

/**
 * Slack incoming-webhook payload. Builds a `header` + `section` +
 * `context` block sequence — the bog-standard Slack notification
 * layout. `text` is the plain-text fallback shown in mobile
 * notifications when blocks aren't rendered.
 *
 * Discord-style markdown (`**bold**`) is translated to Slack mrkdwn
 * (`*bold*`) so existing alert templates render correctly without
 * authoring two sets of strings.
 */
export function formatSlackPayload({ message /* , target, type, payload */ }) {
  const embed = pickPrimaryEmbed(message);
  if (!embed) {
    const text = typeof message?.content === 'string' ? message.content : '(empty notification)';
    return { text };
  }

  const title = embed.title ?? '';
  const description = discordMarkdownToSlackMrkdwn(embed.description ?? '');
  const footer = embed.footer?.text ?? null;

  const blocks = [];
  if (title) {
    blocks.push({
      type: 'header',
      text: { type: 'plain_text', text: truncatePlainText(title, 150), emoji: true },
    });
  }
  if (description) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: truncatePlainText(description, 3000) },
    });
  }
  if (footer) {
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: truncatePlainText(discordMarkdownToSlackMrkdwn(footer), 200),
        },
      ],
    });
  }

  return {
    // `text` is required by Slack for accessibility / notifications.
    text: title || description || '(notification)',
    blocks,
  };
}

/**
 * Generic JSON receiver payload — flat shape for arbitrary external
 * services (Zapier hooks, n8n, custom backends). Exposes the embed
 * fields AND the original notification type + payload so receivers
 * have machine-readable context, not just rendered text.
 *
 * Schema-stability is the priority here: downstream automations might
 * pin on these fields, so additions should be additive.
 */
export function formatGenericPayload({ message, target, type, payload }) {
  const embed = pickPrimaryEmbed(message);
  return {
    type: type ?? null,
    title: embed?.title ?? null,
    body: embed?.description ?? null,
    footer: embed?.footer?.text ?? null,
    color: typeof embed?.color === 'number' ? embed.color : null,
    timestamp: embed?.timestamp ?? new Date().toISOString(),
    content: typeof message?.content === 'string' ? message.content : null,
    payload: payload ?? null,
    source: target?.username ?? 'monitoring-bot',
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * Pure: minimal Discord → Slack markdown bridge. We only translate
 * the constructs our templates actually use; anything else passes
 * through unchanged so external receivers see what authors typed.
 */
export function discordMarkdownToSlackMrkdwn(text) {
  if (typeof text !== 'string') return '';
  return (
    text
      // **bold** → *bold* (Slack uses single asterisks for bold)
      .replace(/\*\*(.+?)\*\*/g, '*$1*')
      // Discord relative timestamps `<t:UNIX:R>` aren't supported in
      // Slack — strip the markup and just keep "recently" hint. The
      // raw ISO ts is already exposed via the type's audit metadata.
      .replace(/<t:(\d+):R>/g, '<!date^$1^{date_short_pretty} {time}|recently>')
  );
}

function truncatePlainText(s, max) {
  if (typeof s !== 'string') return '';
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}
