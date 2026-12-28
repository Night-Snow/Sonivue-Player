uniform float uBass;
uniform float uBeat;
uniform float uFlux;
uniform float uCentroid;
uniform vec3 uBase;
uniform vec3 uHaloCool;
uniform vec3 uHaloWarm;
varying vec2 vUv;

float hash12(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main(){
  vec2 p = vUv - 0.5;
  float r = length(p * vec2(1.0, 1.2));

  // 屏幕空间只保留底色与低频呼吸光晕；空间参照交给 3D 世界坐标网格，
  // 避免网格不随摄影机移动而破坏前行的空间感
  float pulse = exp(-r * 3.4) * (0.012 + uBass * 0.12 + uBeat * 0.045);
  float halo = exp(-r * 7.0) * uFlux * 0.028;
  vec3 col = uBase + mix(uHaloCool, uHaloWarm, uCentroid * 0.5) * pulse;
  col += uHaloCool * 0.82 * halo;

  float vig = smoothstep(1.0, 0.25, r);
  col *= mix(0.66, 1.0, vig);
  // 8-bit 场景目标兜底抖动：半浮点目标下此噪声不可见
  col += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}
