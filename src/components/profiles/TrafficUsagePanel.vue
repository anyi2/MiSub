<script setup>
    import { computed, onUnmounted, ref, watch } from 'vue';
    import { api } from '../../lib/http.js';
    import { useI18n } from '../../i18n/index.js';

    const { t } = useI18n();

    const props = defineProps({
        profile: { type: Object, required: true },
    });

    const loading = ref(false);
    const loaded = ref(false);
    const isOpen = ref(false);
    const saving = ref(false);
    const creatingAgent = ref(false);
    const error = ref('');
    const account = ref(null);
    const totalGiB = ref('');
    const agentName = ref('');
    const sourceLabel = ref('');
    const generatedConfig = ref('');
    const generatedInstallCommand = ref('');
    const notice = ref('');
    let refreshTimer = null;
    let refreshGeneration = 0;

    const progress = computed(() => {
        if (!account.value || !account.value.totalBytes) return 0;
        return Math.min(100, Math.max(0, (account.value.usedBytes / account.value.totalBytes) * 100));
    });

    const formatBytes = (value) => {
        const bytes = Math.max(0, Number(value) || 0);
        if (bytes < 1024) return `${bytes.toFixed(0)} B`;
        const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
        let amount = bytes / 1024;
        let index = 0;
        while (amount >= 1024 && index < units.length - 1) {
            amount /= 1024;
            index += 1;
        }
        return `${amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2)} ${units[index]}`;
    };

    const formatDate = (value) => {
        if (!value) return t('profiles.traffic.notReported');
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? t('profiles.traffic.unknown') : date.toLocaleString();
    };

    const sourceStatus = (source) => {
        if (!source.agentEnabled || !source.sourceEnabled) return t('profiles.traffic.disabled');
        if (!source.lastSeenAt) return t('profiles.traffic.waiting');
        const age = Date.now() - new Date(source.lastSeenAt).getTime();
        return age <= 120000 ? t('profiles.traffic.online') : t('profiles.traffic.stale');
    };

    async function refresh() {
        const generation = ++refreshGeneration;
        const profileId = props.profile.id;
        loading.value = true;
        error.value = '';
        try {
            const result = await api.get(
                `/api/traffic/accounts?profileId=${encodeURIComponent(profileId)}`
            );
            if (generation !== refreshGeneration || profileId !== props.profile.id) return;
            account.value = result?.account || null;
            totalGiB.value = account.value
                ? String(Number(account.value.totalBytes || 0) / (1024 ** 3))
                : '';
            loaded.value = true;
        } catch (err) {
            if (generation !== refreshGeneration || profileId !== props.profile.id) return;
            error.value = err?.message || t('profiles.traffic.readFailed');
            loaded.value = false;
        } finally {
            if (generation === refreshGeneration) loading.value = false;
        }
    }

    function handleToggle(event) {
        isOpen.value = Boolean(event?.target?.open);
        if (isOpen.value) {
            if (!loaded.value) refresh();
            if (refreshTimer === null) {
                refreshTimer = window.setInterval(refresh, 60_000);
            }
        } else if (refreshTimer !== null) {
            window.clearInterval(refreshTimer);
            refreshTimer = null;
        }
    }

    async function saveAccount() {
        const quotaInput = String(totalGiB.value ?? '').trim();
        const gigabytes = Number(quotaInput);
        if (
            !quotaInput ||
            !Number.isFinite(gigabytes) ||
            gigabytes < 0 ||
            gigabytes > 8000000
        ) {
            error.value = t('profiles.traffic.quotaInvalid');
            return;
        }
        saving.value = true;
        error.value = '';
        try {
            const totalBytes = Math.round(gigabytes * (1024 ** 3));
            const result = account.value
                ? await api.put(`/api/traffic/accounts/${encodeURIComponent(account.value.id)}`, {
                      totalBytes,
                      enabled: true,
                  })
                : await api.post('/api/traffic/accounts', {
                      profileId: props.profile.id,
                      totalBytes,
                  });
            account.value = result?.account || account.value;
            notice.value = t('profiles.traffic.accountSaved');
        } catch (err) {
            error.value = err?.message || t('profiles.traffic.saveFailed');
        } finally {
            saving.value = false;
        }
    }

    async function disableAgent(source) {
        if (!source?.agentId || !window.confirm(t('profiles.traffic.disableConfirm', { name: source.agentName }))) {
            return;
        }
        error.value = '';
        notice.value = '';
        try {
            await api.del(`/api/traffic/agents/${encodeURIComponent(source.agentId)}`);
            generatedConfig.value = '';
            generatedInstallCommand.value = '';
            notice.value = t('profiles.traffic.agentDisabled', { name: source.agentName });
            await refresh();
        } catch (err) {
            error.value = err?.message || t('profiles.traffic.disableFailed');
        }
    }

    async function createAgent() {
        if (!account.value?.id) {
            error.value = t('profiles.traffic.accountRequired');
            return;
        }
        const name = agentName.value.trim();
        const label = sourceLabel.value.trim();
        if (!name || !label) {
            error.value = t('profiles.traffic.agentFieldsRequired');
            return;
        }

        creatingAgent.value = true;
        error.value = '';
        notice.value = '';
        generatedConfig.value = '';
        try {
            const result = await api.post('/api/traffic/agents', {
                accountId: account.value.id,
                name,
                sourceLabel: label,
                adapterType: 'xray',
            });
            const reportUrl = new URL(
                result.reportPath || '/api/traffic/v1/report',
                window.location.origin
            ).toString();
            const agentConfig = {
                agent_id: result.agent.id,
                token: result.token,
                report_url: reportUrl,
                xray_binary: '/usr/local/bin/xray',
                xray_api: '127.0.0.1:10085',
                xray_service: 'xray.service',
                xray_config_path: '/usr/local/etc/xray/config.json',
                poll_interval_seconds: 15,
                state_path: `/var/lib/misub-agent/state-${result.agent.id}.json`,
                sources: [
                    {
                        source_id: result.source.id,
                        inbound_port: 443,
                        user_level: 1,
                    },
                ],
            };
            generatedConfig.value = JSON.stringify(agentConfig, null, 2);
            generatedInstallCommand.value = [
                'umask 077',
                'set +o history',
                "cat > /root/misub-agent-config.json <<'MISUB_AGENT_CONFIG'",
                generatedConfig.value,
                'MISUB_AGENT_CONFIG',
                'curl -fsSL https://raw.githubusercontent.com/anyi2/MiSub/0635de4b58c1dc95a9a1f3f95999b8005b1d42e0/agent/install.sh -o /root/misub-agent-install.sh && chmod 700 /root/misub-agent-install.sh && bash /root/misub-agent-install.sh /root/misub-agent-config.json --initialize-state',
            ].join('\n');
            agentName.value = '';
            sourceLabel.value = '';
            notice.value = t('profiles.traffic.agentCreated');
            await refresh();
        } catch (err) {
            error.value = err?.data?.code === 'AGENT_NAME_EXISTS'
                ? t('profiles.traffic.duplicateAgentName')
                : err?.message || t('profiles.traffic.agentCreateFailed');
        } finally {
            creatingAgent.value = false;
        }
    }

    async function copyConfig() {
        if (!generatedConfig.value) return;
        try {
            await navigator.clipboard.writeText(generatedConfig.value);
            notice.value = t('profiles.traffic.configCopied');
        } catch {
            error.value = t('profiles.traffic.configCopyFailed');
        }
    }

    async function copyInstallCommand() {
        if (!generatedInstallCommand.value) return;
        try {
            await navigator.clipboard.writeText(generatedInstallCommand.value);
            notice.value = t('profiles.traffic.installCopied', { host: 'ShanDun-De' });
        } catch {
            error.value = t('profiles.traffic.installCopyFailed');
        }
    }

    watch(
        () => props.profile.id,
        () => {
            refreshGeneration += 1;
            loading.value = false;
            account.value = null;
            totalGiB.value = '';
            loaded.value = false;
            error.value = '';
            generatedConfig.value = '';
            generatedInstallCommand.value = '';
            notice.value = '';
            if (isOpen.value) refresh();
        }
    );

    onUnmounted(() => {
        if (refreshTimer !== null) window.clearInterval(refreshTimer);
    });
</script>

<template>
    <details @toggle="handleToggle" class="mt-4 rounded-lg border border-sky-200/70 bg-sky-50/60 p-3 text-sm dark:border-sky-400/20 dark:bg-sky-500/5">
        <summary class="cursor-pointer select-none font-semibold text-sky-900 dark:text-sky-200">
            {{ t('profiles.traffic.title') }}
            <span v-if="account" class="ml-2 text-xs font-normal text-sky-700 dark:text-sky-300">
                {{ account.totalBytes > 0 ? `${formatBytes(account.usedBytes)} / ${formatBytes(account.totalBytes)}` : t('profiles.traffic.unlimited') }}
            </span>
        </summary>

        <div v-if="loading" class="mt-3 text-xs text-gray-500">{{ t('profiles.traffic.loading') }}</div>
        <div v-else class="mt-3 space-y-3">
            <p v-if="error" class="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/10 dark:text-red-300">
                {{ error }}
            </p>
            <p v-if="notice" class="rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                {{ notice }}
            </p>

            <div v-if="account" class="space-y-3">
                <div class="flex items-center justify-between gap-3">
                    <span class="text-gray-600 dark:text-gray-300">{{ t('profiles.traffic.usage') }}</span>
                    <strong class="text-gray-900 dark:text-white">
                        {{ formatBytes(account.usedBytes) }}
                        <span class="font-normal text-gray-500">
                            / {{ account.totalBytes > 0 ? formatBytes(account.totalBytes) : t('profiles.traffic.unlimited') }}
                        </span>
                    </strong>
                </div>
                <div v-if="account.totalBytes > 0" class="h-2 overflow-hidden rounded-full bg-gray-200 dark:bg-white/10">
                    <div class="h-full rounded-full bg-sky-600 transition-all" :style="{ width: progress + '%' }" />
                </div>
                <div class="grid grid-cols-2 gap-2 text-xs">
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">{{ t('profiles.traffic.upload') }}</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ formatBytes(account.uploadBytes) }}</strong>
                    </div>
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">{{ t('profiles.traffic.download') }}</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ formatBytes(account.downloadBytes) }}</strong>
                    </div>
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">{{ t('profiles.traffic.remaining') }}</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ account.totalBytes > 0 ? formatBytes(account.remainingBytes) : t('profiles.traffic.unlimited') }}</strong>
                    </div>
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">{{ t('profiles.traffic.expires') }}</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ profile.expiresAt || t('profileModal.notSet') }}</strong>
                    </div>
                </div>

                <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                        <span class="font-medium text-gray-700 dark:text-gray-200">{{ t('profiles.traffic.sourcesTitle') }}</span>
                        <span class="text-xs text-gray-500">{{ t('profiles.traffic.agentSourceCount', { agents: account.agentCount, sources: account.sourceCount }) }}</span>
                    </div>
                    <div v-if="account.sources.length === 0" class="text-xs text-gray-500">{{ t('profiles.traffic.emptySources') }}</div>
                    <div
                        v-for="source in account.sources"
                        :key="source.sourceId"
                        class="flex flex-wrap items-center justify-between gap-2 rounded-md bg-white/70 px-2.5 py-2 text-xs dark:bg-white/5"
                    >
                        <div class="min-w-0">
                            <strong class="block truncate text-gray-800 dark:text-gray-100">{{ source.sourceLabel }}</strong>
                            <span class="text-gray-500">{{ source.agentName }} · {{ source.adapterType }}</span>
                        </div>
                        <div class="flex items-center gap-2 text-right">
                            <div>
                                <span :class="sourceStatus(source) === t('profiles.traffic.online') ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'">
                                    {{ sourceStatus(source) }}
                                </span>
                                <span class="block text-gray-500">{{ formatDate(source.lastSeenAt) }}</span>
                            </div>
                            <button
                                v-if="source.agentEnabled"
                                type="button"
                                @click="disableAgent(source)"
                                class="rounded border border-red-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 dark:border-red-400/30 dark:text-red-300 dark:hover:bg-red-500/10"
                            >
                                {{ t('profiles.traffic.disableButton') }}
                            </button>
                        </div>
                    </div>
                </div>

                <div class="grid gap-2 border-t border-sky-200/70 pt-3 dark:border-sky-400/20 sm:grid-cols-2">
                    <label class="text-xs text-gray-600 dark:text-gray-300">
                        {{ t('profiles.traffic.quotaLabel') }}
                        <input v-model="totalGiB" type="number" min="0" step="0.1" class="mt-1 w-full rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                    </label>
                    <div class="flex items-end">
                        <button type="button" :disabled="saving" @click="saveAccount" class="w-full rounded-md bg-sky-700 px-3 py-2 text-sm font-medium text-white hover:bg-sky-800 disabled:opacity-50">
                            {{ saving ? t('profiles.traffic.saving') : t('profiles.traffic.saveQuota') }}
                        </button>
                    </div>
                </div>
            </div>

            <div v-else class="space-y-2">
                <p class="text-xs text-gray-600 dark:text-gray-300">
                    {{ t('profiles.traffic.noAccountDesc') }}
                </p>
                <label class="block text-xs text-gray-600 dark:text-gray-300">
                    {{ t('profiles.traffic.quotaLabel') }}
                    <input v-model="totalGiB" type="number" min="0" step="0.1" class="mt-1 w-full rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                </label>
                <button type="button" :disabled="saving" @click="saveAccount" class="rounded-md bg-sky-700 px-3 py-2 text-sm font-medium text-white hover:bg-sky-800 disabled:opacity-50">
                    {{ saving ? t('profiles.traffic.creating') : t('profiles.traffic.enableAccount') }}
                </button>
            </div>

            <div v-if="account?.enabled" class="space-y-2 border-t border-sky-200/70 pt-3 dark:border-sky-400/20">
                <strong class="text-xs text-gray-700 dark:text-gray-200">{{ t('profiles.traffic.addAgent') }}</strong>
                <div class="grid gap-2 sm:grid-cols-2">
                    <input v-model="agentName" type="text" maxlength="80"  :placeholder="t('profiles.traffic.agentNamePlaceholder')" class="min-w-0 rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                    <input v-model="sourceLabel" type="text" maxlength="120"  :placeholder="t('profiles.traffic.sourceLabelPlaceholder')" class="min-w-0 rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                </div>
                <p class="text-xs text-gray-500">{{ t('profiles.traffic.agentSelectorHint') }}</p>
                <button type="button" :disabled="creatingAgent" @click="createAgent" class="rounded-md border border-sky-700 px-3 py-2 text-sm font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 dark:text-sky-200 dark:hover:bg-sky-500/10">
                    {{ creatingAgent ? t('profiles.traffic.creating') : t('profiles.traffic.createAgent') }}
                </button>
            </div>

            <div v-if="generatedConfig" class="space-y-2 border-t border-sky-200/70 pt-3 dark:border-sky-400/20">
                <div class="flex items-center justify-between gap-2">
                    <strong class="text-xs text-gray-700 dark:text-gray-200">{{ t('profiles.traffic.configTitle') }}</strong>
                    <button type="button" @click="copyConfig" class="rounded-md border border-gray-400 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-white/10">{{ t('profiles.traffic.copyJson') }}</button>
                    <button type="button" @click="copyInstallCommand" class="rounded-md bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-black">{{ t('profiles.traffic.copyInstallCommand') }}</button>
                </div>
                <textarea :value="generatedConfig" readonly rows="12" class="w-full rounded-md border border-gray-300 bg-white p-2 font-mono text-xs dark:border-white/10 dark:bg-gray-950 dark:text-gray-200" />
                <p class="text-xs text-amber-700 dark:text-amber-300">{{ t('profiles.traffic.tokenOnlyOnce') }}</p>
                <p class="text-xs text-gray-500">{{ t('profiles.traffic.oneShotInstallHint', { host: 'ShanDun-De' }) }}</p>
            </div>

            <p class="text-xs text-amber-700 dark:text-amber-300">
                {{ t('profiles.traffic.trafficScopeWarning') }}
            </p>
            <p class="text-xs text-gray-500">
                {{ t('profiles.traffic.quotaEnforcementWarning') }}
            </p>
            <p class="text-xs text-gray-500">
                {{ t('profiles.traffic.expiryFootnote') }}
            </p>
        </div>
    </details>
</template>
