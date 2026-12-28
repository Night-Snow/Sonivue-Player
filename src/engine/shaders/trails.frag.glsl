uniform float uGlow;
uniform float uBeat;
uniform vec3 uHigh;
uniform vec3 uMid;
uniform vec3 uLowMid;
uniform vec3 uBass;

varying float vSide;
varying float vEnergy;
varying float vLine;
varying float vPulse;

vec3 bandColor(float line){
  if (line < 0.5) return uHigh;
  if (line < 1.5) return uMid;
  if (line < 2.5) return uLowMid;
  return uBass;
}

void main(){
  float edge = pow(max(0.0, 1.0 - abs(vSide)), 1.5);
  // 每条流用自己的频段色：高音冰蓝 / 中音薄荷 / 中低音暖琥珀 / 低音柔橙
  vec3 col = bandColor(vLine);

  // 特效：沿轨迹跑的能量脉冲与节拍闪亮；没有任何沿长度的衰减，
  // 可见范围完全由摄影机视锥决定
  float pulse = pow(vPulse, 3.0);
  col = mix(col, vec3(1.0), pulse * (0.12 + uBeat * 0.22));
  float a = edge * (0.38 + vEnergy * 0.78) * (0.85 + pulse * (0.30 + uBeat * 0.42)) * uGlow;
  gl_FragColor = vec4(col * a, a);
}
