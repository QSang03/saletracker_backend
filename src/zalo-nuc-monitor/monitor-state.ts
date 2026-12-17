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
const WORK_START_MINUTES = 7 * 60 + 45;
const WORK_END_MINUTES = 19 * 60 + 15;
const workClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: MONITOR_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function localMinuteOfDay(now: number): number {
  const [hour, minute] = workClock.format(now).split(':').map(Number);
  return hour * 60 + minute;
}

export function nextDueMessage(state: MonitorState, now: number): MessageKind | undefined {
  const localMinutes = localMinuteOfDay(now);
  const inWorkingHours = localMinutes >= WORK_START_MINUTES && localMinutes < WORK_END_MINUTES;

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

export function applySignal(state: MonitorState, signal: Signal, now: number) {
  const before = activeIssues(state);
  if (signal.kind === 'heartbeat') {
    state.lastSeenAt = now;
    state.unhealthyChecks = signal.loginHealthy
      ? 0
      : Math.min(2, state.unhealthyChecks + 1);
    state.serviceUnavailable = state.unhealthyChecks === 2;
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

  // The NUC is scheduled to be off overnight. Allow one heartbeat timeout
  // from the start of business hours before treating a missing NUC as offline.
  const localMinutes = localMinuteOfDay(now);
  const pastStartupGrace = localMinutes >= WORK_START_MINUTES + OFFLINE_MS / 60_000;
  const heartbeatExpired = now - state.lastSeenAt >= OFFLINE_MS;
  state.offline = heartbeatExpired && pastStartupGrace && localMinutes < WORK_END_MINUTES;
  if (heartbeatExpired) delete state.ipCandidate;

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
  const recovered = cleared.filter((key) => key !== 'offline' || signal.kind === 'heartbeat');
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
