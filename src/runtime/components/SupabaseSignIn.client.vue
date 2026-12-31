<script setup lang="ts">
import { ref } from 'vue';
import { useRuntimeConfig } from '#imports';
import { changeSession } from './session';

const emit = defineEmits<{ signedIn: []; pending: [value: boolean] }>();
const inviteOnly = useRuntimeConfig().public.registrationMode === 'invite_only';
const invite = ref('');
const email = ref('');
const password = ref('');
const pending = ref(false);
const error = ref('');

async function submit() {
    if (pending.value) return;
    pending.value = true;
    emit('pending', true);
    error.value = '';
    try {
        const status = await changeSession('sign-in', {
            email: email.value.trim(), password: password.value,
            ...(invite.value.trim() ? { inviteToken: invite.value.trim() } : {}),
        });
        if (status === 200) {
            password.value = '';
            invite.value = '';
            emit('signedIn');
            return;
        }
        if (status === 429) error.value = 'Too many attempts. Try again in a minute.';
        else if (status === 400 || status === 403) error.value = 'Check your email, password and account access.';
        else error.value = 'Sign-in is unavailable. Try again shortly.';
    } catch {
        error.value = 'Couldn’t reach the server. Check your connection and try again.';
    } finally {
        pending.value = false;
        emit('pending', false);
    }
}
</script>

<template>
    <form class="space-y-4" @submit.prevent="submit">
        <UFormField label="Email address" name="email">
            <UInput v-model="email" name="email" class="w-full" size="xl" type="email"
                autocomplete="username" required :maxlength="320" :disabled="pending" />
        </UFormField>
        <UFormField label="Password" name="password">
            <UInput v-model="password" name="password" class="w-full" size="xl" type="password"
                autocomplete="current-password" required :maxlength="512" :disabled="pending" />
        </UFormField>
        <details v-if="inviteOnly" class="text-sm">
            <summary class="cursor-pointer">Have an invitation code?</summary>
            <UFormField class="mt-2" name="invite" label="Invitation code">
                <UInput v-model="invite" name="invite" class="w-full" autocomplete="off" :disabled="pending" />
            </UFormField>
        </details>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <UButton type="submit" size="xl" block :loading="pending">Sign in</UButton>
    </form>
</template>
