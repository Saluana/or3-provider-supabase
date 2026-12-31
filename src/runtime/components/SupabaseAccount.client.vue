<script setup lang="ts">
import { computed, inject, ref, unref, watch, type MaybeRef } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import SupabaseSignIn from './SupabaseSignIn.client.vue';
import { changeSession } from './session';

const props = defineProps<{ modalOnly?: boolean; open?: boolean; layout?: 'rail' | 'more-sheet' }>();
const emit = defineEmits<{ close: []; 'after:leave': [] }>();
const { data } = useSessionContext();
const session = computed(() => data.value?.session);
const signedIn = computed(() => session.value?.authenticated === true && session.value.provider === 'supabase');
const open = ref(props.modalOnly === true && props.open === true);
const layoutContext = inject<MaybeRef<string> | undefined>('or3:auth-ui-layout', undefined);
const more = computed(() => (props.layout || unref(layoutContext)) === 'more-sheet');
const changing = ref(false);
const changed = ref(false);
const pending = ref(false);
const error = ref('');
watch(() => props.open, value => { if (props.modalOnly) open.value = value === true; });
watch(() => session.value?.user?.id, () => {
    changing.value = changed.value = pending.value = false;
});
watch(open, value => {
    changing.value = changed.value = false;
    error.value = '';
    if (!value && props.modalOnly) emit('close');
});

async function signOut() {
    if (pending.value) return;
    pending.value = true;
    try {
        if (await changeSession('sign-out') !== 200) throw new Error();
        open.value = false;
    } catch {
        error.value = 'Couldn’t sign out. Check your connection and try again.';
    } finally {
        pending.value = false;
    }
}
</script>

<template>
    <button v-if="!modalOnly && more" type="button" class="more-row"
        :aria-label="signedIn ? 'Account' : 'Sign in'" @click="open = true">
        <span class="more-row-icon more-row-icon--admin"><UIcon name="i-lucide-user" /></span>
        <span class="more-row-copy">
            <span class="more-row-label">{{ signedIn ? 'Account' : 'Sign in' }}</span>
            <span v-if="signedIn" class="more-row-desc">{{ session?.user?.email }}</span>
        </span>
        <UIcon name="i-lucide-chevron-right" class="more-row-chevron" />
    </button>
    <UButton v-else-if="!modalOnly" type="button" color="neutral" variant="ghost" square
        :icon="signedIn ? 'i-lucide-user' : 'i-lucide-log-in'"
        :aria-label="signedIn ? 'Account' : 'Sign in'" @click="open = true" />
    <UModal v-model:open="open" :title="changing ? 'Change password' : signedIn ? 'Account' : 'Sign in'"
        :dismissible="!pending" :close="!pending" @after:leave="emit('after:leave')">
        <template #body>
            <div v-if="signedIn" class="space-y-4">
                <p class="break-words">{{ session?.user?.email }}</p>
                <SupabaseSignIn v-if="changing && session?.user?.email" :key="session.user.id"
                    :account-email="session.user.email" @pending="pending = $event" @cancel="changing = false"
                    @changed="changing = false; changed = true" />
                <template v-else>
                    <p v-if="changed" role="status" class="text-sm text-muted">Password changed.</p>
                    <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
                    <UButton v-if="session?.user?.email" block color="neutral" variant="outline"
                        icon="i-lucide-key-round" :disabled="pending" @click="changing = true; changed = false">
                        Change password
                    </UButton>
                    <UButton block color="neutral" variant="ghost" icon="i-lucide-log-out" :loading="pending" @click="signOut">
                        Sign out
                    </UButton>
                </template>
            </div>
            <SupabaseSignIn v-else @pending="pending = $event" @signed-in="open = false" />
        </template>
    </UModal>
</template>
