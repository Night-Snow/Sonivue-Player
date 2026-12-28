uniform sampler2D uBase;
uniform sampler2D uBloom;
uniform float uGlow;
uniform float uBloomOn;
varying vec2 vUv;

// 逐像素白噪声哈希：给 8-bit 输出加 ±0.5 LSB 抖动，打散深色径向渐变的同心色阶环
float hash12(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main(){
  vec3 base = texture2D(uBase, vUv).rgb;
  vec3 bl = texture2D(uBloom, vUv).rgb * uBloomOn;
  vec3 col = base + bl * (0.85 + uGlow * 0.9);

  float r = length(vUv - 0.5);
  col *= 1.0 - smoothstep(0.35, 0.85, r) * 0.35;
  col = col / (col + vec3(0.85)) * 1.85;
  // 抖动在色调映射之后、量化之前：幅度 ±0.5/255
  col += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}
