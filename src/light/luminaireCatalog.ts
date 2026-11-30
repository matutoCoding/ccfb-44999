// 内置灯具型号库：暖白洗墙灯、埋地灯、窄角投光灯等，替代被游客吐槽的彩色灯泡
import type { LuminaireModel } from "../core/types";
import { uid } from "../core/vecmath";
import { presetSpectrum } from "../light/spectrum";

export function builtinLuminaires(): LuminaireModel[] {
  const mk = (partial: Omit<LuminaireModel, "id" | "spectrum"> & { spectrumKind: Parameters<typeof presetSpectrum>[0] }): LuminaireModel => {
    const { spectrumKind, ...rest } = partial;
    return { ...rest, id: uid("lum"), spectrum: presetSpectrum(spectrumKind) };
  };
  return [
    mk({
      name: "暖白洗墙灯 WW-24",
      manufacturer: "KarstOptic",
      powerW: 24,
      lumens: 2100,
      colorTemp: 3000,
      beamAngle: 36,
      cutoffAngle: 56,
      cri: 92,
      ipRating: "IP68",
      spectrumKind: "warm-led",
      note: "洞壁大面积洗亮，显色高，不偏色",
    }),
    mk({
      name: "中性白窄角投光灯 NN-18",
      manufacturer: "KarstOptic",
      powerW: 18,
      lumens: 1600,
      colorTemp: 4000,
      beamAngle: 15,
      cutoffAngle: 32,
      cri: 90,
      ipRating: "IP67",
      spectrumKind: "neutral-led",
      note: "钟乳石/石幔重点照明，光束收得住",
    }),
    mk({
      name: "埋地可调角地灯 GD-12",
      manufacturer: "CaveGrow",
      powerW: 12,
      lumens: 950,
      colorTemp: 3500,
      beamAngle: 24,
      cutoffAngle: 44,
      cri: 88,
      ipRating: "IP68",
      spectrumKind: "warm-led",
      note: "地面预埋，向上打石笋，带防眩格栅",
    }),
    mk({
      name: "线性暗藏灯带 LS-9",
      manufacturer: "CaveGrow",
      powerW: 9,
      lumens: 700,
      colorTemp: 2700,
      beamAngle: 90,
      cutoffAngle: 120,
      cri: 90,
      ipRating: "IP67",
      spectrumKind: "halogen",
      note: "藏于岩石背后勾勒轮廓，间接照明",
    }),
    mk({
      name: "冷白大厅泛光灯 CF-60",
      manufacturer: "KarstOptic",
      powerW: 60,
      lumens: 6200,
      colorTemp: 5000,
      beamAngle: 60,
      cutoffAngle: 90,
      cri: 85,
      ipRating: "IP66",
      spectrumKind: "cool-led",
      note: "大厅基础照明，仅用于高穹顶区域",
    }),
    mk({
      name: "旧款 RGB 紫彩灯（待淘汰）",
      manufacturer: "Legacy",
      powerW: 30,
      lumens: 1400,
      colorTemp: 6500,
      beamAngle: 45,
      cutoffAngle: 70,
      cri: 60,
      ipRating: "IP65",
      spectrumKind: "rgb-purple",
      note: "蓝紫峰值贴近叶绿素吸收带，长藻风险高，仅作对照",
    }),
  ];
}
