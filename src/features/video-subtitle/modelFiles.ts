/**
 * @file src/features/video-subtitle/modelFiles.ts
 * 文件职责：固定 FluentRead 浏览器内 Whisper 使用的模型仓库版本与精度文件清单。
 * 主要内容：给缓存完整性检查、设置页迁移和 Whisper Worker 下载提供同一组 Tiny/Base/Small 的 q8、fp16 及遗留 q4/混合精度文件名。
 * 模块边界：只声明模型文件身份，不读取存储、不访问网络，也不初始化识别运行时。
 */
import type {VideoLocalTranscriptionModel} from './transcription';

export const VIDEO_AI_MODEL_REVISION = 'master';

// Tiny/Base 的 q4、q8、fp16 与 Small 的 q8、fp16、FP32+q4 pipeline 均需要这五个配置文件与两个精度对应的 ONNX 权重。
export const VIDEO_AI_Q4_MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_q4.onnx',
  'onnx/decoder_model_merged_q4.onnx',
] as const;
export const VIDEO_AI_Q8_MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx',
] as const;
export const VIDEO_AI_FP16_MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_fp16.onnx',
  'onnx/decoder_model_merged_fp16.onnx',
] as const;
/** WebGPU + shader-f16 下 Tiny/Base 使用 FP32 编码器 + FP16 解码器，避开 Metal 上 encoder_fp16 乱码。 */
export const VIDEO_AI_FP32_FP16_MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model.onnx',
  'onnx/decoder_model_merged_fp16.onnx',
] as const;
/** WebGPU 下 Small 统一使用的 FP32 编码器 + q4 解码器清单（亦保留给历史缓存识别）。 */
export const VIDEO_AI_SMALL_MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model.onnx',
  'onnx/decoder_model_merged_q4.onnx',
] as const;

export const VIDEO_AI_SENSEVOICE_MODEL_REVISION = 'main';
export const VIDEO_AI_SENSEVOICE_MODEL_FILES = [
  'model.int8.onnx',
  'tokens.txt',
] as const;

export type VideoAiModelFile = typeof VIDEO_AI_Q4_MODEL_FILES[number]
  | typeof VIDEO_AI_Q8_MODEL_FILES[number]
  | typeof VIDEO_AI_FP16_MODEL_FILES[number]
  | typeof VIDEO_AI_FP32_FP16_MODEL_FILES[number]
  | typeof VIDEO_AI_SMALL_MODEL_FILES[number]
  | typeof VIDEO_AI_SENSEVOICE_MODEL_FILES[number];

export function getVideoAiModelFileSets(model: VideoLocalTranscriptionModel): readonly (readonly VideoAiModelFile[])[] {
  if (model === 'sensevoice-small') return [VIDEO_AI_SENSEVOICE_MODEL_FILES];
  if (model === 'small') return [VIDEO_AI_Q8_MODEL_FILES, VIDEO_AI_FP16_MODEL_FILES, VIDEO_AI_SMALL_MODEL_FILES];
  return [VIDEO_AI_Q8_MODEL_FILES, VIDEO_AI_FP32_FP16_MODEL_FILES, VIDEO_AI_FP16_MODEL_FILES, VIDEO_AI_Q4_MODEL_FILES];
}
