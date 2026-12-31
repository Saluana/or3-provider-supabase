<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRuntimeConfig } from '#imports';
import { accountRequest, authLink, type Action } from './session';

const props = defineProps<{ accountEmail?: string; accessReason?: string }>();
const emit = defineEmits<{ signedIn: []; pending: [value: boolean]; changed: []; cancel: [] }>();
const labels = {
    'sign-in': 'Sign in', 'sign-up': 'Create account', verify: 'Verify email',
    'forgot-password': 'Send reset code', 'reset-password': 'Reset password', 'change-password': 'Change password',
};
const page = ref<keyof typeof labels>(props.accountEmail ? 'change-password' : 'sign-in');
const mode = ref(useRuntimeConfig().public.registrationMode);
const providers = ref<string[]>([]);
const invite = ref('');
const email = ref(props.accountEmail ?? '');
const password = ref('');
const newPassword = ref('');
const code = ref('');
const pending = ref(false);
const error = ref('');
const notice = ref('');
const enteringCode = computed(() => page.value === 'verify' || page.value === 'reset-password');
const signingIn = computed(() => page.value === 'sign-in' || page.value === 'sign-up');
const changing = computed(() => page.value === 'change-password');

onMounted(async () => {
    if (changing.value) return;
    const link = authLink();
    invite.value = link.invite;
    if (link.result === 'failed') error.value = 'Sign-in was interrupted or access was denied. Try again.';
    else if (props.accessReason === 'forbidden') error.value = 'Workspace access unavailable. Try a different account.';
    try {
        const response = await fetch('/api/supabase/options', { cache: 'no-store', redirect: 'error' });
        if (!response.ok) return;
        const options = await response.json();
        mode.value = options.mode;
        providers.value = ['google', 'github'].filter(id => options.providers.includes(id));
    } catch { /* Password sign-in remains available. */ }
});

function show(next: keyof typeof labels, message = '') {
    page.value = next;
    error.value = password.value = newPassword.value = code.value = '';
    notice.value = message;
}

async function submit(provider?: string) {
    if (pending.value) return;
    pending.value = true;
    emit('pending', true);
    error.value = '';
    try {
        const action: Action = provider ? 'oauth' : page.value;
        const input: Record<string, string> = {};
        if (provider) input.provider = provider;
        else {
            input.email = email.value.trim();
            if (signingIn.value || changing.value) input.password = password.value;
            if (enteringCode.value) input.code = code.value.trim();
            if (changing.value || action === 'reset-password') input.newPassword = newPassword.value;
        }
        if (invite.value.trim()) input.inviteToken = invite.value.trim();
        const result = await accountRequest(action, input);
        if (result.status === 429) error.value = 'Too many attempts. Try again in a minute.';
        else if (result.status === 400 || result.status === 403) {
            if (enteringCode.value) error.value = 'Check the code and account details, or request a new code.';
            else if (changing.value) error.value = 'Check your current password and choose a different new password.';
            else error.value = 'Check your email, password and account access.';
        } else if (result.status !== 200) error.value = 'Account service unavailable. Try again shortly.';
        else if (result.url && action === 'oauth') window.location.assign(result.url);
        else if (action === 'forgot-password') show('reset-password', 'If your account exists, check your email for a reset code.');
        else if (action === 'reset-password') show('sign-in', 'Password reset. Sign in with your new password.');
        else if (action === 'change-password') emit('changed');
        else if (action === 'sign-up' && !result.authenticated) show('verify', 'Enter the verification code sent to your email.');
        else if (action === 'sign-in' || result.authenticated) {
            password.value = invite.value = code.value = '';
            emit('signedIn');
        } else error.value = 'Couldn’t complete sign-in. Try again.';
    } catch {
        error.value = 'Couldn’t reach the server. Check your connection and try again.';
    } finally {
        pending.value = false;
        emit('pending', false);
    }
}
</script>

<template>
    <form class="lock-page-auth supabase-auth" @submit.prevent="submit()">
        <p v-if="notice" role="status" class="text-sm text-muted">{{ notice }}</p>
        <UFormField v-if="!changing" label="Email address" name="email">
            <UInput v-model="email" name="email" class="w-full" size="xl" type="email"
                icon="i-lucide-mail" placeholder="you@example.com" autocomplete="username"
                required :maxlength="320" :disabled="pending" />
        </UFormField>
        <input v-else type="hidden" autocomplete="username" :value="email" />
        <UFormField v-if="enteringCode" label="Email code" name="code">
            <UInput v-model="code" name="code" class="w-full" size="xl" inputmode="numeric" required
                icon="i-lucide-mail-check" autocomplete="one-time-code" pattern="[0-9]{6,10}" :maxlength="10" :disabled="pending" />
        </UFormField>
        <UFormField v-if="signingIn || changing" :label="changing ? 'Current password' : 'Password'" name="password">
            <UInput v-model="password" name="password" class="w-full" size="xl" type="password"
                icon="i-lucide-lock-keyhole" :placeholder="page === 'sign-up' ? 'At least 8 characters' : '••••••••'"
                :autocomplete="page === 'sign-up' ? 'new-password' : 'current-password'" required
                :minlength="page === 'sign-up' ? 8 : 1" :maxlength="512" :disabled="pending" />
        </UFormField>
        <UFormField v-if="page === 'reset-password' || changing" label="New password" name="newPassword">
            <UInput v-model="newPassword" name="newPassword" class="w-full" size="xl" type="password"
                icon="i-lucide-key-round" placeholder="At least 8 characters" autocomplete="new-password"
                required :minlength="8" :maxlength="512" :disabled="pending" />
        </UFormField>
        <details v-if="!changing && (mode === 'invite_only' || invite)" class="text-sm" :open="page === 'sign-up'">
            <summary class="cursor-pointer">Have an invitation code?</summary>
            <UFormField class="mt-2" name="invite" label="Invitation code">
                <UInput v-model="invite" name="invite" class="w-full" autocomplete="off" :disabled="pending" :maxlength="4096" />
            </UFormField>
        </details>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <UButton type="submit" size="xl" block color="neutral" class="lock-page-continue"
            trailing-icon="i-lucide-arrow-right" :loading="pending">{{ labels[page] }}</UButton>
        <div class="links">
            <button v-if="changing" type="button" :disabled="pending" @click="emit('cancel')">Cancel</button>
            <template v-else-if="page === 'sign-in'">
                <button v-if="mode !== 'disabled'" type="button" :disabled="pending" @click="show('sign-up')">Create account</button>
                <button type="button" :disabled="pending" @click="show('forgot-password')">Forgot password?</button>
            </template>
            <template v-else>
                <button type="button" :disabled="pending" @click="show('sign-in')">Back to sign in</button>
                <button v-if="page === 'sign-up'" type="button" :disabled="pending" @click="show('verify')">Enter email code</button>
                <button v-if="page === 'forgot-password'" type="button" :disabled="pending" @click="show('reset-password')">Enter reset code</button>
            </template>
        </div>
        <template v-if="signingIn">
            <UButton v-for="provider in providers" :key="provider" type="button" size="xl"
                :icon="provider === 'google' ? 'simple-icons:google' : 'simple-icons:github'"
                class="oauth-button" block color="neutral" variant="outline" :disabled="pending" @click="submit(provider)">
                Continue with {{ provider === 'google' ? 'Google' : 'GitHub' }}
            </UButton>
        </template>
    </form>
</template>

<style scoped>
.lock-page-auth {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.875rem;
    color: var(--lock-ink, var(--md-on-surface));
}
.lock-page-auth :deep(input) {
    min-height: 3rem;
    border-radius: var(--md-border-radius);
    font-size: 1rem;
    background: var(--md-surface);
}
.lock-page-auth :deep(label) { padding-inline: 0; font-size: 0.875rem; }
.lock-page-auth .lock-page-continue {
    min-height: 3.25rem;
    border-radius: var(--md-border-radius);
    background: var(--md-on-surface);
    color: var(--md-surface);
    font-size: 1rem;
}
.lock-page-auth .lock-page-continue:hover { background: color-mix(in srgb, var(--md-on-surface) 90%, var(--md-surface)); }
.oauth-button { min-height: 44px; border-radius: var(--md-border-radius); }
.links { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.5rem; margin-block: -0.5rem; }
.links button {
    min-height: 44px;
    font-size: 0.875rem;
    text-decoration: underline;
    text-underline-offset: 4px;
    cursor: pointer;
}
.links button:focus-visible { outline: 2px solid var(--md-primary); outline-offset: 2px; }
@media (width < 80rem) {
    :global(.lock-shell:has(.supabase-auth)) { height: auto; min-height: 100svh; }
    .lock-page-auth { gap: 0.625rem; }
    .lock-page-auth :deep(input), .lock-page-auth .lock-page-continue { border-radius: 0.875rem; }
}
</style>
