/**
 * Collect CMCD data from the Bitmovin Player and add them to the network requests.
 *
 * Limitations:
 * - Range requests aren't supported
 * - It's currently assumed all requests go to the same server
 * - There is no distinguishing between media (ObjectType `a`/`v`/`av`) and initialization (ObjectType `i`) segments
 * - Muxed Audio and Video into a single segment (ObjectType `av`) is not supported
 * - TimedTextTrack (ObjectType `tt`) is currently not used
 */

import {
  AudioAdaptationData,
  ErrorEvent,
  HttpRequest,
  HttpRequestType,
  HttpResponse,
  HttpResponseBody,
  PlayerAPI,
  PlayerEvent,
  PlayerEventBase,
  PlayerEventCallback,
  SegmentInfo,
  TimeMode,
  VideoAdaptationData,
} from 'bitmovin-player';
import {
  CMCD_KEYS,
  CMCD_V2_EVENT_KEYS,
  CmcdCustomKey,
  CmcdDataV2,
  CmcdEventDataV2,
  cmcdDataToHeader,
  cmcdDataToUrlParameter,
  CmcdKeyTable,
  CmcdObjectTypeToken,
  CmcdPlayStateToken,
  CmcdStreamingFormatToken,
  CmcdStreamTypeToken,
  CmcdTypedValue,
  CmcdVersionNumbers,
} from './Cmcd';
import { toRelativeUrl } from './Url';
import { createWarnOnce } from './Log';
import { CmcdSessionMetrics } from './CmcdSessionMetrics';
import { CmcdTargetRegistry, toOrigin } from './CmcdTargetRegistry';
import { attempt, CmcdEventMode } from './CmcdEventMode';
import { CmcdEventTarget } from './CmcdEventTarget';
import { CmcdDestinationState, CmcdStartupDelay, MAX_PENDING_REBUFFERINGS } from './CmcdDestinationState';

export { CmcdCustomKey as CustomKey } from './Cmcd';
export { CmcdHeaderType as HeaderType } from './Cmcd';
export type { CmcdEventType } from './Cmcd';
export type { CmcdEventTarget, CmcdUrlFilter } from './CmcdEventTarget';

export interface CmcdConfig {
  sessionId?: string;
  contentId?: string;
  useQueryArgs?: boolean;
  /**
   * Allows to set custom keys, which will be appended to all requests.
   * This list is static and cannot be changed during run-time.
   *
   * Please note that custom key names MUST carry a hyphenated prefix to ensure
   * that there won't be a namespace collision with future revisions of CMCD.
   * The prefix SHOULD also use a reverse-DNS syntax.
   */
  customKeys?: CmcdCustomKey[];
  /**
   * CMCD version, 1 (default) or 2. Version 2 sends the v2 Request Mode keys.
   */
  version?: 1 | 2;
  /**
   * v2 Event Mode report destinations. Event Mode always uses v2, also if `version` is 1.
   * `sessionId` and `contentId` are shared with Request Mode.
   */
  eventTargets?: CmcdEventTarget[];
  /**
   * v2 Request Mode only: maximum number of origins with own `bs`, `bsd` and `ec` state. The least recently used origin is dropped.
   * An integer of at least 1. Default: 16.
   */
  maxOrigins?: number;
}

/**
 * Appends the already URL encoded CMCD query argument to the given URL, replacing a
 * previously present `CMCD` argument.
 *
 * The URL is manipulated as a string on purpose: parsing it into a `URL` and modifying
 * its `searchParams` re-serializes all pre-existing query arguments and would therefore
 * encode characters the origin might expect verbatim (e.g. `:` in `?date=2026-07-24T13:20:00Z`).
 */
function appendCmcdQueryArg(url: string, cmcdQueryArg: string): string {
  const queryStart = url.indexOf('?');
  const fragmentStart = url.indexOf('#');

  // The CMCD argument has to be part of the query, so anything after the fragment
  // delimiter is preserved as-is and re-appended at the end.
  const fragment = fragmentStart === -1 ? '' : url.slice(fragmentStart);
  const urlWithoutFragment = fragmentStart === -1 ? url : url.slice(0, fragmentStart);

  if (queryStart === -1 || (fragmentStart !== -1 && queryStart > fragmentStart)) {
    return `${urlWithoutFragment}?${cmcdQueryArg}${fragment}`;
  }

  const path = urlWithoutFragment.slice(0, queryStart);
  const existingArgs = urlWithoutFragment
    .slice(queryStart + 1)
    .split('&')
    .filter((arg) => arg !== '' && arg !== 'CMCD' && !arg.startsWith('CMCD='));

  const query = [...existingArgs, cmcdQueryArg].join('&');

  return `${path}?${query}${fragment}`;
}

/**
 * Requested maximum throughput (`rtp`) as a multiple of the encoded bitrate (`br`)
 * of the requested object. Matches the ratio of the example in CTA-5004 (2 Mbps -> 10 Mbps).
 */
const RTP_ENCODED_BITRATE_FACTOR = 5;

/** Default of `CmcdConfig.maxOrigins` */
const DEFAULT_MAX_ORIGINS = 16;

/**
 * Backgrounded (`bg`): a hidden page means that all its players are hidden, e.g. after switching the tab or
 * minimizing the window. Unknown without the Page Visibility API.
 */
const isPageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Timestamp of an event, or now if the event has none. */
const eventTime = (event?: PlayerEventBase) => (event && event.timestamp) || Date.now();

/** Buffer (ms), bitrate and throughput (kbps) values of a media type */
interface CmcdMediaState {
  bl?: number;
  dl?: number;
  lb?: number;
  mtp?: number;
  pb?: number;
  tb?: number;
  tbl?: number;
}

/** Object types of media object requests, which carry `msd` */
const MEDIA_OBJECT_TYPES: string[] = [
  CmcdObjectTypeToken.AudioOnly,
  CmcdObjectTypeToken.VideoOnly,
  CmcdObjectTypeToken.MuxedVideoAudio,
  CmcdObjectTypeToken.InitSegment,
];

interface PlaybackState {
  stalledSinceLastRequest: boolean;
  currentVideoQuality: { bandwidth: number; id: string } | null;
  currentAudioQuality: { bandwidth: number; id: string } | null;
  isSeekingOrTimeshiftingOrStartup: boolean;
  lastMeasuredThroughputAudio: number;
  lastMeasuredThroughputVideo: number;
  manifestType: CmcdStreamingFormatToken | null;
  // v2 keys
  /** Time of the first `Play` event of the source, `null` if none yet */
  playRequestedAt: number | null;
  /** First `Playing` event of the source received */
  hasStarted: boolean;
  isSeeking: boolean;
  hasFatalError: boolean;
}

function createPlaybackState(): PlaybackState {
  return {
    stalledSinceLastRequest: false,
    currentVideoQuality: null,
    currentAudioQuality: null,
    isSeekingOrTimeshiftingOrStartup: true,
    lastMeasuredThroughputAudio: 0,
    lastMeasuredThroughputVideo: 0,
    manifestType: null,
    playRequestedAt: null,
    hasStarted: false,
    isSeeking: false,
    hasFatalError: false,
  };
}

export class CmcdIntegration {
  private sessionId: string;
  private contentId: string;
  private useQueryArgs: boolean;
  private customKeys: CmcdCustomKey[];
  private version: CmcdVersionNumbers;
  /** Keys of the configured version. Data of other keys is not collected. */
  private keys: CmcdKeyTable;
  private player?: PlayerAPI;
  /** Playback state of the loaded source, reset when the source is unloaded or the player is replaced */
  private playbackState = createPlaybackState();
  private warnOnce = createWarnOnce();
  /** Player event listeners, to remove them from a replaced player */
  private listeners: { event: PlayerEvent; callback: (event?: any) => void }[] = [];

  // Session state for v2 keys, reset on a new session id
  /** State per origin, in order of last use */
  private targets: CmcdTargetRegistry<CmcdDestinationState>;
  /** Next `sn` per origin. Kept when the origin state is dropped, so `sn` keeps increasing within the session. */
  private nextSequenceNumbers = new Map<string, number>();
  /** `ec` and `bsd` of the session, for origins without a report in this session yet */
  private sessionErrorCodes: string[] = [];
  private sessionRebufferings: number[] = [];
  private startupDelay = new CmcdStartupDelay();
  private sessionMetrics = new CmcdSessionMetrics();

  private eventMode: CmcdEventMode;

  constructor(config: CmcdConfig) {
    this.useQueryArgs = config.useQueryArgs || false;
    this.sessionId = config.sessionId || '';
    this.contentId = config.contentId || '';
    this.customKeys = config.customKeys || [];
    this.version = config.version === 2 ? CmcdVersionNumbers.v2 : CmcdVersionNumbers.v1;
    this.keys = CMCD_KEYS[this.version];
    const maxOrigins = config.maxOrigins === undefined ? DEFAULT_MAX_ORIGINS : config.maxOrigins;
    if (typeof maxOrigins !== 'number' || maxOrigins < 1 || Math.floor(maxOrigins) !== maxOrigins) {
      throw new Error('`CmcdConfig.maxOrigins` must be an integer of at least 1, but is ' + maxOrigins);
    }
    this.targets = new CmcdTargetRegistry((origin) => this.createTarget(origin), maxOrigins);
    this.resetSessionState();

    if (this.useQueryArgs === false && this.customKeys.length > 0) {
      const customKeyWithoutHeaderType = this.customKeys
        .filter((key) => key.type === null)
        .map((customKey) => customKey.key);
      if (customKeyWithoutHeaderType.length > 0) {
        throw new Error(
          'All custom keys must have an HTTP header type configured if HTTP header mode is used ' +
            '(`CmcdConfig.useQueryArgs = false`), but is missing for ' +
            customKeyWithoutHeaderType.join(', ')
        );
      }
    }

    this.eventMode = new CmcdEventMode(
      config.eventTargets || [],
      {
        getStateData: () => this.getEventStateData(),
        getPlayState: () => this.getPlayState(),
      },
      this.warnOnce
    );
  }

  public setPlayer(player: PlayerAPI) {
    // Listeners of a previously set player
    this.removePlayerListeners();
    if (this.player && this.player !== player) {
      // The source of the previous player ends without `SourceUnloaded`.
      this.eventMode.endSource();
      this.sessionMetrics.endSource();
      this.resetPlaybackState();
    }

    const events = player.exports.PlayerEvent;
    const hasEventMode = this.eventMode.isEnabled;
    const on = <T extends PlayerEventBase>(event: PlayerEvent, callback: (event?: T) => void) => {
      // Events unknown to the player version
      if (!event) {
        return;
      }
      this.listeners.push({ event, callback });
      player.on(event, callback as PlayerEventCallback);
    };
    const setSeeking = (seeking: boolean, event?: PlayerEventBase) => {
      if (seeking) {
        // Rebuffering excludes seeking.
        this.endRebuffering(eventTime(event));
      }
      this.playbackState.isSeekingOrTimeshiftingOrStartup = seeking;
      this.playbackState.isSeeking = seeking;
    };
    this.player = player;
    on(events.SourceUnloaded, (event?: PlayerEventBase) => {
      // Before the reset, so a quit report carries the state of the source
      this.eventMode.endSource(eventTime(event));
      this.sessionMetrics.endSource();
      this.resetPlaybackState();
    });
    on(events.StallStarted, (event?: PlayerEventBase) => {
      this.playbackState.stalledSinceLastRequest = true;
      this.targets.forEach((target) => target.markStarved());
      this.playbackState.isSeekingOrTimeshiftingOrStartup = true;
      // Rebuffering excludes stalls during startup and seeking.
      if (this.playbackState.hasStarted && !this.playbackState.isSeeking) {
        this.sessionMetrics.startRebuffering(eventTime(event));
      }
    });
    on(events.StallEnded, (event?: PlayerEventBase) => {
      this.playbackState.isSeekingOrTimeshiftingOrStartup = false;
      this.endRebuffering(eventTime(event));
    });
    // Startup ends when playback begins. Without this, `su` is sent until the first seek or stall.
    on(events.Playing, (event?: PlayerEventBase) => {
      this.playbackState.isSeekingOrTimeshiftingOrStartup = false;
      if (!this.playbackState.hasStarted) {
        this.playbackState.hasStarted = true;
        if (this.playbackState.playRequestedAt !== null) {
          const startupDelay = eventTime(event) - this.playbackState.playRequestedAt;
          this.startupDelay.set(startupDelay);
          this.eventMode.forEachState((state) => state.setStartupDelay(startupDelay));
        }
      }
    });
    on(events.Seek, (event?: PlayerEventBase) => setSeeking(true, event));
    on(events.Seeked, () => setSeeking(false));
    on(events.TimeShift, (event?: PlayerEventBase) => setSeeking(true, event));
    on(events.TimeShifted, () => setSeeking(false));

    // Events for v2 keys only
    if (this.keys.sta || this.keys.msd || hasEventMode) {
      // Also fired for `PlaybackConfig.autoplay`, which calls `play()`
      on(events.Play, (event?: PlayerEventBase) => {
        if (!this.playbackState.hasStarted && this.playbackState.playRequestedAt === null) {
          this.playbackState.playRequestedAt = eventTime(event);
        }
      });
      // A pause before playback starts (e.g. blocked autoplay) cancels the play request. `msd` starts at the next `Play`.
      on(events.Paused, () => {
        if (!this.playbackState.hasStarted) {
          this.playbackState.playRequestedAt = null;
        }
      });
    }
    if (this.keys.sta || this.keys.ec || hasEventMode) {
      // Errors are fatal. Warnings are not reported, as their codes overlap with error codes.
      on(events.Error, (event?: ErrorEvent) => {
        this.playbackState.hasFatalError = true;
        if (event) {
          const errorCode = String(event.code);
          if (this.keys.ec && this.sessionErrorCodes.indexOf(errorCode) === -1) {
            this.sessionErrorCodes.push(errorCode);
          }
          this.forEachDestination('ec', (target) => target.addErrorCode(errorCode));
        }
      });
    }

    this.initPlaybackState(player);
    if (hasEventMode) {
      this.eventMode.setPlayer(player, on);
      on(events.Destroy, () => this.destroy());
    }
  }

  /** Calls `callback` for the Request Mode origins, if they collect `key`, and for the Event Mode targets. */
  private forEachDestination(key: 'bsd' | 'ec', callback: (target: CmcdDestinationState) => void) {
    if (this.keys[key]) {
      this.targets.forEach(callback);
    }
    this.eventMode.forEachState(callback);
  }

  /** `setPlayer` after the source started: takes the state that the missed events would have set. */
  private initPlaybackState(player: PlayerAPI) {
    try {
      if (player.getSource() && player.isPlaying()) {
        this.playbackState.hasStarted = true;
        this.playbackState.isSeekingOrTimeshiftingOrStartup = false;
      }
    } catch {
      // Unknown state: as before the first event
    }
  }

  /** Ends an ongoing rebuffering and queues its duration as `bsd`. */
  private endRebuffering(time: number) {
    const duration = this.sessionMetrics.endRebuffering(time);
    if (duration === null) {
      return;
    }
    if (this.keys.bsd) {
      this.sessionRebufferings.push(duration);
      if (this.sessionRebufferings.length > MAX_PENDING_REBUFFERINGS) {
        this.sessionRebufferings.shift();
      }
    }
    this.forEachDestination('bsd', (target) => target.addRebuffering(duration));
  }

  /** State of an origin. In its first report of the session, it gets the `ec` and `bsd` of the session. */
  private createTarget(origin: string): CmcdDestinationState {
    const nextSequenceNumber = this.nextSequenceNumbers.get(origin);
    const target = new CmcdDestinationState(nextSequenceNumber);
    if (nextSequenceNumber === undefined) {
      this.sessionErrorCodes.forEach((code) => target.addErrorCode(code));
      this.sessionRebufferings.forEach((duration) => target.addRebuffering(duration));
    }
    return target;
  }

  /** Clears all state that belongs to the previously loaded source. */
  private resetPlaybackState() {
    this.playbackState = createPlaybackState();
  }

  /** Clears all state that belongs to the previous session id. Known origins are kept as report destinations. */
  private resetSessionState() {
    this.targets.forEach((target) => target.reset());
    // Not created yet when called by the constructor
    this.eventMode?.resetSession();
    this.nextSequenceNumbers.clear();
    this.sessionErrorCodes = [];
    this.sessionRebufferings = [];
    this.startupDelay.reset();
    this.sessionMetrics.startSession(Date.now());
  }

  public onVideoAdaptation = (data: VideoAdaptationData) => {
    this.playbackState.currentVideoQuality = data.representations.filter((rep) => rep.id === data.suggested)[0];
    return data.suggested;
  };

  public onAudioAdaptation = (data: AudioAdaptationData) => {
    this.playbackState.currentAudioQuality = data.representations.filter((rep) => rep.id === data.suggested)[0];
    return data.suggested;
  };

  public preprocessHttpRequest = (type: HttpRequestType, request: HttpRequest) => {
    const originalUrl = request.url;
    // An error must not fail the request, so it is sent without CMCD data.
    try {
      const data = this.gatherCmcdData(type, request);
      if (this.useQueryArgs) {
        request.url = appendCmcdQueryArg(request.url, cmcdDataToUrlParameter(data, this.customKeys));
      } else {
        const cmcdHeaders = cmcdDataToHeader(data, this.customKeys);

        request.headers = {
          ...request.headers,
          ...cmcdHeaders,
        };
      }
    } catch (error) {
      // Deduplicated per message: different values with the same error type are reported once.
      this.warnOnce(`CMCD: data is not sent: ${error}`);
    }

    if (this.eventMode.isEnabled) {
      this.eventMode.onRequest(type, request, originalUrl);
    }
    return Promise.resolve(request);
  };

  public preprocessHttpResponse = (type: HttpRequestType, response: HttpResponse<HttpResponseBody>) => {
    // The player passes no response if a request failed without one (e.g. network error)
    if (!response) {
      return Promise.resolve(response);
    }
    if (this.eventMode.isEnabled) {
      this.eventMode.onResponse(response, this.getObjectType(type));
    }

    const time = response.elapsedTime;
    const bytes = response.length;

    if (!time || !bytes) {
      return Promise.resolve(response);
    }

    // `elapsedTime` is in seconds and `length` in bytes. CMCD `mtp` is expressed
    // in kilobits per second, so convert bytes to bits (* 8) before scaling to kbps.
    const kbps = (bytes * 8) / time / 1000;

    if (type === (this.player?.exports.HttpRequestType.MEDIA_AUDIO || 'media/audio')) {
      this.playbackState.lastMeasuredThroughputAudio = Math.round(kbps * 100) / 100;
    }
    if (type === (this.player?.exports.HttpRequestType.MEDIA_VIDEO || 'media/video')) {
      this.playbackState.lastMeasuredThroughputVideo = Math.round(kbps * 100) / 100;
    }
    return Promise.resolve(response);
  };

  /** A new session id resets the v2 session state, e.g. `sn` and `bsa`. */
  public setSessionId(id: string): void {
    if (id !== this.sessionId) {
      this.resetSessionState();
    }
    this.sessionId = id;
  }

  /** Event Mode: a changed id is reported with event `c`. */
  public setContentId(id: string): void {
    const hasChanged = id !== this.contentId;
    this.contentId = id;
    if (hasChanged && this.eventMode.isEnabled) {
      this.eventMode.onContentIdChanged();
    }
  }

  /**
   * Event Mode: reports a custom event (`e=ce`) with the name `cen` of up to 64 characters
   * and optional custom keys.
   */
  public sendCustomEvent(name: string, customKeys: CmcdCustomKey[] = []): void {
    this.eventMode.sendCustomEvent(name, customKeys);
  }

  /**
   * Sends the pending Event Mode reports and removes all player and page listeners and timers.
   * Call it before the player is destroyed. The instance cannot be used afterwards.
   */
  public destroy(): void {
    this.removePlayerListeners();
    this.eventMode.destroy();
    this.player = undefined;
  }

  private removePlayerListeners() {
    for (const listener of this.listeners) {
      this.player?.off(listener.event, listener.callback);
    }
    this.listeners = [];
  }

  /** Event Mode: the keys of the state that this class tracks */
  private getEventStateData(): CmcdEventDataV2 {
    const data: CmcdEventDataV2 = {
      bsa: this.sessionMetrics.getRebufferingCount(),
      bsda: this.sessionMetrics.getRebufferingDuration(),
    };
    if (isPageHidden()) {
      data.bg = true;
    }
    if (this.isValidId('cid', this.contentId, CMCD_V2_EVENT_KEYS)) {
      data.cid = this.contentId;
    }
    if (this.isValidId('sid', this.sessionId, CMCD_V2_EVENT_KEYS)) {
      data.sid = this.sessionId;
    }
    if (this.playbackState.manifestType) {
      data.sf = this.playbackState.manifestType;
    }
    const player = this.player;
    if (!player) {
      return data;
    }
    // Grouped by the player APIs they need. A throwing API omits its group.
    attempt(() => {
      data.sta = this.getPlayState();
      data.pr = player.isPlaying() ? player.getPlaybackSpeed() : 0;
      const isLive = player.isLive();
      data.st = isLive ? CmcdStreamTypeToken.Live : CmcdStreamTypeToken.Vod;
      if (this.playbackState.hasStarted) {
        data.pt = this.getPlayheadTime(isLive);
        data.ltc = this.getLatency(isLive);
      }
    });
    attempt(() => {
      data.dfa = this.getDroppedFramesOfSession();
    });
    (['video', 'audio'] as const).forEach((mediaType) => {
      const type = mediaType === 'audio' ? CmcdObjectTypeToken.AudioOnly : CmcdObjectTypeToken.VideoOnly;
      const media = attempt(() => this.getMediaState(mediaType, CMCD_V2_EVENT_KEYS)) || {};
      (['bl', 'lb', 'mtp', 'pb', 'tb', 'tbl'] as const).forEach((key) => {
        const value = media[key];
        // An empty buffer is a valid `bl`.
        if (typeof value === 'number' && isFinite(value) && (value > 0 || (key === 'bl' && value === 0))) {
          data[key] = ((data[key] as CmcdTypedValue[] | undefined) || []).concat({ value, type });
        }
      });
    });
    return data;
  }

  private gatherCmcdData(type: HttpRequestType, request: HttpRequest): CmcdDataV2 {
    if (!this.player) {
      throw new Error('Bitmovin Player not provided!');
    }

    const data: CmcdDataV2 = {
      v: this.version,
      st: this.player.isLive() ? CmcdStreamTypeToken.Live : CmcdStreamTypeToken.Vod,
      // 0 before the first play and while paused
      pr: this.player.isPlaying() ? this.player.getPlaybackSpeed() : 0,
      ot: this.getObjectType(type),
    };

    const streamingFormat = this.getStreamingType(type);
    if (streamingFormat) {
      data.sf = streamingFormat;
    }

    if (this.isValidId('cid', this.contentId)) {
      data.cid = this.contentId;
    }

    if (this.isValidId('sid', this.sessionId)) {
      data.sid = this.sessionId;
    }

    const isStartup = this.playbackState.isSeekingOrTimeshiftingOrStartup;
    if (isStartup) {
      data.su = true;
    }

    // v2: per origin. v1: since the prior request.
    const target = this.keys.sn ? this.targets.get(toOrigin(request.url)) : null;
    const starved = target ? target.takeStarved() : this.playbackState.stalledSinceLastRequest;
    this.playbackState.stalledSinceLastRequest = false;
    const isBufferStarvation = starved || this.player.isStalled();
    if (isBufferStarvation) {
      data.bs = true;
    }

    if (type === this.player.exports.HttpRequestType.MEDIA_AUDIO) {
      this.addSegmentRequestSpecificData(data, request, 'audio');
    } else if (type === this.player.exports.HttpRequestType.MEDIA_VIDEO) {
      this.addSegmentRequestSpecificData(data, request, 'video');
    }

    // The object is needed as fast as possible during startup and after a stall, so no throughput cap is requested.
    if (!isStartup && !isBufferStarvation && typeof data.br === 'number') {
      data.rtp = data.br * RTP_ENCODED_BITRATE_FACTOR;
    }

    // TODO: data.nrr = 'byte-range';

    if (target) {
      this.addPlayerStateData(data, request, target);
    }

    return data;
  }

  /** Adds the v2 keys that describe the player and session state. Only keys of the configured version are collected. */
  private addPlayerStateData(data: CmcdDataV2, request: HttpRequest, target: CmcdDestinationState) {
    const player = this.player!;
    target.addTo(data, this.keys);
    if (data.sn !== undefined) {
      this.nextSequenceNumbers.set(toOrigin(request.url), data.sn + 1);
    }
    if (this.keys.sta) {
      data.sta = this.getPlayState();
    }
    // Once per session id, with the first media object request after startup
    if (this.keys.msd && data.ot && MEDIA_OBJECT_TYPES.indexOf(data.ot) !== -1) {
      const startupDelay = this.startupDelay.take();
      if (startupDelay !== null) {
        data.msd = startupDelay;
      }
    }
    if (this.keys.bg && isPageHidden()) {
      data.bg = true;
    }
    if (this.keys.bsa) {
      data.bsa = this.sessionMetrics.getRebufferingCount();
    }
    if (this.keys.bsda) {
      data.bsda = this.sessionMetrics.getRebufferingDuration();
    }

    if (!this.playbackState.hasStarted) {
      return;
    }
    const isLive = player.isLive();
    if (this.keys.pt) {
      data.pt = this.getPlayheadTime(isLive);
    }
    if (this.keys.ltc) {
      data.ltc = this.getLatency(isLive);
    }
  }

  /**
   * Playhead time in ms. Live: absolute time, which is the wallclock time if the player knows it.
   * VOD: offset from the start of the asset.
   */
  private getPlayheadTime(isLive: boolean): number | undefined {
    const player = this.player!;
    const time = isLive ? player.getCurrentTime() : player.getCurrentTime('relativetime' as TimeMode);
    return Number.isFinite(time) ? time * 1000 : undefined;
  }

  /** Live latency in ms */
  private getLatency(isLive: boolean): number | undefined {
    const player = this.player!;
    if (!isLive || !player.lowlatency) {
      return undefined;
    }
    const latency = player.lowlatency.getLatency();
    return Number.isFinite(latency) && latency > 0 ? latency * 1000 : undefined;
  }

  /** Dropped frames since session start. The player counts per source. */
  private getDroppedFramesOfSession(): number | undefined {
    const droppedFrames = this.player!.getDroppedVideoFrames();
    if (!Number.isFinite(droppedFrames)) {
      return undefined;
    }
    return this.sessionMetrics.droppedFramesOfSession(droppedFrames);
  }

  /** Play state as perceived by the user at request time */
  private getPlayState(): CmcdPlayStateToken {
    const player = this.player!;
    if (this.playbackState.hasFatalError) {
      return CmcdPlayStateToken.FatalError;
    }
    if (player.hasEnded()) {
      return CmcdPlayStateToken.Ended;
    }
    if (!this.playbackState.hasStarted) {
      // Blocked autoplay: the player pauses before playback starts.
      if (player.isPaused()) {
        return CmcdPlayStateToken.Paused;
      }
      const isAutoplay = !!player.getConfig().playback?.autoplay;
      return this.playbackState.playRequestedAt !== null || isAutoplay
        ? CmcdPlayStateToken.Starting
        : CmcdPlayStateToken.Preloading;
    }
    if (this.playbackState.isSeeking) {
      return CmcdPlayStateToken.Seeking;
    }
    if (player.isStalled()) {
      return CmcdPlayStateToken.Rebuffering;
    }
    if (player.isPaused()) {
      return CmcdPlayStateToken.Paused;
    }
    return CmcdPlayStateToken.Playing;
  }

  /** Ids longer than the maximum length of the key are omitted, as truncating could cause collisions. */
  private isValidId(key: 'cid' | 'sid', value: string, keys: CmcdKeyTable = this.keys): boolean {
    if (!value) {
      return false;
    }
    const maxLength = keys[key].maxLength;
    if (value.length <= maxLength) {
      return true;
    }
    this.warnOnce(`CMCD: '${key}' value '${value}' exceeds ${maxLength} characters and is not sent.`);
    return false;
  }

  /**
   * Main manifest requests set the format, so loading another source before the previous one
   * was unloaded is handled. An HLS variant request only sets it if still unknown (media playlist as source).
   * Returns `null` while unknown, as `sf` MUST NOT be sent then.
   */
  private getStreamingType(type: HttpRequestType): CmcdStreamingFormatToken | null {
    const requestTypes = this.player?.exports.HttpRequestType;
    if (type === requestTypes?.MANIFEST_DASH) {
      this.playbackState.manifestType = CmcdStreamingFormatToken.MpegDash;
    } else if (type === requestTypes?.MANIFEST_HLS_MASTER) {
      this.playbackState.manifestType = CmcdStreamingFormatToken.Hls;
    } else if (type === requestTypes?.MANIFEST_SMOOTH) {
      this.playbackState.manifestType = CmcdStreamingFormatToken.Smooth;
    } else if (type === requestTypes?.MANIFEST_HLS_VARIANT && !this.playbackState.manifestType) {
      this.playbackState.manifestType = CmcdStreamingFormatToken.Hls;
    }

    return this.playbackState.manifestType;
  }

  private getObjectType(type: HttpRequestType): CmcdObjectTypeToken {
    switch (type) {
      case this.player?.exports.HttpRequestType.MEDIA_AUDIO:
        // TODO: We can't distinguish between media and init segments
        return CmcdObjectTypeToken.AudioOnly;
      case this.player?.exports.HttpRequestType.MEDIA_VIDEO:
        // TODO: We can't distinguish between Video and muxed Audio/Video
        // TODO: We can't distinguish between media and init segments
        return CmcdObjectTypeToken.VideoOnly;
      case this.player?.exports.HttpRequestType.DRM_CERTIFICATE_FAIRPLAY:
      case this.player?.exports.HttpRequestType.DRM_LICENSE_CLEARKEY:
      case this.player?.exports.HttpRequestType.DRM_LICENSE_FAIRPLAY:
      case this.player?.exports.HttpRequestType.DRM_LICENSE_PLAYREADY:
      case this.player?.exports.HttpRequestType.DRM_LICENSE_WIDEVINE:
      case this.player?.exports.HttpRequestType.KEY_HLS_AES:
        return CmcdObjectTypeToken.CryptographicKeyOrLicenseOrCertificate;
      case this.player?.exports.HttpRequestType.MANIFEST_ADS:
      case this.player?.exports.HttpRequestType.MANIFEST_DASH:
      case this.player?.exports.HttpRequestType.MANIFEST_HLS_MASTER:
      case this.player?.exports.HttpRequestType.MANIFEST_HLS_VARIANT:
      case this.player?.exports.HttpRequestType.MANIFEST_SMOOTH:
        return CmcdObjectTypeToken.ManifestOrPlaylistTextFile;
      case this.player?.exports.HttpRequestType.MEDIA_SEGMENTINDEX:
        return CmcdObjectTypeToken.InitSegment;
      case this.player?.exports.HttpRequestType.MEDIA_SUBTITLES:
        return CmcdObjectTypeToken.CaptionOrSubtitle;
      default:
        return CmcdObjectTypeToken.Other;
    }
  }

  private addSegmentRequestSpecificData(data: CmcdDataV2, request: HttpRequest, mediaType: 'audio' | 'video') {
    if (!this.player) {
      return;
    }

    const isAudio = mediaType === 'audio';
    const currentQuality = isAudio ? this.playbackState.currentAudioQuality : this.playbackState.currentVideoQuality;

    if (currentQuality && currentQuality.bandwidth) {
      data.br = Math.round(currentQuality.bandwidth / 1000);
    }
    const media = this.getMediaState(mediaType, this.keys);
    for (const key of Object.keys(media) as (keyof CmcdMediaState)[]) {
      data[key] = media[key];
    }
    if (this.keys.dfa && !isAudio) {
      data.dfa = this.getDroppedFramesOfSession();
    }

    if (currentQuality) {
      try {
        const allSegments = this.player.getAvailableSegments();
        for (const mimeType in allSegments) {
          const segments = allSegments[mimeType][currentQuality.id];
          if (mimeType.startsWith(`${mediaType}/`) && segments) {
            this.addNextObjectAndObjectDuration(data, segments, request.url);
          }
        }
      } catch (error) {
        console.error(`Error processing ${mediaType} segments:`, error);
      }
    }
  }

  /** Values of a media type for the keys in `keys`, also used by Event Mode. Throws if a player API throws. */
  private getMediaState(mediaType: 'audio' | 'video', keys: CmcdKeyTable): CmcdMediaState {
    const player = this.player!;
    const isAudio = mediaType === 'audio';
    const state: CmcdMediaState = {};
    const throughput = isAudio
      ? this.playbackState.lastMeasuredThroughputAudio
      : this.playbackState.lastMeasuredThroughputVideo;
    if (throughput) {
      state.mtp = throughput;
    }

    const buffer = player.buffer.getLevel(
      player.exports.BufferType.ForwardDuration,
      isAudio ? player.exports.MediaType.Audio : player.exports.MediaType.Video
    );
    if (buffer.targetLevel > 0) {
      state.bl = buffer.level * 1000;
      state.dl = (buffer.level / player.getPlaybackSpeed()) * 1000;
      if (keys.tbl) {
        state.tbl = buffer.targetLevel * 1000;
      }
    }

    const qualities = isAudio ? player.getAvailableAudioQualities() : player.getAvailableVideoQualities();
    const topBitrate = qualities.reduce((prev, current) => Math.max(prev, current.bitrate), 0) / 1000;
    if (topBitrate > 0) {
      state.tb = topBitrate;
    }
    if (keys.lb) {
      const lowestBitrate = qualities.reduce(
        (prev, current) => (current.bitrate > 0 ? Math.min(prev, current.bitrate) : prev),
        Infinity
      );
      if (lowestBitrate !== Infinity) {
        state.lb = lowestBitrate / 1000;
      }
    }
    if (keys.pb) {
      const playbackData = isAudio ? player.getPlaybackAudioData() : player.getPlaybackVideoData();
      if (playbackData && playbackData.bitrate > 0) {
        state.pb = playbackData.bitrate / 1000;
      }
    }
    return state;
  }

  private addNextObjectAndObjectDuration(data: CmcdDataV2, segments: SegmentInfo[], requestUrl: string) {
    const currentSegmentIndex = segments.findIndex((value) => value.url === requestUrl);
    if (currentSegmentIndex > -1) {
      const currentSegment = segments[currentSegmentIndex];
      if (Number.isFinite(currentSegment.duration)) {
        data.d = Number(currentSegment.duration) * 1000;
      }

      if (currentSegmentIndex + 1 < segments.length) {
        const nextSegment = segments[currentSegmentIndex + 1];
        // TODO what about range requests?
        const relativePath = nextSegment.url ? toRelativeUrl(requestUrl, nextSegment.url) : null;
        if (relativePath) {
          data.nor = relativePath;
        }
      }
    }
  }
}
