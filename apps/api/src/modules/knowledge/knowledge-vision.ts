import {
  createOpenAIVisionCaptioner,
  type AgentEmbedding,
  type AgentImageCaptioner,
} from "@arch-flow/agent";
import type { ImageCaption } from "@arch-flow/shared";
import sharp from "sharp";
import { loadEnv } from "../../config/env.js";

const IMAGE_PIXEL_LIMIT = 40_000_000;
const VISION_IMAGE_MAX_DIMENSION = 2048;
const VISION_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_INVALID = "图片内容损坏或与扩展名不一致，请重新上传。";

export const KNOWLEDGE_VISION = Symbol("KNOWLEDGE_VISION");

export class KnowledgeImageError extends Error {}

export const createConfiguredVisionCaptioner = (): AgentImageCaptioner | null => {
  const env = loadEnv();
  if (!env.OPENAI_VISION_MODEL) return null;
  const baseURL = env.OPENAI_VISION_BASE_URL ?? env.OPENAI_BASE_URL;
  const sameEndpoint = !env.OPENAI_VISION_BASE_URL || env.OPENAI_VISION_BASE_URL === env.OPENAI_BASE_URL;
  const apiKey = env.OPENAI_VISION_API_KEY ?? (sameEndpoint ? env.OPENAI_API_KEY : undefined);
  if (!apiKey) return null;
  return createOpenAIVisionCaptioner({
    apiKey,
    baseURL,
    model: env.OPENAI_VISION_MODEL,
    timeoutMs: env.OPENAI_VISION_TIMEOUT_MS,
  });
};

export const validateKnowledgeImage = async (bytes: Buffer, mimeType: string) => {
  try {
    const { format, width, height } = await sharp(bytes, {
      limitInputPixels: IMAGE_PIXEL_LIMIT,
    }).metadata();
    if (!format || !width || !height || mimeType !== `image/${format}`) {
      throw new KnowledgeImageError(IMAGE_INVALID);
    }
    return { format, width, height };
  } catch (error) {
    if (error instanceof KnowledgeImageError) throw error;
    throw new KnowledgeImageError(IMAGE_INVALID, { cause: error });
  }
};

export const prepareKnowledgeImage = async (bytes: Buffer, mimeType: string) => {
  try {
    await validateKnowledgeImage(bytes, mimeType);
    const normalized = await sharp(bytes, { limitInputPixels: IMAGE_PIXEL_LIMIT })
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({
        width: VISION_IMAGE_MAX_DIMENSION,
        height: VISION_IMAGE_MAX_DIMENSION,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer();
    if (normalized.byteLength > VISION_IMAGE_MAX_BYTES) {
      throw new KnowledgeImageError("图片压缩后仍然过大，请降低图片分辨率后重试。");
    }
    return { dataUrl: `data:image/jpeg;base64,${normalized.toString("base64")}` };
  } catch (error) {
    if (error instanceof KnowledgeImageError) throw error;
    throw new KnowledgeImageError(IMAGE_INVALID, { cause: error });
  }
};

export const serializeImageCaption = (caption: ImageCaption) => [
  caption.summary,
  caption.visibleText.length ? `可见文字：${caption.visibleText.join("；")}` : "",
  caption.observations.length ? `可见细节：${caption.observations.join("；")}` : "",
  caption.uncertainties.length ? `不确定内容：${caption.uncertainties.join("；")}` : "",
].filter(Boolean).join("\n");

export const captionKnowledgeImage = async ({
  bytes,
  mimeType,
  fileName,
  captioner,
  embed,
  signal,
}: {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  captioner: AgentImageCaptioner;
  embed: AgentEmbedding;
  signal?: AbortSignal;
}) => {
  const prepared = await prepareKnowledgeImage(bytes, mimeType);
  signal?.throwIfAborted();
  const caption = await captioner({ ...prepared, fileName }, signal);
  signal?.throwIfAborted();
  const content = serializeImageCaption(caption);
  const [vector] = await embed([content], signal);
  signal?.throwIfAborted();
  if (!vector) throw new KnowledgeImageError("向量模型返回的数据不完整。");
  return { content, vector, caption };
};
