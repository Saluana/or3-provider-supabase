<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import SupabaseSignIn from './SupabaseSignIn.client.vue';
import { changeSession } from './session';

const props = defineProps<{ modalOnly?: boolean; open?: boolean; layout?: 'rail' | 'more-sheet' }>();
const emit = defineEmits<{ close: []; 'after:leave': [] }>();
const { data } = useSessionContext();
const session = computed(() => data.value?.session);
const signedIn = computed(() => session.value?.authenticated === true && session.value.provider === 'supabase');
const open = ref(props.modalOnly === true && props.open === true);
const pending = ref(false);
const error = ref('');
watch(() => props.open, value => { if (props.modalOnly) open.value = value === true; });
watch(open, value => {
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
    <UButton v-if="!modalOnly" type="button" color="neutral" variant="ghost"
        :icon="signedIn ? 'i-lucide-user' : 'i-lucide-log-in'"
        :aria-label="signedIn ? 'Account' : 'Sign in'" :square="layout !== 'more-sheet'"
        :label="layout === 'more-sheet' ? (signedIn ? 'Account' : 'Sign in') : undefined"
        @click="open = true" />
    <UModal v-model:open="open" :title="signedIn ? 'Account' : 'Sign in'"
        :dismissible="!pending" :close="!pending" @after:leave="emit('after:leave')">
        <template #body>
            <div v-if="signedIn" class="space-y-4">
                <p class="break-words">{{ session?.user?.email }}</p>
                <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
                <UButton block color="neutral" variant="outline" :loading="pending" @click="signOut">
                    Sign out
                </UButton>
            </div>
            <SupabaseSignIn v-else @pending="pending = $event" @signed-in="open = false" />
        </template>
    </UModal>
</template>
