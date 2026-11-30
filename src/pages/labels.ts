import type { FeatureKind } from '../core/types.ts';

export const FEATURE_LABELS: Record<FeatureKind | string, string> = {
  floor: '洞底',
  wall: '洞壁',
  ceiling: '洞顶',
  stalactite: '钟乳石',
  stalagmite: '石笋',
  column: '石柱',
  curtain: '石幔',
  flowstone: '流石',
  pool: '水潭',
  boulder: '崩落岩块',
  walkway: '游步道',
};

export const MOUNT_LABELS: Record<string, string> = {
  clip: '贴壁式',
  hide: '藏石式',
  recessed: '嵌入岩体',
  ground: '地面埋灯',
};

export const FAULT_LABELS: Record<string, string> = {
  none: '正常',
  dead: '坏灯',
  dirty: '脏污',
  algae: '长藻',
  aim: '偏位',
  cable: '线缆故障',
};

export const BAND_LABELS = ['安全', '关注', '预警', '超标'];
