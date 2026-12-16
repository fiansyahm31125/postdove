import type { TestEvidenceImage } from '../types/api';
import { uid } from './httpUtils';

const MAX_DIMENSION = 1280;
const DIRECT_PASSTHROUGH_BYTES = 150 * 1024;
const MAX_STORED_DATA_URL_CHARS = 900 * 1024;
const MAX_VIDEO_BYTES = 15 * 1024 * 1024;

export function isVideoEvidence(item: Pick<TestEvidenceImage, 'dataUrl' | 'mediaType' | 'name'> | null | undefined): boolean {
  if (!item) return false;
  return item.mediaType === 'video' || item.dataUrl.startsWith('data:video/') || videoMimeFromFileName(item.name) !== null;
}

export function videoMimeFromFileName(fileName?: string): string | null {
  const lower = (fileName ?? '').toLowerCase();
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.ogg') || lower.endsWith('.ogv')) return 'video/ogg';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  return null;
}

export function isVideoAttachment(att: { dataUrl?: string; driveFileId?: string; mimeType?: string; name?: string } | null | undefined): boolean {
  if (!att || (!att.dataUrl && !att.driveFileId)) return false;
  if (att.mimeType?.startsWith('video/') || att.dataUrl?.startsWith('data:video/')) return true;
  return videoMimeFromFileName(att.name) !== null;
}

export function playableVideoDataUrl(dataUrl: string, fileName?: string, mimeType?: string): string {
  if (dataUrl.startsWith('data:video/')) return dataUrl;
  const targetMime =
    (mimeType?.startsWith('video/') ? mimeType : null) ??
    videoMimeFromFileName(fileName) ??
    'video/webm';
  if (dataUrl.startsWith('data:application/octet-stream;')) {
    return `data:${targetMime};${dataUrl.slice('data:application/octet-stream;'.length)}`;
  }
  return dataUrl;
}

function isVideoFile(file: Blob, fileName?: string): boolean {
  if (file.type.startsWith('video/')) return true;
  return videoMimeFromFileName(fileName) !== null;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(blob);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Invalid image format.'));
    img.src = src;
  });
}

/**
 * Resize and compress an uploaded or pasted screenshot so it stays crisp and
 * lightweight inside Google Drive's 24 MiB workspace file.
 */
export async function compressEvidenceImage(
  file: Blob,
  fileName?: string,
  stage: TestEvidenceImage['stage'] = 'result',
): Promise<TestEvidenceImage> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Only image files (PNG, JPG, WebP, GIF) are supported.');
  }

  const rawDataUrl = await readAsDataUrl(file);
  const name = fileName?.trim() || `screenshot-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`;

  if (file.size <= DIRECT_PASSTHROUGH_BYTES && rawDataUrl.length <= MAX_STORED_DATA_URL_CHARS) {
    return {
      id: uid('img'),
      name,
      dataUrl: rawDataUrl,
      addedAt: new Date().toISOString(),
      stage,
      mediaType: 'image',
    };
  }

  let finalDataUrl = rawDataUrl;
  if (typeof document !== 'undefined') {
    try {
      const img = await loadImage(rawDataUrl);
      const scale = Math.min(1, MAX_DIMENSION / Math.max(img.width || 1, img.height || 1));
      const width = Math.max(1, Math.round((img.width || 1) * scale));
      const height = Math.max(1, Math.round((img.height || 1) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, width, height);
        const webp = canvas.toDataURL('image/webp', 0.8);
        const candidate = webp.startsWith('data:image/webp')
          ? webp
          : canvas.toDataURL('image/jpeg', 0.8);
        if (candidate.length < finalDataUrl.length) {
          finalDataUrl = candidate;
        }
      }
    } catch {
      // Fallback to rawDataUrl if canvas decoding fails.
    }
  }

  if (finalDataUrl.length > MAX_STORED_DATA_URL_CHARS) {
    throw new Error('Image is still too large after compression. Please use a smaller screenshot.');
  }

  return {
    id: uid('img'),
    name,
    dataUrl: finalDataUrl,
    addedAt: new Date().toISOString(),
    stage,
    mediaType: 'image',
  };
}

/**
 * Prepare either a compressed screenshot image or a recorded video (WebM/MP4/OGG up to 15 MiB)
 * for Before / After verification slots.
 */
export async function prepareEvidenceMedia(
  file: Blob,
  fileName?: string,
  stage: TestEvidenceImage['stage'] = 'after',
): Promise<TestEvidenceImage> {
  if (isVideoFile(file, fileName)) {
    if (file.size > MAX_VIDEO_BYTES) {
      throw new Error('Video recording exceeds the 15 MiB limit.');
    }
    const rawDataUrl = await readAsDataUrl(file);
    const name = fileName?.trim() || `recording-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.webm`;
    return {
      id: uid('vid'),
      name,
      dataUrl: rawDataUrl,
      addedAt: new Date().toISOString(),
      stage,
      mediaType: 'video',
    };
  }
  return compressEvidenceImage(file, fileName, stage);
}

export function extractClipboardImages(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer?.items) return [];
  const files: File[] = [];
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files;
}
