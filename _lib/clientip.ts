import 'server-only';
import { headers } from 'next/headers';

export async function getClientIp(): Promise<string> {
    const h = await headers();

    // Na Vercel este header é definido pela plataforma e não pode ser falsificado pelo cliente
    const vercel = h.get('x-vercel-forwarded-for');
    if (vercel) return vercel.split(',')[0].trim();

    const forwarded = h.get('x-forwarded-for');
    if (forwarded) return forwarded.split(',')[0].trim();

    return h.get('x-real-ip') ?? 'unknown';
}