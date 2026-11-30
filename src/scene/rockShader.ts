/**
 * Shaders for the cave rock surface.
 *
 * Lighting is computed per fragment from the *same* lamp list and the *same*
 * photometric distribution the irradiance solver uses, so what the eye sees
 * matches what the algae model is dosing. A vertex-baked-only approach cannot
 * resolve a beam edge on a 300k-triangle cave at 20k analysis samples.
 *
 * Two modes share the shader:
 *   0 = lighting  → rock albedo × direct light + wet-rock specular
 *   1 = risk      → categorical algae-risk colour, flat-shaded (no lighting)
 *
 * Budget: at most 8 luminaires are uploaded per frame, which is the standard
 * forward-lighting compromise. The solver still uses all 40 for the dose
 * numbers; this is presentation only.
 */

export const ROCK_VERTEX = `
precision highp float;
attribute vec3 position;
attribute vec3 normal;
attribute vec3 color;
uniform mat4 world;
uniform mat4 view;
uniform mat4 worldViewProjection;
varying vec3 vNormalW;
varying vec3 vPosW;
varying vec3 vColor;
varying vec3 vEyeW;
void main(void) {
  vec4 wp = world * vec4(position, 1.0);
  vPosW = wp.xyz;
  vNormalW = normalize((world * vec4(normal, 0.0)).xyz);
  vColor = color;
  // Eye position in world space from the view matrix. ShaderMaterial does not
  // inject cameraPosition.
  mat3 rot = mat3(view);
  vEyeW = -transpose(rot) * view[3].xyz;
  gl_Position = worldViewProjection * vec4(position, 1.0);
}`;

export const ROCK_FRAGMENT = `
precision highp float;
varying vec3 vNormalW;
varying vec3 vPosW;
varying vec3 vColor;
varying vec3 vEyeW;

// position.xyz + cos(outer)/cos(inner) of the beam cone in .zw
uniform vec4 uLamp[8];
// aim direction.xyz + peak candela in .w
uniform vec4 uAim[8];
// tint rgb
uniform vec4 uTint[8];
uniform int uCount;

uniform float uWetness;
uniform float uTime;
uniform float uExposure;
uniform float uMode;      // 0 = lighting, 1 = risk

float hash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }

void main(void) {
  vec3 N = normalize(vNormalW);
  vec3 V = normalize(vEyeW - vPosW);
  // Two-sided shading must flip *per primitive*, not per fragment.
  // Flipping on the interpolated dot(N,V) makes neighbouring vertices disagree,
  // so the normal sweeps through zero mid-triangle and the surface breaks into
  // black/white shards. gl_FrontFacing is constant across a primitive.
  if (!gl_FrontFacing) N = -N;

  if (uMode > 0.5) {
    // Risk view: the categorical colour comes straight from the solver, with
    // just enough shading that the geometry still reads.
    float shade = 0.78 + 0.22 * max(0.0, dot(N, V));
    gl_FragColor = vec4(vColor * shade, 1.0);
    return;
  }

  vec3 albedo = vColor;
  float g1 = hash(floor(vPosW * 7.0));
  float g2 = hash(floor(vPosW * 23.0));
  albedo *= 0.88 + 0.14 * g1 + 0.05 * g2;

  // Wetness: cave floors and downward faces stay damp; the slider sets the
  // global film thickness the whole design is evaluated at.
  float wet = clamp((0.30 + 0.55 * max(0.0, -N.y) + 0.25 * g1) * uWetness, 0.0, 1.0);
  float shininess = mix(40.0, 320.0, wet);
  float fresnelPow = mix(3.0, 5.0, wet);

  // Accumulate radiometric quantities (lux-equivalent), then display-map once.
  vec3 direct = vec3(0.0);
  vec3 spec = vec3(0.0);
  float peakE = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= uCount) break;
    vec3 toL = uLamp[i].xyz - vPosW;
    float d2 = max(0.25, dot(toL, toL));      // 0.5 m near-field clamp
    vec3 L = toL * inversesqrt(dot(toL, toL));

    float cosAxis = dot(-L, uAim[i].xyz);
    float cone = smoothstep(uLamp[i].z, uLamp[i].w, cosAxis);
    if (cone <= 0.001) continue;

    float ndl = max(0.0, dot(N, L));
    if (ndl <= 0.0) continue;
    float E = uAim[i].w * cone * ndl / d2;
    direct += uTint[i].rgb * E;
    peakE = max(peakE, E);

    vec3 H = normalize(L + V);
    float ndh = max(0.0, dot(N, H));
    float ndv = max(0.0, dot(N, V));
    float fres = pow(1.0 - ndv, fresnelPow);
    // Weight by wetness: dry limestone is matte, and a uniform Fresnel rim on
    // every facet reads as chrome rather than damp rock.
    spec += uTint[i].rgb * (pow(ndh, shininess) * uAim[i].w * cone / d2 * fres * wet * 0.9);
  }

  // Drip glints: rare, tiny, only on the wettest patches.
  float sparkle = step(0.9993, hash(floor(vPosW * 30.0) + floor(uTime * 1.6)));
  spec += vec3(1.0, 0.96, 0.86) * sparkle * smoothstep(0.55, 0.95, wet) * 0.5;

  // Display mapping.
  //
  // A 4200 lm spot at 2 m genuinely delivers ~3000 lx, while the far wall sits
  // at 3 lx — a 1000:1 ratio that a linear tone curve turns into "everything
  // white, then everything black". Photographers expose caves with a log
  // curve, so do the same: log2 compression over a 14-stop range, with the
  // user exposure acting as an EV bias. Ratios stay truthful inside a frame;
  // only the absolute level is compressed.
  float E = dot(direct, vec3(0.30, 0.55, 0.15));
  float mapped = log2(1.0 + E * 0.5) / 14.0;
  mapped = clamp(pow(mapped, 1.15) * uExposure, 0.0, 1.0);
  // Track the colour of the light reaching this patch.
  vec3 tint = E > 1e-4 ? direct / E : vec3(1.0);
  vec3 ambient = vec3(0.035, 0.042, 0.052) * (0.55 + 0.45 * N.y);
  vec3 col = albedo * (tint * mapped + ambient);
  // Specular is display-referred too: compress it with its own soft knee so
  // a wet highlight reads as a glint, not a white polygon.
  float sMapped = 1.0 - exp(-dot(spec, vec3(0.3, 0.55, 0.15)) * 0.012);
  col += vec3(1.0, 0.97, 0.9) * sMapped * 0.45;
  col = pow(clamp(col, 0.0, 1.0), vec3(0.90));
  gl_FragColor = vec4(col, 1.0);
}`;
