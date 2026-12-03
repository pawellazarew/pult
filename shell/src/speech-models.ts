export const speechModels = {
  tiny: { bytes: 77_691_713, sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21' },
  base: { bytes: 147_951_465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe' },
  small: { bytes: 487_601_967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b' },
} as const

export type SpeechModel = keyof typeof speechModels
export const defaultSpeechModel: SpeechModel = 'base'

export function isSpeechModel(value: unknown): value is SpeechModel {
  return typeof value === 'string' && Object.hasOwn(speechModels, value)
}
