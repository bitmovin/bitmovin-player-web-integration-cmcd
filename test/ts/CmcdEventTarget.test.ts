import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import {
  CmcdEventReporter,
  CmcdEventTarget,
  filterUrl,
  keepaliveBudget,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  REQUEST_TIMEOUT_MS,
} from '../../src/ts/CmcdEventTarget';
import { CmcdEventDataV2, CmcdPlayStateToken, CmcdVersionNumbers } from '../../src/ts/Cmcd';

const URL = 'https://collector.example.com/cmcd';

interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body: string;
  keepalive: boolean;
}

interface FetchResponse {
  status: number;
  headers?: { get(name: string): string | null };
}

/** Lets pending promise callbacks run */
const settle = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

/** Record of a custom event named `name`, with the key filter of `create` */
const record = (name: string) => `cen="${name}",e=ce,ts=1,v=2`;

describe('CmcdEventReporter', () => {
  let responses: (number | Error)[];
  let fetchMock: jest.Mock<(url: string, init: FetchInit) => Promise<FetchResponse>>;
  let warn: jest.Mock<(message: string) => void>;

  const bodies = () => fetchMock.mock.calls.map((call) => call[1].body);
  const create = (config: Partial<CmcdEventTarget> = {}) =>
    new CmcdEventReporter({ url: URL, events: ['ce'], keys: [], ...config }, warn);
  const add = (reporter: CmcdEventReporter, name: string, data: CmcdEventDataV2 = {}) =>
    reporter.report({ e: 'ce', cen: name, ts: 1, v: CmcdVersionNumbers.v2, ...data });
  /** Adds an `rr` record of about `size` bytes */
  const addLarge = (reporter: CmcdEventReporter, size: number) =>
    reporter.report({ e: 'rr', ts: 1, v: CmcdVersionNumbers.v2 }, `https://a.example.com/?q=${'a'.repeat(size)}`);
  /** fetch that responds when `respond` is called */
  const pendingFetch = () => {
    let respond: (response: FetchResponse | Error) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          respond = (response) => (response instanceof Error ? reject(response) : resolve(response));
        })
    );
    return (response: FetchResponse | Error) => respond(response);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    keepaliveBudget.bytesInFlight = 0;
    responses = [];
    fetchMock = jest.fn(() => {
      const response = responses.length > 0 ? responses.shift()! : 204;
      return response instanceof Error ? Promise.reject(response) : Promise.resolve({ status: response });
    });
    (globalThis as { fetch?: unknown }).fetch = fetchMock;
    warn = jest.fn();
  });

  afterEach(() => {
    delete (globalThis as { fetch?: unknown }).fetch;
    jest.useRealTimers();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });

  it('sends a POST with application/cmcd and the Authorization header', () => {
    add(create({ authorization: 'Bearer abc' }), 'a');
    expect(fetchMock).toHaveBeenCalledWith(
      URL,
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/cmcd', Authorization: 'Bearer abc' },
        body: record('a'),
        keepalive: false,
      })
    );
  });

  it('omits the Authorization header if not configured', () => {
    add(create(), 'a');
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'Content-Type': 'application/cmcd' });
  });

  it('sends when the batch size is reached, and the rest on flush', () => {
    const reporter = create({ batchSize: 3 });
    add(reporter, 'a');
    add(reporter, 'b');
    expect(fetchMock).not.toHaveBeenCalled();
    add(reporter, 'c');
    add(reporter, 'd');
    reporter.flush();
    expect(bodies()).toEqual([[record('a'), record('b'), record('c')].join('\n')]);
  });

  it('waits for a pending request, then sends the records added meanwhile', async () => {
    const reporter = create();
    add(reporter, 'a');
    add(reporter, 'b');
    expect(bodies()).toEqual([record('a')]);
    await settle();
    expect(bodies()).toEqual([record('a'), record('b')]);
  });

  it.each([429, 500, 503])('keeps the records on %d and retries with exponential backoff', async (status) => {
    responses = [status, status];
    const reporter = create();
    add(reporter, 'a');
    await settle();
    // The batch grows while waiting.
    add(reporter, 'b');
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(bodies()[1]).toEqual(`${record('a')}\n${record('b')}`);
    await settle();
    jest.advanceTimersByTime(2 * RETRY_BASE_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('limits the retry delay', async () => {
    responses = new Array(20).fill(500);
    const reporter = create();
    add(reporter, 'a');
    for (let i = 0; i < 10; i++) {
      await settle();
      jest.advanceTimersByTime(RETRY_MAX_DELAY_MS);
    }
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });

  it('drops the records on other errors', async () => {
    responses = [400];
    const reporter = create();
    add(reporter, 'a');
    await settle();
    add(reporter, 'b');
    expect(bodies()).toEqual([record('a'), record('b')]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('400'));
  });

  it('keeps the records on network errors and retries', async () => {
    responses = [new TypeError('Failed to fetch')];
    add(create(), 'a');
    await settle();
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS);
    expect(bodies()).toEqual([record('a'), record('a')]);
  });

  it('keeps the records while offline', () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const reporter = create();
    add(reporter, 'a');
    add(reporter, 'b');
    expect(fetchMock).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    reporter.flush();
    expect(bodies()).toEqual([`${record('a')}\n${record('b')}`]);
  });

  it('drops the oldest records when the queue is full', () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const reporter = create();
    for (let i = 0; i < 202; i++) {
      add(reporter, `r${i}`);
    }
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    reporter.flush();
    const records = bodies()[0].split('\n');
    expect(records.length).toBe(200);
    expect(records[0]).toBe(record('r2'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('full'));
  });

  it('sends with keepalive on a forced flush, also during the retry delay', async () => {
    responses = [500];
    const reporter = create({ batchSize: 5 });
    add(reporter, 'a');
    reporter.flush();
    await settle();
    add(reporter, 'b');
    reporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    reporter.flush(true);
    expect(fetchMock.mock.calls.map((call) => [call[1].body, call[1].keepalive])).toEqual([
      [record('a'), false],
      [`${record('a')}\n${record('b')}`, true],
    ]);
  });

  it('sends the queue on destroy, then nothing more', async () => {
    const reporter = create({ batchSize: 5 });
    add(reporter, 'a');
    reporter.destroy();
    add(reporter, 'b');
    reporter.flush(true);
    expect(bodies()).toEqual([record('a')]);
  });

  it('adds sn and the buffered keys, and bs after a rebuffering', () => {
    const reporter = create({ keys: ['sn', 'bs', 'bsd', 'ec', 'msd'], batchSize: 10 });
    reporter.state.addRebuffering(1500);
    reporter.state.addErrorCode('1');
    reporter.state.setStartupDelay(200);
    add(reporter, 'a', { sta: CmcdPlayStateToken.Rebuffering });
    add(reporter, 'b');
    add(reporter, 'c');
    reporter.state.markStarved();
    add(reporter, 'd');
    reporter.flush();
    expect(bodies()).toEqual([
      [
        'bsd=(1500),cen="a",e=ce,ec=("1"),msd=200,sn=0,ts=1,v=2',
        'bs,cen="b",e=ce,sn=1,ts=1,v=2',
        'cen="c",e=ce,sn=2,ts=1,v=2',
        'bs,cen="d",e=ce,sn=3,ts=1,v=2',
      ].join('\n'),
    ]);
  });

  it('restarts the backoff after a success', async () => {
    responses = [500, 204, 500];
    const reporter = create();
    add(reporter, 'a');
    await settle();
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS);
    await settle();
    add(reporter, 'b');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('restarts the backoff after a response that is not retried, and sends the queued records', async () => {
    responses = [500, 400, 500];
    const reporter = create();
    add(reporter, 'a');
    await settle();
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS);
    // Queued while the retried request is pending, sent after its 400
    add(reporter, 'b');
    await settle();
    expect(bodies()).toEqual([record('a'), record('a'), record('b')]);
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS);
    expect(bodies()).toEqual([record('a'), record('a'), record('b'), record('b')]);
  });

  it('waits for a Retry-After that is longer than the maximum backoff', async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve({ status: 503, headers: { get: (name: string) => (name === 'Retry-After' ? '300' : null) } })
    );
    add(create(), 'a');
    await settle();
    jest.advanceTimersByTime(299999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('limits a very long Retry-After to the largest timer delay', async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve({ status: 503, headers: { get: (name: string) => (name === 'Retry-After' ? '3000000' : null) } })
    );
    add(create(), 'a');
    await settle();
    jest.advanceTimersByTime(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(2147483647);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('counts a failed forced flush in several chunks as one failure', async () => {
    responses = [500, 500, 500];
    const reporter = create({ events: ['rr'], urlFilter: 'full', batchSize: 10 });
    for (let i = 0; i < 3; i++) {
      addLarge(reporter, 40000);
    }
    reporter.flush(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await settle();
    jest.advanceTimersByTime(RETRY_BASE_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('releases the keepalive budget when a request ends', async () => {
    const reporter = create({ events: ['rr'], urlFilter: 'full', batchSize: 10 });
    addLarge(reporter, 63000);
    reporter.flush(true);
    await settle();
    addLarge(reporter, 63000);
    reporter.flush(true);
    expect(fetchMock.mock.calls.map((call) => call[1].keepalive)).toEqual([true, true]);
  });

  it('ignores a 410 to a request of the previous session', async () => {
    const respond = pendingFetch();
    const reporter = create();
    add(reporter, 'a');
    reporter.resetSession();
    respond({ status: 410 });
    await settle();
    add(reporter, 'b');
    expect(bodies()).toEqual([record('a'), record('b')]);
  });

  describe('without AbortController', () => {
    const abortController = globalThis.AbortController;

    beforeEach(() => {
      delete (globalThis as { AbortController?: unknown }).AbortController;
    });

    afterEach(() => {
      globalThis.AbortController = abortController;
    });

    it('retries after the request timeout and ignores the late result', async () => {
      const respond = pendingFetch();
      const reporter = create({ batchSize: 10 });
      add(reporter, 'a');
      reporter.flush(true);
      add(reporter, 'b');
      reporter.flush(true);
      await settle();
      expect(keepaliveBudget.bytesInFlight).toBeGreaterThan(0);
      jest.advanceTimersByTime(REQUEST_TIMEOUT_MS);
      await settle();
      jest.advanceTimersByTime(RETRY_BASE_DELAY_MS);
      await settle();
      expect(bodies()).toEqual([record('a'), record('b'), record('a')]);
      respond({ status: 500 });
      await settle();
      jest.advanceTimersByTime(RETRY_MAX_DELAY_MS);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(keepaliveBudget.bytesInFlight).toBe(0);
    });
  });

  it('does not retry after destroy', async () => {
    const respond = pendingFetch();
    const reporter = create();
    add(reporter, 'a');
    reporter.destroy();
    respond(new TypeError('Failed to fetch'));
    await settle();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(RETRY_MAX_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('starts no interval after destroy', () => {
    const reporter = create({ intervalMs: 1000 });
    reporter.destroy();
    reporter.startInterval(() => undefined);
    expect(jest.getTimerCount()).toBe(0);
  });

  describe('filterUrl', () => {
    const url = 'https://a.example.com:8443/p/x.m4s?t=1#f';
    it.each([
      ['full', 'https://a.example.com:8443/p/x.m4s?t=1'],
      ['noQuery', 'https://a.example.com:8443/p/x.m4s'],
      ['origin', 'https://a.example.com:8443'],
    ] as [CmcdEventTarget['urlFilter'], string][])('%s', (filter, expected) => {
      expect(filterUrl(url, filter!)).toEqual(expected);
    });
  });
});
