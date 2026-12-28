uniform sampler2D uSpecTex;
uniform float uAspect;
uniform float uTime;
uniform float uBass;
uniform float uLoud;
uniform float uBeat;
uniform vec3 uBase;
uniform vec3 uLow;
uniform vec3 uLowMid;
uniform vec3 uMidC;
uniform vec3 uHighC;
uniform vec3 uHalo;
varying vec2 vUv;

float hash12(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

const float BANDS = 32.0;

// 频谱色带：左侧低频柔橙 → 暖琥珀 → 薄荷 → 右侧高频冰蓝
vec3 bandColor(float t){
  if (t < 0.34) return mix(uLow, uLowMid, t / 0.34);
  if (t < 0.67) return mix(uLowMid, uMidC, (t - 0.34) / 0.33);
  return mix(uMidC, uHighC, (t - 0.67) / 0.33);
}

float sdRoundBox(vec2 p, vec2 b, float r){
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main(){
  // 经典频谱柱：从左到右单向排布，低频在左、高频在右
  float X = vUv.x * uAspect;
  float ay = vUv.y;

  float left = 0.06 * uAspect;
  float W = 0.88 * uAspect;
  float cw = W / BANDS;
  float barW = cw * 0.58;
  float y0 = 0.30;

  // 背景：干净的深底 + 底部柔光，能量越强光晕越明显
  float r = length(vec2(X - uAspect * 0.5, ay - y0));
  vec3 col = uBase;
  col += uLow * exp(-r * 2.4) * (0.05 + uBass * 0.12);
  col += uHalo * exp(-r * 4.2) * (0.03 + uLoud * 0.07);
  col *= mix(0.70, 1.0, smoothstep(1.15, 0.15, r));

  float rel = X - left;
  if (rel >= 0.0 && rel < W) {
    float f = rel / cw;
    float bi = floor(f);
    float lx = rel - (bi + 0.5) * cw;
    float t = clamp((bi + 0.5) / BANDS, 0.0, 1.0);
    // 按频段位置连续采样：相邻柱之间是渐变而不是硬切换
    vec4 sp = texture2D(uSpecTex, vec2(clamp(f / BANDS, 0.0, 1.0), 0.5));
    float hgt = 0.012 + sp.r * 0.42;
    float pk = 0.012 + sp.g * 0.42;
    vec3 bc = bandColor(t);

    // 主柱：圆角胶囊，沿高度提亮
    float cy = y0 + hgt * 0.5;
    float d = sdRoundBox(vec2(lx, ay - cy), vec2(barW * 0.5, hgt * 0.5), barW * 0.5);
    float fill = smoothstep(0.003, -0.002, d);
    float grad = 0.80 + 0.40 * clamp((ay - y0) / max(hgt, 0.001), 0.0, 1.0);
    col = mix(col, bc * grad, fill);

    // 柱体周围的柔光：只在柱底以上起效，避免整屏发雾
    float halo = exp(-max(d, 0.0) * 30.0) * (0.10 + sp.r * 0.55) * smoothstep(y0 - 0.06, y0 + 0.04, ay);
    col += bc * halo * 0.30;

    // 峰值保持：柱顶上方一小段亮帽
    float dp = sdRoundBox(vec2(lx, ay - pk), vec2(barW * 0.5, 0.0045), 0.0045);
    float cap = smoothstep(0.003, -0.001, dp) * smoothstep(0.03, 0.10, sp.g);
    col = mix(col, mix(bc, vec3(1.0), 0.35), cap * 0.85);

    // 玻璃倒影：基线下方镜像柱体，快速衰减
    if (ay < y0) {
      float ry = y0 - (ay - y0);
      float dr = sdRoundBox(vec2(lx, ry - cy), vec2(barW * 0.5, hgt * 0.5), barW * 0.5);
      float refl = smoothstep(0.003, -0.002, dr) * exp(-(y0 - ay) * 9.0) * 0.16;
      col = mix(col, bc, refl);
    }
  }

  // 基线：一条极淡的水平细线，给柱底一个落点
  float line = smoothstep(0.0035, 0.0, abs(ay - y0)) * smoothstep(left - 0.02, left + 0.02, X) * smoothstep(left + W + 0.02, left + W - 0.02, X);
  col += mix(uLowMid, uMidC, 0.5) * line * 0.18;

  // 极轻的暗角，边缘不抢中心
  vec2 v = (vUv - 0.5) * vec2(1.0, 1.1);
  col *= 1.0 - smoothstep(0.45, 0.95, length(v)) * 0.30;
  // 8-bit 场景目标兜底抖动：半浮点目标下此噪声不可见
  col += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}
