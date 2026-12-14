'use server';

import z from 'zod';
import { regenerateCsrfToken, validateCsrfToken } from '@/_lib/csrf';
import { getUser } from '@/_lib/dal';
import { userRepository } from '@/_lib/userrepositorys';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getTransactionClient } from '@/_lib/db';

export async function deleteUserById(formData: FormData) {
    const sessionUser = await getUser();
    if (!sessionUser || sessionUser.role !== 'ADMIN') redirect('/logout');

    const csrfToken = formData.get('csrfToken') as string;

    if (!(await validateCsrfToken(csrfToken))) return;

    const parsedId = z.uuid().safeParse(formData.get('userId'));
    if (!parsedId.success) return;
    const userId = parsedId.data;

    if (userId === sessionUser.id) return; // auto-exclusão só pelo fluxo com senha (deleteUser)

    const client = await getTransactionClient();
    let deletedRole: 'ADMIN' | 'USER' | null = null;

    try {
        await client.query('BEGIN');

        const activeAdmins = await userRepository.lockActiveAdmins(client);
        const target = await userRepository.findActiveById(userId, client);

        if (!target || (target.role === 'ADMIN' && activeAdmins <= 1)) {
            await client.query('ROLLBACK');
            return;
        }

        await userRepository.softDeleteById(userId, client);
        await client.query('COMMIT');
        deletedRole = target.role;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('Error deleting user:', error);
        return;
    } finally {
        client.release();
    }

    // Pós-commit: falhas aqui não devem afetar a exclusão já concluída
    await regenerateCsrfToken();
    revalidatePath(deletedRole === 'ADMIN' ? '/dashboard/admins' : '/dashboard/admins/users');
}