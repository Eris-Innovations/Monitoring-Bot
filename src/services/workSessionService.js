import { ActivityLog, PresenceLog, UserMonitoring } from '../database/models/index.js';
import { extractMemberInfo } from './memberLifecycleTracker.js';

const VALID_STATUSES = new Set(['online', 'idle', 'dnd', 'offline']);

function normalizeStatus(status) {
  if (!status) return null;
  return VALID_STATUSES.has(status) ? status : null;
}

function currentStatusFor(member, fallback = null) {
  return (
    normalizeStatus(member?.presence?.status) ??
    normalizeStatus(member?.user?.presence?.status) ??
    normalizeStatus(fallback) ??
    'offline'
  );
}

function sumIntervals(intervals) {
  return intervals.reduce((sum, interval) => sum + Math.max(0, interval.end - interval.start), 0);
}

function overlapMs(a, b) {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return Math.max(0, end - start);
}

function overlapTotalMs(intervalsA, intervalsB) {
  let total = 0;
  for (const a of intervalsA) {
    for (const b of intervalsB) {
      total += overlapMs(a, b);
    }
  }
  return total;
}

function buildStatusDurations({ startedAt, endedAt, startedStatus, transitions, finalStatus }) {
  const durations = { online: 0, idle: 0, dnd: 0, offline: 0 };
  const startMs = startedAt.getTime();
  const endMs = endedAt.getTime();
  if (endMs <= startMs) return durations;

  let cursor = startMs;
  let status = normalizeStatus(startedStatus) ?? 'offline';

  for (const transition of transitions) {
    const at = new Date(transition.timestamp).getTime();
    if (at <= cursor || at > endMs) continue;
    durations[status] += at - cursor;
    cursor = at;
    status = normalizeStatus(transition.currentStatus) ?? status;
  }

  durations[normalizeStatus(finalStatus) ?? status] += endMs - cursor;
  return durations;
}

function buildBreakIntervals({ startedAt, endedAt, breakEvents, activeBreakStartedAt }) {
  const intervals = [];
  let currentStart = null;
  const startMs = startedAt.getTime();
  const endMs = endedAt.getTime();

  for (const event of breakEvents) {
    const at = new Date(event.timestamp).getTime();
    if (event.activityType === 'break_start') {
      currentStart = at;
    } else if (event.activityType === 'break_end' && currentStart !== null) {
      intervals.push({ start: Math.max(currentStart, startMs), end: Math.min(at, endMs) });
      currentStart = null;
    }
  }

  if (currentStart !== null) {
    intervals.push({ start: Math.max(currentStart, startMs), end: endMs });
  } else if (activeBreakStartedAt instanceof Date) {
    intervals.push({ start: Math.max(activeBreakStartedAt.getTime(), startMs), end: endMs });
  }

  return intervals.filter((interval) => interval.end > interval.start);
}

function buildIdleIntervals({ startedAt, endedAt, startedStatus, transitions, finalStatus }) {
  const intervals = [];
  const startMs = startedAt.getTime();
  const endMs = endedAt.getTime();
  let cursor = startMs;
  let status = normalizeStatus(startedStatus) ?? 'offline';

  for (const transition of transitions) {
    const at = new Date(transition.timestamp).getTime();
    if (at <= cursor || at > endMs) continue;
    if (status === 'idle') intervals.push({ start: cursor, end: at });
    cursor = at;
    status = normalizeStatus(transition.currentStatus) ?? status;
  }

  if ((normalizeStatus(finalStatus) ?? status) === 'idle' && endMs > cursor) {
    intervals.push({ start: cursor, end: endMs });
  }

  return intervals;
}

async function ensureMonitoringRow(member) {
  const info = extractMemberInfo(member);
  if (!info) throw new Error('Unable to resolve member information for work-session tracking.');

  const now = new Date();
  await UserMonitoring.updateOne(
    { discordUserId: info.discordUserId, guildId: info.guildId },
    {
      $set: {
        username: info.username ?? undefined,
        displayName: info.displayName ?? undefined,
        isBot: info.isBot,
        isInGuild: true,
        joinedAt: info.joinedAt ?? undefined,
        leftAt: null,
      },
      $setOnInsert: {
        firstSeenAt: info.joinedAt ?? now,
        autoRegistered: true,
        monitoringEnabled: true,
        monitoringLevel: 'medium',
        monitoringReason: 'Created automatically by work-session tracking.',
        addedBy: null,
        notes: '',
        tags: ['work-session'],
        statusCounts: { online: 0, idle: 0, dnd: 0, offline: 0 },
        totalTransitions: 0,
        currentStatus: null,
        previousStatus: null,
        joinCount: 1,
        leaveCount: 0,
        sessionCount: 0,
        totalSessionMs: 0,
        totalBreakMs: 0,
      },
    },
    { upsert: true },
  );

  return UserMonitoring.findOne({ discordUserId: info.discordUserId, guildId: info.guildId });
}

async function logActivity({
  discordUserId,
  guildId,
  activityType,
  content,
  metadata = {},
  timestamp,
}) {
  return ActivityLog.create({
    discordUserId,
    guildId,
    activityType,
    channelId: null,
    channelName: null,
    content,
    metadata,
    timestamp,
  });
}

export async function startWorkSession(member) {
  const doc = await ensureMonitoringRow(member);
  if (doc.activeWorkSession?.startedAt) {
    return { alreadyActive: true, doc };
  }

  const now = new Date();
  const startedStatus = currentStatusFor(member, doc.currentStatus);
  doc.monitoringEnabled = true;
  doc.lastCheckInAt = now;
  doc.activeWorkSession = {
    startedAt: now,
    startedStatus,
    breakStartedAt: null,
    totalBreakMs: 0,
    breakCount: 0,
  };
  await doc.save();

  await logActivity({
    discordUserId: doc.discordUserId,
    guildId: doc.guildId,
    activityType: 'checkin',
    content: 'Checked in',
    metadata: { startedStatus },
    timestamp: now,
  });

  return { alreadyActive: false, doc };
}

export async function toggleBreak(member) {
  const doc = await ensureMonitoringRow(member);
  const session = doc.activeWorkSession;
  if (!session?.startedAt) {
    return { hasSession: false, doc };
  }

  const now = new Date();
  if (session.breakStartedAt) {
    const breakMs = Math.max(0, now.getTime() - new Date(session.breakStartedAt).getTime());
    session.totalBreakMs += breakMs;
    session.breakStartedAt = null;
    await doc.save();

    await logActivity({
      discordUserId: doc.discordUserId,
      guildId: doc.guildId,
      activityType: 'break_end',
      content: 'Break ended',
      metadata: { breakMs, sessionStartedAt: session.startedAt },
      timestamp: now,
    });

    return { hasSession: true, onBreak: false, breakMs, doc };
  }

  session.breakStartedAt = now;
  session.breakCount += 1;
  await doc.save();

  await logActivity({
    discordUserId: doc.discordUserId,
    guildId: doc.guildId,
    activityType: 'break_start',
    content: 'Break started',
    metadata: { sessionStartedAt: session.startedAt, breakCount: session.breakCount },
    timestamp: now,
  });

  return { hasSession: true, onBreak: true, doc };
}

export async function checkoutWorkSession(member) {
  const doc = await ensureMonitoringRow(member);
  const session = doc.activeWorkSession;
  if (!session?.startedAt) {
    return { hasSession: false, doc };
  }

  const endedAt = new Date();
  const startedAt = new Date(session.startedAt);
  const finalStatus = currentStatusFor(member, doc.currentStatus);
  const activeBreakStartedAt = session.breakStartedAt ? new Date(session.breakStartedAt) : null;

  if (activeBreakStartedAt) {
    const breakMs = Math.max(0, endedAt.getTime() - activeBreakStartedAt.getTime());
    session.totalBreakMs += breakMs;
    await logActivity({
      discordUserId: doc.discordUserId,
      guildId: doc.guildId,
      activityType: 'break_end',
      content: 'Break ended automatically during checkout',
      metadata: { breakMs, sessionStartedAt: startedAt, autoClosedByCheckout: true },
      timestamp: endedAt,
    });
  }

  const [transitions, breakEvents] = await Promise.all([
    PresenceLog.find({
      discordUserId: doc.discordUserId,
      guildId: doc.guildId,
      timestamp: { $gte: startedAt, $lte: endedAt },
    })
      .sort({ timestamp: 1 })
      .lean(),
    ActivityLog.find({
      discordUserId: doc.discordUserId,
      guildId: doc.guildId,
      activityType: { $in: ['break_start', 'break_end'] },
      timestamp: { $gte: startedAt, $lte: endedAt },
    })
      .sort({ timestamp: 1 })
      .lean(),
  ]);

  const statusDurations = buildStatusDurations({
    startedAt,
    endedAt,
    startedStatus: session.startedStatus,
    transitions,
    finalStatus,
  });
  const breakIntervals = buildBreakIntervals({
    startedAt,
    endedAt,
    breakEvents,
    activeBreakStartedAt,
  });
  const idleIntervals = buildIdleIntervals({
    startedAt,
    endedAt,
    startedStatus: session.startedStatus,
    transitions,
    finalStatus,
  });

  const totalSessionMs = Math.max(0, endedAt.getTime() - startedAt.getTime());
  const totalBreakMs = Math.max(session.totalBreakMs ?? 0, sumIntervals(breakIntervals));
  const idleMs = statusDurations.idle;
  const idleDuringBreakMs = overlapTotalMs(idleIntervals, breakIntervals);
  const idleOutsideBreakMs = Math.max(0, idleMs - idleDuringBreakMs);
  const netActiveMs = Math.max(0, totalSessionMs - totalBreakMs - idleOutsideBreakMs);

  const summary = {
    startedAt,
    endedAt,
    totalSessionMs,
    totalBreakMs,
    breakCount: session.breakCount ?? 0,
    statusDurations,
    idleMs,
    idleDuringBreakMs,
    idleOutsideBreakMs,
    netActiveMs,
    startedStatus: session.startedStatus ?? null,
    endedStatus: finalStatus,
    autoClosedBreak: Boolean(activeBreakStartedAt),
  };

  doc.lastCheckOutAt = endedAt;
  doc.sessionCount = (doc.sessionCount ?? 0) + 1;
  doc.totalSessionMs = (doc.totalSessionMs ?? 0) + totalSessionMs;
  doc.totalBreakMs = (doc.totalBreakMs ?? 0) + totalBreakMs;
  doc.activeWorkSession = null;
  await doc.save();

  await logActivity({
    discordUserId: doc.discordUserId,
    guildId: doc.guildId,
    activityType: 'checkout',
    content: 'Checked out',
    metadata: summary,
    timestamp: endedAt,
  });

  return { hasSession: true, summary, doc };
}
