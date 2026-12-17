'use server';

import { put } from '@vercel/blob';
import { createAdminSchema, FormStateCreateAdmin } from '@/_lib/definitions';
import { createSession } from '@/_lib/session';
import crypto from 'crypto';
import * as bcrypt from 'bcrypt-ts';
import z from 'zod';
import { userRepository } from '@/_lib/userrepositorys';
import { regenerateCsrfToken, validateCsrfToken } from '@/_lib/csrf';
import { UserRole } from '@/_types';
import { redirect } from 'next/navigation';
import { getTransactionClient } from '@/_lib/db';
import { verificationTokenRepository } from '@/_lib/verificationtokenrepositorys';
import { hashToken } from '@/_lib/tokenutils';
import { sendCreatedEmailAccountVerification } from '@/_lib/mail';
import { AVATAR_CONTENT_TYPE, AVATAR_EXTENSION, processAvatar } from '@/_lib/avatar';
import { getClientIp } from '@/_lib/clientip';
import { checkRegisterRateLimit } from '@/_lib/ratelimit';

export async function createAdmin(_: FormStateCreateAdmin, formData: FormData): Promise<FormStateCreateAdmin> {
    const csrfToken = formData.get('csrfToken') as string;
    const isValidCsrf = await validateCsrfToken(csrfToken);

    if (!isValidCsrf) return { warning: 'Invalid security token. Please refresh the page and try again.' };

    const validatedFields = createAdminSchema.safeParse({
        name: formData.get('name') as string,
        email: formData.get('email') as string,
        password: formData.get('password') as string,
        password_confirmation: formData.get('password_confirmation') as string,
    });

    const file = formData.get('file') as File | null;

    if (!validatedFields.success) return { errors: z.flattenError(validatedFields.error).fieldErrors };

    const { name, email, password } = validatedFields.data;

    const ip = await getClientIp();
    const rateLimit = await checkRegisterRateLimit(ip);

    if (!rateLimit.allowed) {
        const mins = Math.ceil(rateLimit.retryAfterSeconds / 60);
        return { warning: `Too many registration attempts. Please try again in ${mins} minute${mins !== 1 ? 's' : ''}.` };
    }

    let avatarBuffer: Buffer | null = null;

    if (file && file.size > 0) {
        const avatar = await processAvatar(file);
        if (!avatar.ok) return { errors: { avatar: [avatar.error] } };
        avatarBuffer = avatar.buffer;
    }

    const client = await getTransactionClient();
    let user: { id: string; role: UserRole };

    try {
        await client.query('BEGIN');

        const existingUser = await userRepository.findByEmail(email, client);
        if (existingUser) {
            await client.query('ROLLBACK');
            return { warning: 'Data already registered.' };
        }

        const adminExists = await userRepository.adminExists(client);
        const role: UserRole = adminExists ? 'USER' : 'ADMIN';

        const hashedPassword = await bcrypt.hash(password, 12);

        user = await userRepository.create({
            name, email, password: hashedPassword, role
        }, client);

        await verificationTokenRepository.deleteByIdentifier(email, client);

        const rawToken = crypto.randomBytes(32).toString('hex');
        const expires_at = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

        await verificationTokenRepository.create({
            identifier: email, token: hashToken(rawToken), expires_at
        }, client);

        const encodedEmail = encodeURIComponent(email);
        const verifyLink = `${process.env.NEXT_URL}/verify-email?token=${rawToken}&email=${encodedEmail}`;
        const verifySessionLink = `${process.env.NEXT_URL}/dashboard/settings/verify-email?token=${rawToken}&email=${encodedEmail}`;

        const emailResult = await sendCreatedEmailAccountVerification(email, verifyLink, verifySessionLink);

        if (!emailResult.ok) {
            console.error('Failed to send verification email:', emailResult.error);
            throw new Error('EMAIL_SEND_FAILED');
        }

        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');

        if (error instanceof Error && error.message === 'EMAIL_SEND_FAILED') return { warning: 'We could not send the verification email. Please try again later.' };

        console.error(error);

        return { warning: 'Something went wrong. Please try again later.' };
    } finally {
        client.release();
    }

    if (avatarBuffer) {
        try {
            const blob = await put(`avatars/${user.id}-${crypto.randomUUID()}.${AVATAR_EXTENSION}`, avatarBuffer, {
                access: 'public',
                contentType: AVATAR_CONTENT_TYPE,
            });

            await userRepository.updateAvatar(user.id, blob.url);
        } catch (avatarError) {
            console.error('Failed to upload avatar after user creation:', avatarError);
        }
    }

    await createSession(user.id, user.role);

    await regenerateCsrfToken();
    redirect('/dashboard');
}