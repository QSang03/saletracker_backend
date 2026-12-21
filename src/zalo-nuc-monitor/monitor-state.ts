export const OFFLINE_MS = 3 * 60_000;
export const REMINDER_MS = 5 * 60_000;

export const loginFailures = {
  browser: 'Không mở được trình duyệt hoặc trang đăng nhập',
  qr_capture: 'Không tạo được mã QR',
  after_scan: 'Zalo không hoàn tất đăng nhập sau khi quét QR',
  invalid_session: 'Phiên Zalo không hợp lệ',
  save_session: 'Không lưu được liên kết hoặc phiên Zalo',
  technical: 'Lỗi kỹ thuật trong luồng đăng nhập Zalo',
} as const;

export type LoginOutcome = keyof typeof loginFailures | 'success';
export type Signal =
  | { kind: 'heartbeat'; loginHealthy: boolean; ip?: string | null }
  | { kind: 'health-probe'; healthy: boolean }
  | { kind: 'login'; outcome: LoginOutcome; attemptAt: number }
  | { kind: 'ip'; ip: string | null }
  | { kind: 'tick' };

export type MessageKind = 'incident' | 'recovery' | 'ip';
export interface PendingMessage {
  text: string;
  dueAt: number;
  expiresAt?: number;
}

export interface MonitorState {
  offline: boolean;
  lastSeenAt: number;
  usesHealthProbes?: boolean;
  unhealthyChecks: number;
  serviceUnavailable: boolean;
  loginFailure?: keyof typeof loginFailures;
  loginAttemptAt: number;
  ip?: string;
  ipCandidate?: string;
  nextReminderAt?: number;
  pending: Partial<Record<MessageKind, PendingMessage>>;
}

export const MONITOR_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const MINUTES_PER_DAY = 24 * 60;
const STARTUP_GRACE_MINUTES = OFFLINE_MS / 60_000;

interface MonitorSchedule {
  startMinutes: number;
  durationMinutes: number;
  holidayDates?: ReadonlySet<string>;
}

function parseClock(value: string): number {
  const clock = value.trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)) {
    throw new Error('Giờ giám sát NUC phải theo định dạng HH:mm (00:00–23:59)');
  }
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

export function parseWorkingHours(start = '07:45', end = '19:15'): MonitorSchedule {
  const startMinutes = parseClock(start);
  const endMinutes = parseClock(end);
  const durationMinutes = (endMinutes - startMinutes + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  if (durationMinutes <= STARTUP_GRACE_MINUTES) {
    throw new Error('Khung giờ giám sát NUC phải dài hơn 3 phút khởi động');
  }
  return { startMinutes, durationMinutes };
}

const DEFAULT_WORKING_HOURS = parseWorkingHours();
const workClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: MONITOR_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const workWeekday = new Intl.DateTimeFormat('en-GB', {
  timeZone: MONITOR_TIME_ZONE,
  weekday: 'short',
});

const workDate = new Intl.DateTimeFormat('en-CA', { timeZone: MONITOR_TIME_ZONE });

function isRestDay(now: number, schedule: MonitorSchedule): boolean {
  return workWeekday.format(now) === 'Sun' ||
    (schedule.holidayDates?.has(workDate.format(now)) ?? false);
}

function localMinuteOfDay(now: number): number {
  const [hour, minute] = workClock.format(now).split(':').map(Number);
  return hour * 60 + minute;
}

function minutesSinceOpening(now: number, hours: MonitorSchedule): number {
  return (localMinuteOfDay(now) - hours.startMinutes + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

export function canCheckNuc(now: number, hours = DEFAULT_WORKING_HOURS): boolean {
  if (isRestDay(now, hours)) return false;
  // The NUC is shut down by schedule. Give it time to boot at opening.
  const elapsed = minutesSinceOpening(now, hours);
  return elapsed >= STARTUP_GRACE_MINUTES && elapsed < hours.durationMinutes;
}

export function nextDueMessage(state: MonitorState, now: number, hours = DEFAULT_WORKING_HOURS): MessageKind | undefined {
  const inWorkingHours = !isRestDay(now, hours) && minutesSinceOpening(now, hours) < hours.durationMinutes;

  const messageKinds: MessageKind[] = ['recovery', 'incident', 'ip'];
  for (const kind of messageKinds) {
    const pending = state.pending[kind];
    if (pending?.expiresAt !== undefined && pending.expiresAt <= now) {
      delete state.pending[kind];
    }
  }

  if (!inWorkingHours) return;
  return messageKinds.find((kind) => (state.pending[kind]?.dueAt ?? Infinity) <= now);
}

export function initialState(now: number): MonitorState {
  return {
    offline: false,
    lastSeenAt: now,
    unhealthyChecks: 0,
    serviceUnavailable: false,
    loginAttemptAt: 0,
    pending: {},
  };
}

function activeIssues(state: MonitorState) {
  return {
    offline: state.offline ? 'NUC mất kết nối' : undefined,
    service: state.serviceUnavailable ? 'Dịch vụ đăng nhập Zalo không phản hồi' : undefined,
    login: state.loginFailure ? loginFailures[state.loginFailure] : undefined,
  };
}

const recoveryText = {
  offline: 'NUC đã kết nối lại',
  service: 'Dịch vụ đăng nhập Zalo đã phản hồi',
  login: 'Đăng nhập Zalo đã thành công và phiên đã được lưu',
} as const;
const issueKeys = ['offline', 'service', 'login'] as const;

export function applySignal(state: MonitorState, signal: Signal, now: number, hours = DEFAULT_WORKING_HOURS) {
  const before = activeIssues(state);
  if (signal.kind === 'heartbeat') {
    state.lastSeenAt = now;
    state.unhealthyChecks = signal.loginHealthy
      ? 0
      : Math.min(2, state.unhealthyChecks + 1);
    state.serviceUnavailable = state.unhealthyChecks === 2;
  } else if (signal.kind === 'health-probe') {
    state.usesHealthProbes = true;
    state.unhealthyChecks = 0;
    state.serviceUnavailable = false;
    if (signal.healthy) state.lastSeenAt = now;
  }
  const ip = 'ip' in signal ? signal.ip : undefined;
  if (ip !== undefined) {
    if (!ip || ip === state.ip) {
      delete state.ipCandidate;
    } else if (!state.ip) {
      state.ip = ip;
    } else if (ip === state.ipCandidate) {
      state.pending.ip = {
        text: `IP public đi Zalo thay đổi: ${state.ip} → ${ip}`,
        dueAt: now,
      };
      state.ip = ip;
      delete state.ipCandidate;
    } else {
      state.ipCandidate = ip;
    }
  }

  const heartbeatExpired = now - state.lastSeenAt >= OFFLINE_MS;
  if (!canCheckNuc(now, hours)) {
    state.offline = false;
  } else if (signal.kind === 'health-probe') {
    // A polled NUC is offline only when an actual check fails, not between checks.
    state.offline = !signal.healthy;
  } else if (!state.usesHealthProbes) {
    state.offline = heartbeatExpired;
  }
  if (state.offline || (!state.usesHealthProbes && heartbeatExpired)) delete state.ipCandidate;

  // An older attempt must not reopen a fault after a newer verified login.
  if (signal.kind === 'login' && (
    signal.attemptAt > state.loginAttemptAt ||
    (signal.attemptAt === state.loginAttemptAt && signal.outcome === 'success' && state.loginFailure)
  )) {
    state.loginAttemptAt = signal.attemptAt;
    if (signal.outcome === 'success') delete state.loginFailure;
    else state.loginFailure = signal.outcome;
  }

  const current = activeIssues(state);
  const after = issueKeys.flatMap((key) => current[key] ?? []);
  const opened = issueKeys.filter((key) => current[key] && !before[key]);
  const cleared = issueKeys.filter((key) => before[key] && !current[key]);
  const hasConnection = signal.kind === 'heartbeat' ||
    (signal.kind === 'health-probe' && signal.healthy);
  const recovered = cleared.filter((key) => key !== 'offline' || hasConnection);
  if (recovered.length) {
    state.pending.recovery = {
      text: `Đã khôi phục: ${recovered.map((key) => recoveryText[key]).join('; ')}. ${after.length ? `Còn lỗi: ${after.join('; ')}.` : ''}`.trim(),
      dueAt: now,
      expiresAt: now + REMINDER_MS,
    };
  }

  if (opened.length && !recovered.length) delete state.pending.recovery;

  if (!after.length) {
    delete state.pending.incident;
    delete state.nextReminderAt;
    return;
  }

  const pending = state.pending.incident;
  const reminderDue = now >= (state.nextReminderAt ?? now);
  if (opened.length || reminderDue) state.nextReminderAt = now + REMINDER_MS;

  // Keep delivery backoff while refreshing the message for the current faults.
  const faultChanged = cleared.length > 0 || before.login !== current.login;
  if (opened.length || reminderDue || (pending && faultChanged)) {
    const isAlert = opened.length > 0 || pending?.text.startsWith('Cảnh báo:');
    const title = isAlert ? 'Cảnh báo' : 'Nhắc lại';
    state.pending.incident = {
      text: `${title}: ${after.join('; ')}.`,
      dueAt: pending?.dueAt ?? now,
    };
  }
}
