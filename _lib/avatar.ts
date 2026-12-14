import 'server-only';
import sharp from 'sharp';
import { MAX_DIMENSION, MAX_FILE_SIZE, MIME_TO_EXT } from '@/_types';

export const AVATAR_EXTENSION = 'webp';
export const AVATAR_CONTENT_TYPE = 'image/webp';

// Proteção contra "decompression bomb": arquivo pequeno com pixels demais.
const MAX_INPUT_PIXELS = 4096 * 4096;
const ALLOWED_FORMATS = ['jpeg', 'png', 'webp'];

export type AvatarResult =
    | { ok: true; buffer: Buffer }
    | { ok: false; error: string };

// Valida e reprocessa o avatar:
// - o tipo é conferido pelo CONTEÚDO real (sharp), não só pelo file.type do cliente;
// - reduz para no máximo 512x512 e converte para WebP;
// - o re-encode remove EXIF (incluindo GPS) e qualquer payload embutido.
export async function processAvatar(file: File): Promise<AvatarResult> {
    // Object.hasOwn evita que "constructor"/"toString" passem pela whitelist
    if (!Object.hasOwn(MIME_TO_EXT, file.type)) {
        return { ok: false, error: 'Only JPEG, PNG, or WebP formats are allowed.' };
    }
    if (file.size > MAX_FILE_SIZE) {
        return { ok: false, error: 'The image cannot exceed 512 KB.' };
    }

    try {
        const input = Buffer.from(await file.arrayBuffer());

        const metadata = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
        if (!metadata.format || !ALLOWED_FORMATS.includes(metadata.format)) {
            return { ok: false, error: 'Only JPEG, PNG, or WebP formats are allowed.' };
        }

        const buffer = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
            .rotate()
            .resize(MAX_DIMENSION, MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 85 })
            .toBuffer();

        return { ok: true, buffer };
    } catch {
        return { ok: false, error: 'Unable to read the image file.' };
    }
}