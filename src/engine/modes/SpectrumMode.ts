import * as THREE from 'three';
import quadVert from '../shaders/quad.vert.glsl?raw';
import spectrumFrag from '../shaders/spectrum.frag.glsl?raw';
import type { VisualMode } from './types';
import {
  BAND_COLORS, SPECTRUM_BANDS,
  type EngineSettings, type MusicParams, type QualityLevel, type ShaderPalette,
} from '../types';

/**
 * 频谱模式（默认）：全屏 GLSL 圆角频谱柱，从左到右单向排布，低频在左、高频在右。
 * 数据来自 32 段对数频谱（离线时间线逐帧查表，实时链回退同一套频段换算），
 * 柱高与峰值保持都在这里做时间平滑：安静段落更慢更柔，能量高的段落响应更快。
 */
export class SpectrumMode implements VisualMode {
  readonly scene = new THREE.Scene();
  private readonly cam: THREE.PerspectiveCamera;
  private readonly mat: THREE.ShaderMaterial;
  private readonly tex: THREE.DataTexture;
  private readonly data = new Uint8Array(SPECTRUM_BANDS * 4);
  private readonly smooth = new Float32Array(SPECTRUM_BANDS);
  private readonly peak = new Float32Array(SPECTRUM_BANDS);

  constructor(aspect: number) {
    this.cam = new THREE.PerspectiveCamera(45, aspect, 0.1, 100);
    this.tex = new THREE.DataTexture(this.data, SPECTRUM_BANDS, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.tex.minFilter = THREE.LinearFilter;
    this.tex.magFilter = THREE.LinearFilter;
    this.tex.wrapS = THREE.ClampToEdgeWrapping;
    this.tex.wrapT = THREE.ClampToEdgeWrapping;
    this.tex.unpackAlignment = 1;
    this.tex.needsUpdate = true;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: spectrumFrag,
      uniforms: {
        uSpecTex: { value: this.tex },
        uAspect: { value: aspect },
        uTime: { value: 0 },
        uBass: { value: 0 },
        uLoud: { value: 0 },
        uBeat: { value: 0 },
        uBase: { value: new THREE.Vector3(0.043, 0.055, 0.078) },
        uLow: { value: new THREE.Vector3(BAND_COLORS[3][0], BAND_COLORS[3][1], BAND_COLORS[3][2]) },
        uLowMid: { value: new THREE.Vector3(BAND_COLORS[2][0], BAND_COLORS[2][1], BAND_COLORS[2][2]) },
        uMidC: { value: new THREE.Vector3(BAND_COLORS[1][0], BAND_COLORS[1][1], BAND_COLORS[1][2]) },
        uHighC: { value: new THREE.Vector3(BAND_COLORS[0][0], BAND_COLORS[0][1], BAND_COLORS[0][2]) },
        uHalo: { value: new THREE.Vector3(0.24, 0.48, 0.68) },
      },
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    quad.frustumCulled = false;
    this.scene.add(quad);
  }

  get camera(): THREE.PerspectiveCamera { return this.cam; }

  setAspect(aspect: number): void {
    this.cam.aspect = aspect;
    this.cam.updateProjectionMatrix();
    this.mat.uniforms.uAspect.value = aspect;
  }

  /** 主题/封面联动只改底色与氛围光晕；频谱柱保持固定的频段色映射 */
  setPalette(p: ShaderPalette): void {
    (this.mat.uniforms.uBase.value as THREE.Vector3).set(p.base[0], p.base[1], p.base[2]);
    (this.mat.uniforms.uHalo.value as THREE.Vector3).set(p.halo[0], p.halo[1], p.halo[2]);
  }

  setQuality(_q: QualityLevel): void { /* 全屏单 quad，体量固定，画质档位由宿主统一处理 */ }

  update(p: MusicParams, s: EngineSettings, _dpr: number): void {
    const dt = Math.min(0.05, Math.max(0.001, p.dt));
    const sens = s.sensitivity;
    const loud = Math.min(1, Math.max(0, p.loudness));
    // 时间常数随能量变化：安静段落更慢更柔，能量高的段落跟得更紧
    const attack = 0.045 + (1 - loud) * 0.075;
    const release = 0.16 + (1 - loud) * 0.20;
    const decay = 0.16 + loud * 0.22;
    const spec = p.spectrum;
    for (let i = 0; i < SPECTRUM_BANDS; i++) {
      const raw = spec && i < spec.length ? spec[i] : 0;
      const target = Math.min(1, Math.max(0, raw * sens));
      const cur = this.smooth[i];
      const tau = target > cur ? attack : release;
      const next = cur + (target - cur) * (1 - Math.exp(-dt / tau));
      this.smooth[i] = next;
      let pk = this.peak[i];
      if (next >= pk) pk = next;
      else pk = Math.max(next, pk - dt * decay);
      this.peak[i] = pk;
      const o = i * 4;
      this.data[o] = Math.round(next * 255);
      this.data[o + 1] = Math.round(pk * 255);
      this.data[o + 2] = 0;
      this.data[o + 3] = 255;
    }
    this.tex.needsUpdate = true;
    const u = this.mat.uniforms;
    u.uTime.value = p.time;
    u.uBass.value = p.bass * sens;
    u.uLoud.value = loud;
    u.uBeat.value = p.beat * sens;
  }

  dispose(): void {
    this.tex.dispose();
    this.mat.dispose();
    this.scene.traverse((o) => {
      const m = o as unknown as { geometry?: THREE.BufferGeometry };
      m.geometry?.dispose();
    });
  }
}
