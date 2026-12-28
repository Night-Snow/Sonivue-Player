uniform float uGlow;
uniform vec3 uHigh;
uniform vec3 uMid;
uniform vec3 uLowMid;
uniform vec3 uLow;

varying float vLine;
varying float vBeat;

vec3 bandColor(float line){
  if (line < 0.5) return uHigh;
  if (line < 1.5) return uMid;
  if (line < 2.5) return uLowMid;
  return uLow;
}

void main(){
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  float core = smoothstep(0.16, 0.0, d);
  float halo = pow(max(0.0, 1.0 - d * 2.0), 2.2) * 0.6;

  vec3 col = bandColor(vLine);

  float a = (core * 1.8 + halo) * uGlow * (1.0 + vBeat * 0.8);
  gl_FragColor = vec4(col * a, a);
}
