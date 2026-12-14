/**
 * One event stream for all the daemon's pages in a browser.
 *
 * A browser opens at most six HTTP/1.1 connections to one host. Every Shell
 * and home page used to hold its own `EventSource` on
 * `/api/open-artifacts.events`, so six open pages (easy in a harness or a
 * plain-HTTP LAN host that keeps artifact tabs and library pages around) took
 * every connection, and any other request to the host waited forever.
 *
 * Where Web Locks (`navigator.locks`) is available (HTTPS and `localhost`),
 * the pages elect one leader with an exclusive lock: it holds the stream and
 * passes each message to the others on a `BroadcastChannel`. When it closes,
 * the lock goes to the next page waiting, which opens the stream.
 *
 * On insecure plain-HTTP LAN origins (`http://192.168.x.x`, `http://10.x.x.x`),
 * browsers omit `navigator.locks` while keeping `BroadcastChannel` and
 * `localStorage`. In that case, the pages fall back to a lease + broadcast
 * leader election so all tabs still share a single `EventSource`.
 */

/** The parts of `EventSource` used here. */
export interface SourceLike {
  onopen?: (() => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror?: (() => void) | null;
  close(): void;
}

/** The parts of `BroadcastChannel` used here. */
export interface ChannelLike {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

/** The parts of `navigator.locks` used here. */
export interface LocksLike {
  request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<unknown>): Promise<unknown>;
}

/** The parts of `localStorage` used for fallback leader leases. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Timing overrides for fallback election; tests pass small numbers. */
export interface FallbackTimings {
  leaseMs?: number;
  heartbeatMs?: number;
  checkMs?: number;
  claimWaitMs?: number;
  takeoverDelayMs?: number;
}

/** What {@link createSharedStream} runs on; tests pass fakes. */
export interface SharedStreamEnv {
  openSource: (url: string) => SourceLike;
  openChannel: (name: string) => ChannelLike;
  /** Web Locks manager, or `null`/omitted on insecure plain-HTTP origins where `navigator.locks` is absent. */
  locks?: LocksLike | null;
  /** Origin storage used to coordinate leader leases when `locks` is absent. */
  storage?: StorageLike | null;
  /** Registers a cleanup callback for tab unload (`pagehide`/`beforeunload`) so a fallback leader hands off immediately. */
  onUnload?: (fn: () => void) => () => void;
  /** Clock in ms for fallback lease timing; tests pass a fake. */
  now?: () => number;
  /** Optional timing overrides for fallback election. */
  timings?: FallbackTimings;
}

type ControlMessage =
  | { kind: 'error' }
  | { kind: 'who' }
  | { kind: 'leader'; id: string }
  | { kind: 'resign'; id: string };

function isControlMessage(value: unknown): value is ControlMessage {
  return typeof value === 'object' && value !== null && 'kind' in value && typeof (value as { kind?: unknown }).kind === 'string';
}

interface Lease {
  id: string;
  exp: number;
}

const DEFAULT_LEASE_MS = 6_000;
const DEFAULT_HEARTBEAT_MS = 2_000;
const DEFAULT_CHECK_MS = 1_500;
const DEFAULT_CLAIM_WAIT_MS = 80;
const DEFAULT_TAKEOVER_DELAY_MS = 40;

/** The browser's, or `null` where it lacks broadcast channels or EventSource. */
export function browserEnv(): SharedStreamEnv | null {
  if (typeof BroadcastChannel === 'undefined' || typeof EventSource === 'undefined') return null;
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { locks?: LocksLike }).locks;
  let storage: StorageLike | null = null;
  try {
    if (typeof localStorage !== 'undefined') storage = localStorage;
  } catch {
    storage = null;
  }
  const onUnload =
    typeof window === 'undefined'
      ? undefined
      : (fn: () => void) => {
          window.addEventListener('pagehide', fn);
          window.addEventListener('beforeunload', fn);
          return () => {
            window.removeEventListener('pagehide', fn);
            window.removeEventListener('beforeunload', fn);
          };
        };
  return {
    openSource: (url) => new EventSource(url) as unknown as SourceLike,
    openChannel: (name) => new BroadcastChannel(name) as unknown as ChannelLike,
    locks: locks ?? null,
    storage,
    onUnload,
  };
}

/** A stream shared by the pages: `listen` adds a listener of raw `data:` strings and returns a function that removes it. */
export interface SharedStream {
  listen(listener: (data: string) => void, onError?: () => void): () => void;
}

/**
 * The stream of `url`, shared with the other pages of this origin. It joins the
 * election with the first listener and leaves it (closing the stream if it was
 * holding it) when the last one goes.
 */
export function createSharedStream(url: string, env: SharedStreamEnv): SharedStream {
  const name = `open-artifacts.events ${url}`;
  const listeners = new Set<{ onData: (data: string) => void; onError?: () => void }>();

  const deliver = (data: string): void => {
    for (const listener of [...listeners]) {
      try {
        listener.onData(data);
      } catch {
        // One listener's failure does not keep the message from the others.
      }
    }
  };

  const deliverError = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener.onError?.();
      } catch {
        // One listener's failure does not keep the error from the others.
      }
    }
  };

  const attachSource = (source: SourceLike, getChannel: () => ChannelLike | null): void => {
    // A stream reopened after a disconnect, or a new tab took over. Consumers can refresh any missed changes.
    source.onopen = () => {
      deliver('');
      getChannel()?.postMessage('');
    };
    source.onmessage = (event) => {
      // A broadcast does not come back to its sender: this page hears it here.
      deliver(event.data);
      getChannel()?.postMessage(event.data);
    };
    source.onerror = () => {
      deliverError();
      getChannel()?.postMessage({ kind: 'error' } satisfies ControlMessage);
    };
  };

  // Path A: native Web Locks election (secure contexts: HTTPS / localhost).
  if (env.locks) {
    const locks = env.locks;
    let channel: ChannelLike | null = null;
    let abort: AbortController | null = null;
    let resign: (() => void) | null = null;

    const start = (): void => {
      channel = env.openChannel(name);
      channel.onmessage = (event) => {
        if (typeof event.data === 'string') deliver(event.data);
        else if (isControlMessage(event.data) && event.data.kind === 'error') deliverError();
      };
      const own = new AbortController();
      abort = own;
      locks
        .request(name, { signal: own.signal }, async () => {
          // Granted after this page stopped listening: let the next page have it.
          if (own.signal.aborted) return;
          const source = env.openSource(url);
          attachSource(source, () => channel);
          await new Promise<void>((resolve) => (resign = resolve));
          source.close();
        })
        .catch(() => {
          // Aborted while waiting for the lock.
        });
    };

    const stop = (): void => {
      abort?.abort();
      abort = null;
      resign?.();
      resign = null;
      channel?.close();
      channel = null;
    };

    return {
      listen(onData, onError) {
        const entry = { onData, onError };
        listeners.add(entry);
        if (listeners.size === 1) start();
        return () => {
          if (!listeners.delete(entry)) return;
          if (!listeners.size) stop();
        };
      },
    };
  }

  // Path B: BroadcastChannel + storage-lease fallback (plain-HTTP LAN origins without navigator.locks).
  const now = env.now ?? (() => Date.now());
  const storage = env.storage ?? null;
  const leaseMs = env.timings?.leaseMs ?? DEFAULT_LEASE_MS;
  const heartbeatMs = env.timings?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const checkMs = env.timings?.checkMs ?? DEFAULT_CHECK_MS;
  const claimWaitMs = env.timings?.claimWaitMs ?? DEFAULT_CLAIM_WAIT_MS;
  const takeoverDelayMs = env.timings?.takeoverDelayMs ?? DEFAULT_TAKEOVER_DELAY_MS;
  const leaseKey = `oa.sse.lease:${url}`;

  let pageId = '';
  let active = false;
  let isLeader = false;
  let channel: ChannelLike | null = null;
  let source: SourceLike | null = null;
  let lastLeaderSeenAt = 0;
  let claimTimer: ReturnType<typeof setTimeout> | null = null;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let checkTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let stopUnload: (() => void) | null = null;

  const readLease = (): Lease | null => {
    if (!storage) return null;
    try {
      const raw = storage.getItem(leaseKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<Lease>;
      if (typeof parsed.id === 'string' && typeof parsed.exp === 'number') return { id: parsed.id, exp: parsed.exp };
    } catch {
      // Ignore corrupt or unavailable storage.
    }
    return null;
  };

  const writeLease = (id: string): void => {
    if (!storage) return;
    try {
      storage.setItem(leaseKey, JSON.stringify({ id, exp: now() + leaseMs } satisfies Lease));
    } catch {
      // Ignore quota or privacy errors.
    }
  };

  const clearLeaseIfOwner = (ownerId: string): void => {
    if (!storage) return;
    try {
      const current = readLease();
      if (current && current.id === ownerId) storage.removeItem(leaseKey);
    } catch {
      // Ignore storage errors.
    }
  };

  const clearPendingClaim = (): void => {
    if (claimTimer !== null) {
      clearTimeout(claimTimer);
      claimTimer = null;
    }
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  };

  const stepDown = (notifyPeers: boolean): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (source) {
      source.close();
      source = null;
    }
    if (isLeader) {
      isLeader = false;
      clearLeaseIfOwner(pageId);
      if (notifyPeers) channel?.postMessage({ kind: 'resign', id: pageId } satisfies ControlMessage);
    }
  };

  const becomeLeader = (): void => {
    if (!active || isLeader) return;
    // Final check against storage lease in case another tab won the race.
    const lease = readLease();
    if (lease && lease.id !== pageId && lease.exp > now()) return;
    isLeader = true;
    writeLease(pageId);
    source = env.openSource(url);
    attachSource(source, () => channel);
    heartbeatTimer = setInterval(() => {
      if (!active || !isLeader) return;
      writeLease(pageId);
      channel?.postMessage({ kind: 'leader', id: pageId } satisfies ControlMessage);
    }, heartbeatMs);
  };

  const tryClaim = (): void => {
    if (!active || isLeader) return;
    const lease = readLease();
    if (lease && lease.id !== pageId && lease.exp > now()) {
      lastLeaderSeenAt = now();
      return;
    }
    writeLease(pageId);
    channel?.postMessage({ kind: 'leader', id: pageId } satisfies ControlMessage);
    const confirmMs = Math.min(25, claimWaitMs);
    if (confirmMs <= 0) {
      becomeLeader();
    } else {
      if (confirmTimer !== null) clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        becomeLeader();
      }, confirmMs);
    }
  };

  const scheduleClaim = (delayMs: number): void => {
    if (!active || isLeader) return;
    clearPendingClaim();
    if (delayMs <= 0) {
      tryClaim();
    } else {
      claimTimer = setTimeout(() => {
        claimTimer = null;
        tryClaim();
      }, delayMs);
    }
  };

  const hasLiveLeader = (): boolean => {
    const lease = readLease();
    if (lease && lease.id !== pageId && lease.exp > now()) return true;
    return lastLeaderSeenAt > 0 && now() - lastLeaderSeenAt < leaseMs;
  };

  const start = (): void => {
    active = true;
    isLeader = false;
    lastLeaderSeenAt = 0;
    pageId = `${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    channel = env.openChannel(name);
    channel.onmessage = (event) => {
      if (!active) return;
      if (typeof event.data === 'string') {
        lastLeaderSeenAt = now();
        deliver(event.data);
        return;
      }
      if (!isControlMessage(event.data)) return;
      switch (event.data.kind) {
        case 'error':
          deliverError();
          break;
        case 'who':
          if (isLeader) {
            writeLease(pageId);
            channel?.postMessage({ kind: 'leader', id: pageId } satisfies ControlMessage);
          }
          break;
        case 'leader':
          if (event.data.id === pageId) break;
          lastLeaderSeenAt = now();
          if (isLeader) {
            // Deterministic tie-breaker so at most one EventSource stays open.
            if (event.data.id < pageId) {
              stepDown(false);
            } else {
              writeLease(pageId);
              channel?.postMessage({ kind: 'leader', id: pageId } satisfies ControlMessage);
            }
          } else {
            clearPendingClaim();
          }
          break;
        case 'resign':
          if (event.data.id === pageId) break;
          clearLeaseIfOwner(event.data.id);
          lastLeaderSeenAt = 0;
          if (!isLeader) {
            const delay = takeoverDelayMs > 0 ? Math.floor(Math.random() * takeoverDelayMs) : 0;
            scheduleClaim(delay);
          }
          break;
      }
    };

    stopUnload = env.onUnload?.(() => stop()) ?? null;

    if (!hasLiveLeader()) {
      channel.postMessage({ kind: 'who' } satisfies ControlMessage);
      scheduleClaim(claimWaitMs);
    }

    checkTimer = setInterval(() => {
      if (!active || isLeader) return;
      if (!hasLiveLeader()) {
        channel?.postMessage({ kind: 'who' } satisfies ControlMessage);
        scheduleClaim(claimWaitMs);
      }
    }, checkMs);
  };

  const stop = (): void => {
    if (!active) return;
    active = false;
    clearPendingClaim();
    if (checkTimer !== null) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
    stopUnload?.();
    stopUnload = null;
    stepDown(true);
    channel?.close();
    channel = null;
  };

  return {
    listen(onData, onError) {
      const entry = { onData, onError };
      listeners.add(entry);
      if (listeners.size === 1) start();
      return () => {
        if (!listeners.delete(entry)) return;
        if (!listeners.size) stop();
      };
    },
  };
}

const streams = new Map<string, SharedStream>();

/** This page's shared stream of `url` (one per URL, whoever asks). */
export function sharedStream(url: string, env: SharedStreamEnv): SharedStream {
  let stream = streams.get(url);
  if (!stream) {
    stream = createSharedStream(url, env);
    streams.set(url, stream);
  }
  return stream;
}
