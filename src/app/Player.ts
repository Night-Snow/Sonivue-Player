import { AudioEngine } from '../audio/AudioEngine';
import { analyzeAudio, sampleTimeline, type Timeline } from '../audio/timeline';
import { emptyParams, type MusicParams } from '../engine/types';
import { fileAudioSource, readTrackMetadata, releaseCover, type AudioSource } from './metadata';
import { isTauri, fileFromNative, mediaUrl, nativeAudioSource } from './native';
import type { RepeatMode, ScannedFile, SortKey, Track } from './types';

export interface PlayerHooks {
  /** 曲库 / 当前曲目 / 播放模式变化，需要重渲染列表与按钮 */
  onChange(): void;
  /** 进度、时长、缓冲变化 */
  onTime(): void;
  /** 切歌：更新歌曲信息卡与系统媒体信息 */
  onTrack(t: Track | null): void;
  onStatus(text: string, state?: string): void;
}

const META_CONCURRENCY = 6;
/** 超过这个长度的单曲离线解码会占掉几百 MB 内存，直接退回实时分析 */
const MAX_ANALYZE_SECONDS = 15 * 60;
/** 只保留最近若干首的分析结果，长曲库也不会把内存吃满 */
const TIMELINE_CACHE = 12;

export interface AddResult {
  added: number;
  updated: number;
  /** 本次新增或变化的曲目；主进程只把这些记录增量写入 IndexedDB */
  changed: Track[];
}

/** 播放列表状态 + 播放控制 + 系统媒体键，UI 层只调这里的方法并渲染回调 */
export class Player {
  readonly tracks: Track[] = [];
  currentId: string | null = null;
  filter = '';
  sort: SortKey = 'default';
  shuffle = false;
  repeat: RepeatMode = 'all';

  el: HTMLAudioElement;
  readonly audio: AudioEngine;
  private hooks: PlayerHooks;
  private bag: string[] = [];
  private objectURL: string | null = null;
  private loadToken = 0;
  private muted = false;
  private lastVolume = 0.9;
  /** 每首歌的离线特征时间线（整首音量动态范围 + 各频段特征），按 id 缓存 */
  private timelines = new Map<string, Timeline>();
  private timelinePending = new Map<string, number>();
  private timelineFailed = new Set<string>();
  /** 切歌时自增，让上一首还在跑的分析立刻停下 */
  private analyzeToken = 0;
  /** 恢复曲目从本地 HTTP 流读取整首字节时使用；切歌/清空立刻中止下载 */
  private analysisFetch: AbortController | null = null;
  /** 分析期间被拦下的播放请求：时间线就绪后自动开始，不用用户再点一次 */
  private playAfterAnalysis = false;
  private paramsOut: MusicParams = emptyParams();
  private idleParams: MusicParams = { ...emptyParams(), loudness: 0.45 };

  constructor(el: HTMLAudioElement, audio: AudioEngine, hooks: PlayerHooks) {
    this.el = el;
    this.audio = audio;
    this.hooks = hooks;
    this.lastVolume = el.volume || 0.9;
    this.bindElement(el);
    this.bindMediaSession();
  }

  /**
   * 把播放事件绑到指定元素。元素在整个生命周期内不变（切歌只换 src），
   * 这里的 `this.el !== el` 判断只作为元素被替换时的保险。
   */
  private bindElement(el: HTMLAudioElement): void {
    el.addEventListener('play', () => {
      if (this.el !== el) return;
      this.hooks.onChange();
      const t = this.current;
      this.hooks.onStatus('播放中 · ' + (t ? t.title : ''));
      this.setMediaPlaybackState('playing');
    });
    el.addEventListener('pause', () => {
      if (this.el !== el) return;
      this.hooks.onChange();
      if (this.currentId) this.hooks.onStatus('已暂停');
      this.setMediaPlaybackState('paused');
    });
    el.addEventListener('ended', () => {
      if (this.el !== el) return;
      this.next(true);
    });
    el.addEventListener('loadedmetadata', () => {
      if (this.el !== el) return;
      const t = this.current;
      if (t && isFinite(el.duration)) {
        t.duration = el.duration;
        this.hooks.onChange();
      }
      this.hooks.onTime();
    });
    el.addEventListener('durationchange', () => { if (this.el === el) this.hooks.onTime(); });
    el.addEventListener('timeupdate', () => { if (this.el === el) this.hooks.onTime(); });
    el.addEventListener('progress', () => { if (this.el === el) this.hooks.onTime(); });
    el.addEventListener('error', () => {
      if (this.el !== el || !this.currentId) return;
      this.hooks.onStatus('无法播放「' + (this.current?.title || '') + '」，请确认歌曲文件没有损坏', 'err');
    });
  }

  /* ── 派生状态 ── */
  get current(): Track | null {
    return this.tracks.find((t) => t.id === this.currentId) || null;
  }
  get paused(): boolean { return this.el.paused || this.el.ended; }
  get duration(): number { return isFinite(this.el.duration) ? this.el.duration : 0; }
  get currentTime(): number { return this.el.currentTime || 0; }
  get volume(): number { return this.muted ? 0 : this.el.volume; }
  get isMuted(): boolean { return this.muted; }
  /**
   * 当前曲目是否还在等离线分析。分析未完成时禁止播放：
   * 整曲离线解码与原生播放解码同时跑会互相抢资源，正是换歌时无声 / 爆音 / 变速的来源。
   * 分析失败（退回实时分析链）不再拦截，否则老格式会永远播不了。
   */
  get analyzing(): boolean {
    const id = this.currentId;
    if (!id) return false;
    if (this.timelineFailed.has(id)) return false;
    // 只拦「当前这一首」自己的分析：上一首的整曲解码可能还在跑（decodeAudioData 不能中断），
    // 但它绝不能挡住已经在缓存里的歌 —— 否则切回已分析过的歌会一直不出声。
    return this.timelinePending.has(id);
  }
  get bufferedRatio(): number {
    const d = this.duration;
    if (!d || !this.el.buffered.length) return 0;
    let end = 0;
    for (let i = 0; i < this.el.buffered.length; i++) end = Math.max(end, this.el.buffered.end(i));
    return Math.min(1, end / d);
  }

  /** 过滤 + 排序后的列表；随机模式下播放顺序另由 shuffleBag 决定 */
  get visible(): Track[] {
    const q = this.filter.trim().toLowerCase();
    let list = this.tracks;
    if (q) {
      list = list.filter((t) =>
        (t.title + ' ' + t.artist + ' ' + t.album + ' ' + t.name).toLowerCase().includes(q));
    }
    const arr = list.slice();
    if (this.sort === 'title') arr.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN', { numeric: true }));
    else if (this.sort === 'artist') arr.sort((a, b) => (a.artist || 'zzz').localeCompare(b.artist || 'zzz', 'zh-CN', { numeric: true }));
    else if (this.sort === 'duration') arr.sort((a, b) => a.duration - b.duration);
    return arr;
  }

  /* ── 曲库 ── */
  async add(files: ScannedFile[], onProgress?: (done: number, total: number) => void): Promise<AddResult> {
    type Work = { source: ScannedFile; existing: Track | null };
    const byPath = new Map(this.tracks.map((t) => [t.path.toLowerCase(), t]));
    const work: Work[] = [];
    const changed: Track[] = [];
    const queued = new Set<string>();

    // 去重必须在读取任何标签字节之前完成；大小/修改时间变化才重新解析原记录。
    for (const source of files) {
      const pathKey = source.path.toLowerCase();
      if (queued.has(pathKey)) continue;
      queued.add(pathKey);
      const size = source.file?.size ?? source.size;
      const existing = byPath.get(pathKey) || null;
      if (existing) {
        const sameSize = existing.size === size;
        const nextMtime = source.modifiedMs || 0;
        const sameMtime = !nextMtime || !existing.modifiedMs || existing.modifiedMs === nextMtime;
        if (sameSize && sameMtime) {
          if (!existing.modifiedMs && nextMtime) {
            existing.modifiedMs = nextMtime;
            changed.push(existing);
          }
          continue;
        }
      }
      work.push({ source, existing });
    }

    if (!work.length) {
      this.hooks.onStatus(changed.length ? '已更新歌曲文件信息' : '这些歌曲已经在歌单里了');
      if (changed.length) this.hooks.onChange();
      return { added: 0, updated: 0, changed };
    }

    let done = 0;
    let added = 0;
    let updated = 0;
    for (let i = 0; i < work.length; i += META_CONCURRENCY) {
      const batch = work.slice(i, i + META_CONCURRENCY);
      const built = await Promise.all(batch.map(async (item) => {
        let m: Awaited<ReturnType<typeof readTrackMetadata>> | null = null;
        try {
          const source = await this.metadataSource(item.source);
          if (source) m = await readTrackMetadata(source);
        } catch (e) {
          console.warn('[player] 读取歌曲信息失败：' + item.source.name, e);
        }
        return { ...item, m };
      }));
      for (const item of built) {
        const size = item.source.file?.size ?? item.source.size;
        if (item.existing) {
          if (!item.m) {
            // 文件信息变化但标签暂时读失败时，保留旧元数据，只更新可确认的文件属性。
            item.existing.size = size;
            item.existing.modifiedMs = item.source.modifiedMs || item.existing.modifiedMs;
            item.existing.file = item.source.file ?? item.existing.file;
          } else {
            const oldCover = item.existing.cover;
            Object.assign(item.existing, this.makeTrack(item.source, item.m, item.existing));
            releaseCover(oldCover);
          }
          updated++;
          changed.push(item.existing);
        } else if (item.m) {
          const t = this.makeTrack(item.source, item.m);
          this.tracks.push(t);
          byPath.set(t.path.toLowerCase(), t);
          added++;
          changed.push(t);
        }
      }
      done += batch.length;
      if (onProgress) onProgress(done, work.length);
      if ((done / META_CONCURRENCY) % 3 === 0) this.hooks.onChange();
    }
    this.reshuffle();
    this.hooks.onChange();
    if (added && !this.currentId && this.tracks.length) await this.load(this.tracks[0].id, false);
    return { added, updated, changed };
  }

  private async metadataSource(s: ScannedFile): Promise<AudioSource | null> {
    if (s.file) return fileAudioSource(s.file);
    if (s.srcPath && isTauri()) {
      return nativeAudioSource({ name: s.name, path: s.srcPath, size: s.size, modifiedMs: s.modifiedMs });
    }
    return null;
  }

  private makeTrack(
    s: ScannedFile,
    m: Awaited<ReturnType<typeof readTrackMetadata>> | null,
    base?: Track,
  ): Track {
    const coverBlob = m?.coverBlob || null;
    const cover = coverBlob ? URL.createObjectURL(coverBlob) : null;
    const fileName = s.file?.name ?? s.name;
    const stem = fileName.replace(/\.[^.]+$/, '');
    const size = s.file?.size ?? s.size;
    return {
      id: base?.id ?? crypto.randomUUID(),
      name: stem,
      path: s.path,
      size,
      modifiedMs: s.modifiedMs || base?.modifiedMs || 0,
      addedAt: base?.addedAt ?? Date.now(),
      title: (m && m.title) || stem,
      artist: m?.artist || '', album: m?.album || '', year: m?.year || '',
      genre: m?.genre || '', trackNo: m?.trackNo || '',
      duration: m?.duration || 0,
      sampleRate: m?.sampleRate || 0, channels: m?.channels || 0,
      format: m?.format || (fileName.split('.').pop() || '').toUpperCase(),
      coverMime: m?.coverMime || '',
      lyricsText: m?.lyrics || '',
      coverBlob,
      handle: s.handle ?? base?.handle ?? null,
      srcPath: s.srcPath ?? base?.srcPath ?? null,
      file: s.file ?? base?.file ?? null,
      cover,
      url: base?.url ?? null,
    };
  }

  remove(id: string): void {
    const i = this.tracks.findIndex((t) => t.id === id);
    if (i < 0) return;
    const t = this.tracks[i];
    if (t.url && t.url.startsWith('blob:')) URL.revokeObjectURL(t.url);
    releaseCover(t.cover);
    this.tracks.splice(i, 1);
    this.bag = this.bag.filter((x) => x !== id);
    this.timelines.delete(id);
    this.timelineFailed.delete(id);
    if (this.currentId === id) {
      this.cancelAnalysisFetch();
      this.analyzeToken++;
      this.currentId = null;
      this.el.removeAttribute('src');
      this.el.load();
      const nxt = this.tracks[Math.min(i, this.tracks.length - 1)];
      if (nxt) void this.load(nxt.id, false);
      else this.hooks.onTrack(null);
    }
    this.hooks.onChange();
  }

  clear(): void {
    for (const t of this.tracks) {
      if (t.url && t.url.startsWith('blob:')) URL.revokeObjectURL(t.url);
      releaseCover(t.cover);
    }
    this.tracks.length = 0;
    this.currentId = null;
    this.bag = [];
    this.cancelAnalysisFetch();
    this.analyzeToken++;
    this.playAfterAnalysis = false;
    this.timelines.clear();
    this.timelinePending.clear();
    this.timelineFailed.clear();
    if (this.objectURL && this.objectURL.startsWith('blob:')) URL.revokeObjectURL(this.objectURL);
    this.objectURL = null;
    this.el.removeAttribute('src');
    this.el.load();
    this.hooks.onTrack(null);
    this.hooks.onChange();
  }

  /** 用恢复出来的曲目整体替换曲库（已含封面 URL 与 File） */
  replaceAll(tracks: Track[]): void {
    this.clear();
    this.tracks.push(...tracks);
    this.reshuffle();
    this.hooks.onChange();
  }

  /* ── 切歌 ── */
  async load(id: string, autoplay = true): Promise<void> {
    const t = this.tracks.find((x) => x.id === id);
    if (!t) return;
    const token = ++this.loadToken;
    // 切歌就让上一首还在跑的分析立刻停下，别白烧 CPU
    this.cancelAnalysisFetch();
    this.analyzeToken++;
    let src: string | null = null;
    if (t.srcPath && isTauri()) {
      // 桌面外壳：扫描目录的 asset 授权只在本次运行有效，不能作为恢复后播放的前置条件。
      // 本地 HTTP 流直接按恢复的绝对路径登记曲目，不依赖 asset scope，也不需要先读完整首歌。
      src = await mediaUrl(t.srcPath);
      if (token !== this.loadToken) return;
      if (!src) {
        // 只有本地流不可用时才回退到 asset 整文件读取；blob 的代价是整首歌驻留内存。
        let file = t.file;
        if (!file) {
          const name = t.format ? t.name + '.' + t.format.toLowerCase() : t.name;
          file = await fileFromNative({ name, path: t.srcPath, size: t.size, modifiedMs: t.modifiedMs || 0 });
          if (token !== this.loadToken) return;
          if (!file) { this.hooks.onStatus('无法读取这首歌，请重新添加它所在的文件夹', 'err'); return; }
          t.file = file;
        }
        src = URL.createObjectURL(file);
      }
    } else {
      let file = t.file;
      if (!file && t.handle) {
        try { file = await t.handle.getFile(); t.file = file; } catch {
          this.hooks.onStatus('无法再次读取这个文件夹，请重新添加', 'err'); return;
        }
      }
      if (!file) return;
      if (token !== this.loadToken) return;
      src = URL.createObjectURL(file);
    }
    // 旧源的 blob 不能在新源生效前回收，否则正在播放的元素会瞬间断流，
    // 多文件连播时的「无声 / 卡顿」主要来自这里。先记下来，等新源出数据再回收。
    const prev = this.current;
    const stale = [this.objectURL, prev ? prev.url : null];

    t.url = src;
    this.currentId = id;
    this.el.src = src;
    this.objectURL = src.startsWith('blob:') ? src : null;
    if (prev) prev.url = null;
    this.releaseLater(stale, src);

    this.audio.resetFeatures();
    // 换歌时上一首遗留的「等分析完再播」不能带到新曲目上
    this.playAfterAnalysis = false;
    this.beginAnalysis(t);
    this.hooks.onTrack(t);
    this.hooks.onChange();
    this.hooks.onTime();
    this.updateMediaMetadata(t);
    if (autoplay) this.play();
    else this.hooks.onStatus(this.analyzing ? '正在准备「' + t.title + '」' : '已准备好，点播放键开始');
  }

  /** 延迟回收旧 blob：新源开始出数据（或 4 秒兜底）后再 revoke，避免换歌瞬间断流 */
  private releaseLater(urls: Array<string | null>, keep: string): void {
    const list = Array.from(new Set(urls.filter((u): u is string => !!u && u.startsWith('blob:') && u !== keep)));
    if (!list.length) return;
    let done = false;
    const run = (): void => {
      if (done) return;
      done = true;
      for (const u of list) { try { URL.revokeObjectURL(u); } catch { /* 已回收 */ } }
    };
    this.el.addEventListener('loadeddata', run, { once: true });
    window.setTimeout(run, 4000);
  }

  /* ── 离线特征时间线 ── */
  private cancelAnalysisFetch(): void {
    this.analysisFetch?.abort();
    this.analysisFetch = null;
  }

  /** 触发整首歌的离线分析；同一首只跑一次，切回已分析过的歌立刻可用 */
  private beginAnalysis(t: Track): void {
    if (this.timelines.has(t.id) || this.timelineFailed.has(t.id)) return;
    // 上一次分析只属于旧的切歌代号：代号变了说明它已被取消，必须重新起一次，
    // 否则「同一切歌代号内重复调用」之外的场景会永远拿不到特征。
    if (this.timelinePending.get(t.id) === this.analyzeToken) return;
    const file = t.file;
    const streamUrl = !file && t.srcPath && isTauri() && t.url && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url)
      ? t.url : null;
    if (!file && !streamUrl) {
      this.timelineFailed.add(t.id);
      this.useRealtime();
      return;
    }
    if (t.duration > MAX_ANALYZE_SECONDS) {
      this.timelineFailed.add(t.id);
      this.useRealtime();
      return;
    }
    const token = this.analyzeToken;
    const isCurrent = (): boolean => this.currentId === t.id;
    const controller = streamUrl ? new AbortController() : null;
    if (controller) this.analysisFetch = controller;
    this.timelinePending.set(t.id, token);
    void (async () => {
      try {
        let buf: ArrayBuffer;
        if (file) {
          buf = await file.arrayBuffer();
        } else {
          // 恢复曲目没有扫描期留下的 File。本地流已由 media_url 授权，按需读一份完整压缩字节，
          // decodeAudioData 会接管它；分析结束或切歌中止后不把 File/ArrayBuffer 留在 Track 上。
          // 不传 cache 等自定义请求选项：服务端响应已带 Cache-Control: no-store，
          // 保持简单 GET 可避免 Chromium 额外预检，而媒体服务只实现 GET/HEAD。
          const res = await fetch(streamUrl!, { signal: controller!.signal });
          if (!res.ok) throw new Error('analysis source HTTP ' + res.status);
          buf = await res.arrayBuffer();
        }
        if (token !== this.analyzeToken) return;
        const tl = await analyzeAudio(buf, {
          canceled: () => token !== this.analyzeToken,
          onProgress: token === this.analyzeToken && isCurrent()
            ? (r) => this.hooks.onStatus('正在准备「' + t.title + '」 ' + Math.round(r * 100) + '%')
            : undefined,
        });
        if (token !== this.analyzeToken) return;
        if (!tl) {
          this.timelineFailed.add(t.id);
          if (isCurrent()) this.useRealtime();
          return;
        }
        this.rememberTimeline(t.id, tl);
        if (isCurrent() && !this.playAfterAnalysis) {
          this.hooks.onStatus(this.paused ? '已准备好，点播放键开始' : '播放中 · ' + t.title);
        }
      } catch (e) {
        if (token === this.analyzeToken) {
          console.warn('[player] 离线分析失败，已退回实时分析：' + t.title, e);
          this.timelineFailed.add(t.id);
          if (isCurrent()) this.useRealtime();
        }
      } finally {
        if (controller && this.analysisFetch === controller) this.analysisFetch = null;
        if (this.timelinePending.get(t.id) === token) this.timelinePending.delete(t.id);
        this.hooks.onChange();
        this.releaseDeferredPlay();
      }
    })();
  }

  /**
   * 分析任务收尾：若有被拦下的播放请求，且此刻已经没有任何分析在跑，立刻开始。
   * 放在每个任务的 finally 里，是因为挡住播放的可能不是当前曲目，而是刚切走的那首。
   */
  private releaseDeferredPlay(): void {
    if (!this.playAfterAnalysis || this.analyzing) return;
    this.playAfterAnalysis = false;
    this.play();
  }

  private rememberTimeline(id: string, tl: Timeline): void {
    this.timelines.set(id, tl);
    if (this.timelines.size <= TIMELINE_CACHE) return;
    // Map 保持插入顺序：淘汰最久没重新分析过、且不是当前播放的那首
    for (const key of this.timelines.keys()) {
      if (key === id || key === this.currentId) continue;
      this.timelines.delete(key);
      break;
    }
  }

  /** 离线分析不可用时的兜底：启用实时分析链（正常播放不会走到这里） */
  private useRealtime(): void {
    if (!this.audio.ensure()) return;
    this.audio.resume();
    this.audio.resetFeatures();
  }

  /** 主循环每帧调用：按当前播放位置查整首歌的特征表 */
  sampleParams(renderTime: number, dt: number): MusicParams {
    const id = this.currentId;
    const tl = id ? this.timelines.get(id) : null;
    let p: MusicParams;
    if (tl) {
      sampleTimeline(tl, this.currentTime, renderTime, dt, this.paramsOut);
      p = this.paramsOut;
    } else if (id && this.timelineFailed.has(id) && this.audio.ctx) {
      // 兜底实时链：分析失败或超长曲目。没有未来数据，视觉侧只能按上升沿触发
      p = this.audio.read(renderTime, dt);
    } else {
      // 分析尚未完成：先给中性参数，避免用实时链把「换歌前的最静」写进判断
      p = this.idleParams;
      p.time = renderTime;
      p.dt = dt;
    }
    // 视觉侧需要知道播放位置与是否正在播放；音频特征仍由上面的三路采样提供。
    p.songTime = this.currentTime;
    p.playing = !this.el.paused && !this.el.ended;
    return p;
  }

  play(): void { this.togglePlay(true); }
  pause(): void {
    this.playAfterAnalysis = false;
    this.el.pause();
  }
  togglePlay(force?: boolean): void {
    if (!this.currentId) { this.hooks.onStatus('歌单里还没有歌曲，先添加一些音乐'); return; }
    // 正常播放不建 Web Audio 分析链：<audio> 完全由原生解码器驱动，
    // 换歌 / 多文件并发时不会再有二次解码抢资源导致的卡顿与变速。
    this.audio.resume();
    if (force === true || this.el.paused) {
      if (this.analyzing) {
        // 分析期间不放声音，等时间线就绪后自动接上（用户点了播放也不丢）
        this.playAfterAnalysis = true;
        this.hooks.onStatus('正在准备「' + (this.current?.title || '') + '」，完成后会自动播放');
        return;
      }
      this.playAfterAnalysis = false;
      const p = this.el.play();
      if (p && p.catch) p.catch(() => this.hooks.onStatus('无法播放，请再点一次播放键', 'err'));
    } else {
      this.playAfterAnalysis = false;
      this.el.pause();
    }
  }

  next(auto = false): void {
    const list = this.visible;
    if (!list.length) return;
    if (auto && this.repeat === 'one') {
      this.el.currentTime = 0;
      this.play();
      return;
    }
    let id: string | null = null;
    if (this.shuffle) {
      if (!this.bag.length) {
        if (!auto && this.repeat === 'off') { this.hooks.onStatus('播放结束'); return; }
        this.reshuffle();
      }
      id = this.bag.pop() || null;
    } else {
      const i = list.findIndex((t) => t.id === this.currentId);
      if (i + 1 < list.length) id = list[i + 1].id;
      else if (this.repeat === 'all') id = list[0].id;
      else { if (auto) this.hooks.onStatus('播放结束'); return; }
    }
    if (id && id !== this.currentId) void this.load(id, true);
    else if (id) { this.el.currentTime = 0; this.play(); }
  }

  prev(): void {
    if (this.currentTime > 3) { this.el.currentTime = 0; return; }
    const list = this.visible;
    if (!list.length) return;
    const i = list.findIndex((t) => t.id === this.currentId);
    const j = i <= 0 ? (this.repeat === 'off' ? 0 : list.length - 1) : i - 1;
    void this.load(list[j].id, true);
  }

  private reshuffle(): void {
    const ids = this.tracks.map((t) => t.id).filter((id) => id !== this.currentId);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    this.bag = ids;
  }

  /* ── 进度、音量、模式 ── */
  seekRatio(r: number): void {
    const d = this.duration;
    if (d > 0) this.el.currentTime = Math.max(0, Math.min(d, r * d));
  }
  seekBy(sec: number): void {
    if (!this.currentId) return;
    this.el.currentTime = Math.max(0, Math.min(this.duration || 0, this.currentTime + sec));
  }
  setVolume(v: number): void {
    this.lastVolume = Math.max(0, Math.min(1, v));
    if (this.lastVolume > 0) this.muted = false;
    this.audio.setVolume(this.muted ? 0 : this.lastVolume);
    this.hooks.onChange();
  }
  toggleMute(): void {
    this.muted = !this.muted;
    this.audio.setVolume(this.muted ? 0 : this.lastVolume);
    this.hooks.onChange();
  }
  toggleShuffle(): void {
    this.shuffle = !this.shuffle;
    if (this.shuffle) this.reshuffle();
    this.hooks.onChange();
    this.hooks.onStatus(this.shuffle ? '随机播放：开' : '随机播放：关');
  }
  cycleRepeat(): void {
    this.repeat = this.repeat === 'all' ? 'one' : this.repeat === 'one' ? 'off' : 'all';
    this.hooks.onChange();
    this.hooks.onStatus('循环模式：' + ({ all: '列表循环', one: '单曲循环', off: '不循环' })[this.repeat]);
  }

  /* ── 系统媒体键 ── */
  private setMediaPlaybackState(state: 'playing' | 'paused'): void {
    const ms = navigator.mediaSession;
    if (ms) ms.playbackState = state;
  }
  private updateMediaMetadata(t: Track): void {
    const ms = navigator.mediaSession;
    if (!ms || typeof MediaMetadata === 'undefined') return;
    try {
      ms.metadata = new MediaMetadata({
        title: t.title, artist: t.artist || '未知艺术家', album: t.album || '本地音乐',
        artwork: t.cover ? [{ src: t.cover, sizes: '512x512', type: t.coverMime || 'image/jpeg' }] : [],
      });
    } catch { /* 某些浏览器对 blob artwork 有限制 */ }
  }
  private bindMediaSession(): void {
    const ms = navigator.mediaSession;
    if (!ms || !ms.setActionHandler) return;
    const set = (action: MediaSessionAction, fn: (details?: MediaSessionActionDetails) => void) => {
      try { ms.setActionHandler(action, fn); } catch { /* 不支持的 action */ }
    };
    set('play', () => this.play());
    set('pause', () => this.pause());
    set('previoustrack', () => this.prev());
    set('nexttrack', () => this.next());
    set('seekto', (details) => {
      if (details && typeof details.seekTime === 'number') this.el.currentTime = details.seekTime;
    });
  }
}
