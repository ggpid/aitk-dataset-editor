/** Photoshop-style blend modes for laying B over A. The names are shared by CSS
 * ``mix-blend-mode``, canvas ``globalCompositeOperation`` and the backend's bake. */
export type Blend =
  | 'normal'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'color-dodge'
  | 'color-burn'
  | 'hard-light'
  | 'soft-light'
  | 'difference'
  | 'exclusion'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity'

export const BLENDS: [Blend, string][] = [
  ['normal', '표준'],
  ['multiply', '곱하기'],
  ['screen', '스크린'],
  ['overlay', '오버레이'],
  ['darken', '어둡게 하기'],
  ['lighten', '밝게 하기'],
  ['color-dodge', '색상 닷지'],
  ['color-burn', '색상 번'],
  ['hard-light', '하드 라이트'],
  ['soft-light', '소프트 라이트'],
  ['difference', '차이'],
  ['exclusion', '제외'],
  ['hue', '색조'],
  ['saturation', '채도'],
  ['color', '색상'],
  ['luminosity', '광도'],
]

export const blendLabel = (b: Blend) => BLENDS.find(([k]) => k === b)?.[1] ?? b
