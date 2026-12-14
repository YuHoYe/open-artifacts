import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createSharedStream,
  type ChannelLike,
  type FallbackTimings,
  type LocksLike,
  type SharedStreamEnv,
  type SourceLike,
  type StorageLike,
} from '../src/lib/shared-events.ts';

/** A browser's worth of fakes: optional Web Locks, shared storage, broadcast channels and event sources. */
function fakeBrowser(options: { locks?: boolean; timings?: FallbackTimings } = {}) {
  const sources: (SourceLike & { url: string; closed: boolean; emit(data: string): void; fail(): void })[] = [];
  const channels = new Map<string, Set<ChannelLike>>();
  const held = new Set<string>();
  const waiting = new Map<string, (() => void)[]>();
  const store = new Map<string, string>();
  let clock = 1_000;

  const storage: StorageLike = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
  };

  const locks: LocksLike = {
    async request(name, opts, callback) {
      if (held.has(name)) {
        await new Promise<void>((resolve, reject) => {
          const queue = waiting.get(name) ?? [];
          queue.push(resolve);
          waiting.set(name, queue);
          opts.signal?.addEventListener('abort', () => {
            waiting.set(name, (waiting.get(name) ?? []).filter((r) => r !== resolve));
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      held.add(name);
      try {
        return await callback();
      } finally {
        held.delete(name);
        waiting.get(name)?.shift()?.();
      }
    },
  };

  /** One page: its own channels, unload hook, and the browser's shared locks/storage/sources. */
  const page = (): SharedStreamEnv & { unload(): void } => {
    let unloadCb: (() => void) | null = null;
    return {
      locks: options.locks === false ? null : locks,
      storage,
      now: () => clock,
      timings: options.timings,
      onUnload(fn) {
        unloadCb = fn;
        return () => {
          if (unloadCb === fn) unloadCb = null;
        };
      },
      unload() {
        unloadCb?.();
      },
      openSource(url) {
        const source = {
          url,
          closed: false,
          onopen: null as SourceLike['onopen'],
          onmessage: null as SourceLike['onmessage'],
          onerror: null as SourceLike['onerror'],
          close() {
            this.closed = true;
          },
          emit(data: string) {
            if (!this.closed) this.onmessage?.({ data } as MessageEvent<string>);
          },
          fail() {
            if (!this.closed) this.onerror?.();
          },
        };
        sources.push(source);
        return source;
      },
      openChannel(name) {
        const peers = channels.get(name) ?? new Set<ChannelLike>();
        channels.set(name, peers);
        const channel: ChannelLike = {
          onmessage: null,
          postMessage(message) {
            for (const peer of [...peers]) if (peer !== channel) peer.onmessage?.({ data: message } as MessageEvent<unknown>);
          },
          close() {
            peers.delete(channel);
          },
        };
        peers.add(channel);
        return channel;
      },
    };
  };

  const open = () => sources.filter((s) => !s.closed);
  const advance = (ms: number) => {
    clock += ms;
  };
  return { page, sources, open, advance, store };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createSharedStream', () => {
  it('opens one stream for all the pages and hands it on when its page stops', async () => {
    const browser = fakeBrowser();
    const a = createSharedStream('/api/open-artifacts.events', browser.page());
    const b = createSharedStream('/api/open-artifacts.events', browser.page());
    const c = createSharedStream('/api/open-artifacts.events', browser.page());
    const seen: Record<string, string[]> = { a: [], b: [], c: [] };

    const stopA = a.listen((data) => seen.a!.push(data));
    const stopB = b.listen((data) => seen.b!.push(data));
    const stopC = c.listen((data) => seen.c!.push(data));
    await tick();
    assert.equal(browser.open().length, 1, 'three pages, one stream');

    browser.open()[0]!.emit('one');
    assert.deepEqual(seen, { a: ['one'], b: ['one'], c: ['one'] });

    stopA();
    await tick();
    assert.equal(browser.sources[0]!.closed, true);
    assert.equal(browser.open().length, 1, 'the next page took over');
    browser.open()[0]!.emit('two');
    assert.deepEqual(seen, { a: ['one'], b: ['one', 'two'], c: ['one', 'two'] });

    // A reconnect on the tab holding the stream wakes the other tab too, even if no file changed.
    browser.open()[0]!.onopen?.();
    assert.deepEqual(seen, { a: ['one'], b: ['one', 'two', ''], c: ['one', 'two', ''] });

    stopC();
    stopB();
    await tick();
    assert.equal(browser.open().length, 0);
  });

  it('forwards stream errors to every listening page', async () => {
    const browser = fakeBrowser();
    const a = createSharedStream('/api/open-artifacts.events', browser.page());
    const b = createSharedStream('/api/open-artifacts.events', browser.page());
    let errA = 0;
    let errB = 0;
    const stopA = a.listen(() => {}, () => errA++);
    const stopB = b.listen(() => {}, () => errB++);
    await tick();
    browser.open()[0]!.fail();
    assert.equal(errA, 1);
    assert.equal(errB, 1);
    stopA();
    stopB();
  });

  it('opens it once for several listeners on one page, and again after they all left', async () => {
    const browser = fakeBrowser();
    const stream = createSharedStream('/events', browser.page());
    const seen: string[] = [];
    const stop1 = stream.listen((data) => seen.push(`1:${data}`));
    const stop2 = stream.listen((data) => seen.push(`2:${data}`));
    await tick();
    assert.equal(browser.sources.length, 1);
    browser.open()[0]!.emit('x');
    assert.deepEqual(seen, ['1:x', '2:x']);
    stop1();
    stop2();
    await tick();
    assert.equal(browser.open().length, 0);
    const stop3 = stream.listen((data) => seen.push(`3:${data}`));
    await tick();
    assert.equal(browser.open().length, 1);
    stop3();
  });

  it('lets a page that stops while waiting drop out of the line', async () => {
    const browser = fakeBrowser();
    const a = createSharedStream('/events', browser.page());
    const b = createSharedStream('/events', browser.page());
    const stopA = a.listen(() => {});
    const stopB = b.listen(() => {});
    await tick();
    stopB();
    stopA();
    await tick();
    assert.equal(browser.sources.length, 1, 'the page that left never opened one');
    assert.equal(browser.open().length, 0);
  });

  describe('fallback election without Web Locks (plain-HTTP LAN origins)', () => {
    const fastTimings: FallbackTimings = {
      leaseMs: 120,
      heartbeatMs: 40,
      checkMs: 30,
      claimWaitMs: 10,
      takeoverDelayMs: 5,
    };

    it('shares one stream across seven tabs, broadcasts data/reconnect/errors, and hands off on unload', async () => {
      const browser = fakeBrowser({ locks: false, timings: fastTimings });
      const pages = Array.from({ length: 7 }, () => browser.page());
      const streams = pages.map((env) => createSharedStream('/api/open-artifacts.events', env));
      const seen: string[][] = pages.map(() => []);
      const errors = pages.map(() => 0);

      const stops = [streams[0]!.listen((d) => seen[0]!.push(d), () => errors[0]!++)];
      await tick(35);
      assert.equal(browser.open().length, 1, 'first tab became leader');

      for (let i = 1; i < streams.length; i++) {
        stops.push(streams[i]!.listen((d) => seen[i]!.push(d), () => errors[i]!++));
      }
      await tick(35);
      assert.equal(browser.open().length, 1, 'seven tabs share one EventSource');

      browser.open()[0]!.emit('hello');
      for (const bucket of seen) assert.deepEqual(bucket, ['hello']);

      browser.open()[0]!.onopen?.();
      for (const bucket of seen) assert.deepEqual(bucket, ['hello', '']);

      browser.open()[0]!.fail();
      for (const count of errors) assert.equal(count, 1);

      // Leader unloads (tab closed): another tab takes over immediately.
      pages[0]!.unload();
      await tick(40);
      assert.equal(browser.sources[0]!.closed, true);
      assert.equal(browser.open().length, 1, 'one follower took over after leader unload');

      browser.open()[0]!.emit('after-handoff');
      assert.deepEqual(seen[0], ['hello', '']);
      for (let i = 1; i < seen.length; i++) assert.deepEqual(seen[i], ['hello', '', 'after-handoff']);

      for (const stop of stops) stop();
      await tick(20);
      assert.equal(browser.open().length, 0);
    });

    it('settles on a single leader when multiple tabs start at the exact same moment', async () => {
      const browser = fakeBrowser({ locks: false, timings: fastTimings });
      const streams = Array.from({ length: 5 }, () => createSharedStream('/api/open-artifacts.events', browser.page()));
      const seen: string[][] = streams.map(() => []);
      const stops = streams.map((s, i) => s.listen((d) => seen[i]!.push(d)));

      await tick(50);
      assert.equal(browser.open().length, 1, 'concurrent tabs converge to one EventSource');
      browser.open()[0]!.emit('sync');
      for (const bucket of seen) assert.deepEqual(bucket, ['sync']);

      for (const stop of stops) stop();
      await tick(20);
      assert.equal(browser.open().length, 0);
    });

    it('recovers when a leader vanishes without resigning and its lease expires', async () => {
      const browser = fakeBrowser({ locks: false, timings: fastTimings });
      const b = createSharedStream('/api/open-artifacts.events', browser.page());
      const seenB: string[] = [];

      // Simulate a crashed prior leader by pre-seeding an expiring lease in storage.
      browser.store.set('oa.sse.lease:/api/open-artifacts.events', JSON.stringify({ id: 'dead-tab', exp: 1_050 }));

      const stopB = b.listen((d) => seenB.push(d));
      await tick(25);
      assert.equal(browser.open().length, 0, 'follower respects live lease before expiry');

      // Advance clock past lease expiry so follower's check loop reclaims leadership.
      browser.advance(200);
      await tick(80);
      assert.equal(browser.open().length, 1, 'follower reclaimed expired lease');
      browser.open()[0]!.emit('recovered');
      assert.deepEqual(seenB, ['recovered']);

      stopB();
      await tick(20);
      assert.equal(browser.open().length, 0);
    });
  });
});
