import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { channelAdapter } from './adapters/channelAdapter.js';
import { dmAdapter } from './adapters/dmAdapter.js';
import { createWebhookAdapter } from './adapters/webhookAdapter.js';
import { NotificationService } from './notificationService.js';
import { appLaunchType } from './types/appLaunch.js';
import { presenceStatusType } from './types/presenceStatus.js';

/**
 * DAM-15: Singleton + bootstrap for the notification framework.
 *
 * On first access, builds a NotificationService and registers:
 *   - default adapters (dm, channel)
 *   - all known notification types
 *
 * Services like AlertService import `getNotificationService()` and
 * call `dispatch(...)` from there. Tests can either:
 *   - use this singleton (call `resetNotificationServiceSingleton()`
 *     in setup/teardown to keep state clean), OR
 *   - construct their own `new NotificationService(...)` and register
 *     only the adapters/types they care about.
 *
 * The service is "client-aware" only in the sense that adapters
 * receive already-resolved Discord objects from the caller. The
 * framework itself never reaches for `client.guilds.fetch` — that
 * decoupling is what makes the framework cleanly testable with fakes.
 */

let defaultInstance = null;

export function getNotificationService() {
  if (!defaultInstance) {
    defaultInstance = createDefaultNotificationService();
  }
  return defaultInstance;
}

export function resetNotificationServiceSingleton() {
  defaultInstance = null;
}

function createDefaultNotificationService() {
  const service = new NotificationService({
    retryOptions: config?.notifications?.retry,
    log: logger,
  });
  // Default adapters — order doesn't matter; lookup is by name.
  service.registerAdapter(dmAdapter);
  service.registerAdapter(channelAdapter);
  // DAM-17: webhook adapter. Configured via per-alert-type
  // webhookUrl/webhookFormat env vars; services route to 'webhook' on
  // demand. Adapter respects config.notifications.webhook.* defaults
  // when constructed via createWebhookAdapter, but the default-export
  // singleton uses built-in defaults — that's fine because each call
  // site overrides timeoutMs / format via the target envelope.
  service.registerAdapter(
    createWebhookAdapter({
      defaultTimeoutMs: config?.notifications?.webhook?.timeoutMs,
      defaultUserAgent: config?.notifications?.webhook?.userAgent,
      defaultFormat: config?.notifications?.webhook?.defaultFormat,
    }),
  );
  // Default types. New types should be added here OR self-register
  // from their service module's top-level (e.g. alertService doing
  // `getNotificationService().registerType(appLaunchType)` on load).
  // We pre-register here to avoid relying on import-side effects.
  service.registerType(appLaunchType);
  service.registerType(presenceStatusType);
  return service;
}

// Convenience re-exports so callers don't need deep imports.
export { NotificationService } from './notificationService.js';
export { classifyError, isUnreachableUserError } from './errors.js';
export { computeBackoffMs, deliverWithRetry, DEFAULT_RETRY_OPTIONS } from './retry.js';
export { channelAdapter, CHANNEL_ADAPTER_NAME } from './adapters/channelAdapter.js';
export { dmAdapter, DM_ADAPTER_NAME } from './adapters/dmAdapter.js';
export {
  webhookAdapter,
  createWebhookAdapter,
  sanitizeWebhookUrl,
  WEBHOOK_ADAPTER_NAME,
  SUPPORTED_FORMATS as WEBHOOK_SUPPORTED_FORMATS,
} from './adapters/webhookAdapter.js';
export {
  formatDiscordPayload,
  formatSlackPayload,
  formatGenericPayload,
  discordMarkdownToSlackMrkdwn,
  pickPrimaryEmbed,
} from './payloadFormatters/index.js';
export { appLaunchType, APP_LAUNCH_TYPE_KEY } from './types/appLaunch.js';
export { presenceStatusType, PRESENCE_STATUS_TYPE_KEY } from './types/presenceStatus.js';
